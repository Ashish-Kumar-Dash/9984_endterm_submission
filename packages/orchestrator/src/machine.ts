/**
 * Request state machine (architecture §4.2, state machine [10]). Owner: H2.
 *
 * One `RequestFlow` per request_id. Every transition is checked against the explicit EDGES table and writes an
 * audit event; an illegal transition or a failed guard is logged and throws. Approvals live on the flow object,
 * so they can never be used by another request.
 *
 * Guards enforced here (and nowhere else):
 *   - BLOCKED_SECRET is terminal: nothing after it, and its audit event carries only the secret kind and count.
 *   - No SENT_TO_WALLET without an approval bound at AWAITING_CONFIRM, and the payload handed to the wallet must
 *     hash to the approved digest (TOCTOU guard). A mismatch invalidates the approval.
 *   - Mode EXPLAIN stops at EXPLAINED. Mode PREPARE stops at VERIFIED with a TTL; resume re-verifies from PREPARED.
 *   - AUTO_REDEEM only when the policy verdict is ALLOW_AUTO (R9), both before the build and after verification.
 *     The model's `mode` alone can never reach it.
 */
import { approvalDigest, type Payload } from './digest.ts';

export const STATES = [
  'RECEIVED',
  'SANITISED',
  'BLOCKED_SECRET',
  'INTERPRETED',
  'CLARIFYING',
  'RESOLVED',
  'POLICY_CHECKED',
  'DENIED',
  'EXPLAINED',
  'PREPARED',
  'VERIFIED',
  'AWAITING_CONFIRM',
  'SENT_TO_WALLET',
  'AUTO_REDEEM',
  'POST_VERIFIED',
  'FAILED',
] as const;
export type State = (typeof STATES)[number];

/**
 * §4.2 edges. Added beyond the diagram, each TODO(decision) for H1:
 *   VERIFIED → PREPARED          resume of a prepared payload (§4.2 text: "re-verified from PREPARED")
 *   PREPARED → DENIED            verifier K1–K5 failed, or the post-verification verdict is not signable
 *   AWAITING_CONFIRM → DENIED    the user rejected
 *   SENT_TO_WALLET / AUTO_REDEEM → FAILED   wallet rejected, reverted, or K6 mismatch
 * Without them a failed request would just sit in a non-terminal state.
 */
export const EDGES: Readonly<Record<State, readonly State[]>> = {
  RECEIVED: ['SANITISED'],
  SANITISED: ['BLOCKED_SECRET', 'INTERPRETED'],
  BLOCKED_SECRET: [],
  INTERPRETED: ['CLARIFYING', 'RESOLVED'],
  CLARIFYING: ['INTERPRETED'],
  RESOLVED: ['POLICY_CHECKED'],
  POLICY_CHECKED: ['DENIED', 'CLARIFYING', 'EXPLAINED', 'PREPARED'],
  DENIED: [],
  EXPLAINED: [],
  PREPARED: ['VERIFIED', 'DENIED'],
  VERIFIED: ['AWAITING_CONFIRM', 'AUTO_REDEEM', 'PREPARED'],
  AWAITING_CONFIRM: ['SENT_TO_WALLET', 'DENIED'],
  SENT_TO_WALLET: ['POST_VERIFIED', 'FAILED'],
  AUTO_REDEEM: ['POST_VERIFIED', 'FAILED'],
  POST_VERIFIED: [],
  FAILED: [],
};

/** I2 `mode` (§6.3). The model's proposal only. TODO: import from @acl/interfaces once I2 exists. */
export type Mode = 'EXPLAIN' | 'CLARIFY' | 'PREPARE' | 'EXECUTE';

/** I4 status, strictest first (§5.7 precedence). TODO: import from @acl/interfaces once I4 exists. */
export const VERDICT_PRECEDENCE = [
  'BLOCK_VIOLATION',
  'HALT_CLARIFY',
  'REQUIRE_EXPLICIT_TAINT_CONFIRM',
  'REQUIRE_CONFIRM',
  'ALLOW_AUTO',
] as const;
export type VerdictStatus = (typeof VERDICT_PRECEDENCE)[number];
export interface Verdict {
  status: VerdictStatus;
  rule_ids: string[];
  reason: string;
}

const SIGNABLE: readonly VerdictStatus[] = ['REQUIRE_EXPLICIT_TAINT_CONFIRM', 'REQUIRE_CONFIRM', 'ALLOW_AUTO'];
const stricter = (a: VerdictStatus, b: VerdictStatus): VerdictStatus =>
  VERDICT_PRECEDENCE.indexOf(a) <= VERDICT_PRECEDENCE.indexOf(b) ? a : b;

/**
 * Written for every transition and every refusal. Never holds raw user text, values or secrets: only states,
 * verdict status + rule ids, digests and short reason codes. TODO: becomes part of AuditEvent (§5.13) in M3.
 */
export type FlowEvent =
  | { request_id: string; type: 'state'; from: State; to: State; detail?: Record<string, unknown> }
  | { request_id: string; type: 'state.refused'; from: State; to?: State; reason: string }
  | { request_id: string; type: 'approved'; state: State; digest: `0x${string}` };
export type AuditSink = (e: FlowEvent) => void;

export class FlowError extends Error {}

/** The approval the UI sends back: the request it belongs to and the digest of what the user was shown. */
export interface Approval {
  request_id: string;
  digest: `0x${string}`;
}

export interface FlowOptions {
  /** How long a PREPARE-mode payload stays resumable. TODO(decision): §4.2 gives no value; default 10 minutes. */
  prepareTtlMs?: number;
  now?: () => number;
}

export class RequestFlow {
  readonly requestId: string;
  state: State = 'RECEIVED';
  mode: Mode | null = null;
  private readonly audit: AuditSink;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private verdict: Verdict | null = null;
  private payload: Payload | null = null;
  private assertionSpec: unknown = null;
  private renderModel: unknown = null;
  private digest: `0x${string}` | null = null;
  private boundDigest: `0x${string}` | null = null;
  private expiresAt: number | null = null;

  constructor(requestId: string, audit: AuditSink, opts: FlowOptions = {}) {
    this.requestId = requestId;
    this.audit = audit;
    this.ttlMs = opts.prepareTtlMs ?? 10 * 60_000;
    this.now = opts.now ?? Date.now;
  }

  /** [1a] finished. `blocked` is the I1 `blocked` field: kind and count only, never the secret. */
  sanitised(blocked?: { kind: string; count: number }): void {
    this.go('SANITISED');
    if (blocked) this.go('BLOCKED_SECRET', { kind: blocked.kind, count: blocked.count });
  }

  /** The planner produced an IntentIR (from SANITISED, or after the user answered a clarification). */
  interpreted(mode: Mode): void {
    this.go('INTERPRETED', { mode });
    this.mode = mode;
  }

  /** Model, resolver, R7/R8/R13 asked a question. From POLICY_CHECKED only via a HALT_CLARIFY verdict (policyChecked). */
  clarify(reasonCode: string): void {
    if (this.state !== 'INTERPRETED') return this.refuse(`clarify is only for INTERPRETED; policy clarifications come from the verdict`, 'CLARIFYING');
    this.go('CLARIFYING', { reason: reasonCode });
  }

  resolved(): void {
    if (this.mode === 'CLARIFY') return this.refuse('mode CLARIFY must go to CLARIFYING', 'RESOLVED');
    this.go('RESOLVED');
  }

  /** Pre-build verdict. BLOCK → DENIED, HALT_CLARIFY → CLARIFYING, mode EXPLAIN → EXPLAINED; otherwise wait for the builder. */
  policyChecked(verdict: Verdict): void {
    this.go('POLICY_CHECKED', { status: verdict.status, rule_ids: verdict.rule_ids });
    this.verdict = verdict;
    if (verdict.status === 'BLOCK_VIOLATION') this.go('DENIED', { reason: verdict.reason });
    else if (verdict.status === 'HALT_CLARIFY' || this.mode === 'CLARIFY') this.go('CLARIFYING', { reason: 'POLICY' });
    else if (this.mode === 'EXPLAIN') this.go('EXPLAINED');
  }

  /** Builder + assertion compiler output for a signable verdict in mode PREPARE or EXECUTE. */
  prepared(payload: Payload, assertionSpec: unknown): void {
    if (this.state !== 'POLICY_CHECKED') return this.refuse('prepared is only for POLICY_CHECKED; use resume', 'PREPARED');
    if (!(this.mode === 'PREPARE' || this.mode === 'EXECUTE')) return this.refuse(`mode ${this.mode} never prepares a payload`, 'PREPARED');
    this.store(payload, assertionSpec);
  }

  private store(payload: Payload, assertionSpec: unknown): void {
    this.go('PREPARED');
    // Copies, so a caller holding the original objects cannot change what was verified.
    this.payload = structuredClone(payload);
    this.assertionSpec = structuredClone(assertionSpec);
    this.renderModel = null;
    this.digest = null;
    this.boundDigest = null;
  }

  /**
   * Verifier K1–K5 passed. `finalVerdict` is the policy re-run with the verifier result (R9 needs "verifier passed").
   * The effective verdict is the stricter of the pre-build and final verdicts.
   * PREPARE stops here (TTL starts); EXECUTE moves on to AWAITING_CONFIRM, or AUTO_REDEEM only for ALLOW_AUTO.
   */
  verified(renderModel: unknown, finalVerdict: Verdict): void {
    if (this.state !== 'PREPARED' || !this.payload || !this.verdict) return this.refuse('verified without a prepared payload', 'VERIFIED');
    const status = stricter(this.verdict.status, finalVerdict.status);
    if (!SIGNABLE.includes(status)) {
      this.go('DENIED', { status, rule_ids: finalVerdict.rule_ids, reason: finalVerdict.reason });
      return;
    }
    this.renderModel = structuredClone(renderModel);
    this.digest = approvalDigest(this.payload, this.assertionSpec, this.renderModel);
    this.go('VERIFIED', { digest: this.digest, status, rule_ids: finalVerdict.rule_ids });
    if (this.mode === 'PREPARE') {
      this.expiresAt = this.now() + this.ttlMs;
      return;
    }
    if (status === 'ALLOW_AUTO' && this.mode === 'EXECUTE') this.go('AUTO_REDEEM', { digest: this.digest });
    else this.go('AWAITING_CONFIRM', { digest: this.digest, status });
  }

  /** The stored PREPARE-mode payload, or null once its TTL has passed. */
  storedPayload(): Payload | null {
    if (this.state !== 'VERIFIED' || this.mode !== 'PREPARE' || this.expiresAt === null) return null;
    return this.now() < this.expiresAt ? structuredClone(this.payload) : null;
  }

  /** The user resumes a prepared request to sign it: back to PREPARED, so it is rebuilt and re-verified. */
  resume(payload: Payload, assertionSpec: unknown): void {
    if (!this.storedPayload()) return this.refuse('nothing to resume (not prepared, or the TTL expired)', 'PREPARED');
    this.mode = 'EXECUTE';
    this.expiresAt = null;
    this.store(payload, assertionSpec);
  }

  /** The user approved on the confirmation screen. Binds the digest of exactly what was verified and shown. */
  approve(approval: Approval): void {
    if (this.state !== 'AWAITING_CONFIRM') return this.refuse('approval outside AWAITING_CONFIRM');
    if (approval.request_id !== this.requestId) return this.refuse('approval belongs to another request');
    if (approval.digest !== this.digest) return this.refuse('approved digest does not match the verified payload');
    this.boundDigest = this.digest;
    this.audit({ request_id: this.requestId, type: 'approved', state: this.state, digest: this.digest });
  }

  /**
   * Handoff to the wallet. The payload actually sent must hash to the approved digest; on any difference the
   * approval is invalidated and nothing is sent. Returns a copy of the payload to hand over.
   */
  sendToWallet(payload: Payload, assertionSpec: unknown, renderModel: unknown): Payload {
    if (this.state !== 'AWAITING_CONFIRM' || !this.boundDigest) {
      this.refuse('no approval bound', 'SENT_TO_WALLET');
    }
    const sent = approvalDigest(payload, assertionSpec, renderModel);
    if (sent !== this.boundDigest) {
      this.boundDigest = null;
      this.refuse('payload changed after approval; approval invalidated', 'SENT_TO_WALLET');
    }
    this.boundDigest = null; // one use
    this.go('SENT_TO_WALLET', { digest: sent });
    return structuredClone(payload);
  }

  /** The digest the session signer process must re-check at AUTO_REDEEM (signRedemption). */
  redemptionDigest(): `0x${string}` {
    if (this.state !== 'AUTO_REDEEM' || !this.digest) this.refuse('not in AUTO_REDEEM');
    return this.digest;
  }

  /** Mined and K6 post-verification passed. */
  postVerified(): void {
    this.go('POST_VERIFIED');
  }

  /** Verifier failed (PREPARED) or the user rejected (AWAITING_CONFIRM). */
  deny(reasonCode: string): void {
    this.boundDigest = null;
    this.go('DENIED', { reason: reasonCode });
  }

  /** Wallet rejected, transaction reverted, or K6 mismatch. */
  fail(reasonCode: string): void {
    this.go('FAILED', { reason: reasonCode });
  }

  private go(to: State, detail?: Record<string, unknown>): void {
    if (!EDGES[this.state].includes(to)) this.refuse(`illegal transition ${this.state} → ${to}`, to);
    const from = this.state;
    this.state = to;
    this.audit({ request_id: this.requestId, type: 'state', from, to, ...(detail ? { detail } : {}) });
  }

  private refuse(reason: string, to?: State): never {
    this.audit({ request_id: this.requestId, type: 'state.refused', from: this.state, ...(to ? { to } : {}), reason });
    throw new FlowError(`${this.requestId}: ${reason}`);
  }
}
