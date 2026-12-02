/**
 * Request state machine (architecture §4.2, state machine [10]). Owner: H2.
 *
 * One `RequestFlow` per request_id. Every transition is checked against the explicit EDGES table and writes an
 * audit event; an illegal transition or a failed guard is logged and throws. Approvals live on the flow object,
 * so they can never be used by another request.
 *
 * Guards enforced here:
 *   - BLOCKED_SECRET is terminal: nothing after it, and its audit event carries only the secret kind and count.
 *   - VERIFIED needs a verified I5 bundle (K1–K4 pass) for exactly the payload and assertion spec that were prepared.
 *   - No SENT_TO_WALLET without an approval bound at AWAITING_CONFIRM, and the payload handed to the wallet must
 *     hash to the approved digest (TOCTOU guard, §5.11). A mismatch invalidates the approval.
 *   - Mode EXPLAIN stops at EXPLAINED. Mode PREPARE stops at VERIFIED with a TTL; resume re-verifies from PREPARED.
 *   - AUTO_REDEEM only when the policy verdict is ALLOW_AUTO (R9), both before the build and after verification.
 *     The model's `mode` alone can never reach it, and a resumed PREPARE request never does: the user pressed Sign, so
 *     it waits for their wallet (pipeline.ts `resume` builds it for the wallet, not as a session-key redemption).
 *
 * Shared types and the digest come from @acl/interfaces (D-006, D-010). Inputs are parsed with their zod schemas, so
 * the flow keeps its own copies and a schema-invalid verdict (e.g. ALLOW_AUTO without R9) never moves a request.
 */
import type { CatalogueCode } from '@acl/help/catalogue';
import {
  AssertionSpec,
  PolicyVerdict,
  RenderModel,
  SimulatedBundle,
  UnsignedPayload,
  approvalDigest,
  canonicalJson,
  maxStatus,
  type IntentMode,
  type PolicyStatus,
  type SanitizedIntake,
} from '@acl/interfaces';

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
 *   PREPARED → DENIED            verifier K1–K4 failed, or the post-verification verdict is not signable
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

/** I2 `mode`: the model's proposal only. */
export type Mode = IntentMode;

const SIGNABLE: readonly PolicyStatus[] = ['REQUIRE_EXPLICIT_TAINT_CONFIRM', 'REQUIRE_CONFIRM', 'ALLOW_AUTO'];

/**
 * Written for every transition and every refusal. Never holds raw user text, values or secrets: only states,
 * verdict status + rule ids, digests and short reason codes. TODO: folds into the AuditEvent spec (§5.13) with the
 * audit log PR.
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
  /** The user's separate "Yes, send it", required when the verified render model carries `words_check` (BUGS #41). */
  words_ack?: boolean;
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
  /** Why it was refused or failed (`deny`, `fail`); help mode reads it as the request's code. */
  reason: CatalogueCode | null = null;
  private readonly audit: AuditSink;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private verdict: PolicyVerdict | null = null;
  private payload: UnsignedPayload | null = null;
  private spec: AssertionSpec | null = null;
  private digest: `0x${string}` | null = null;
  private boundDigest: `0x${string}` | null = null;
  /** The verified render model carries `words_check`: approve() needs `words_ack`. */
  private wordsCheck = false;
  private expiresAt: number | null = null;
  /** Set by `resume`: this request was prepared and the user asked to sign it, so it goes to their wallet. */
  private resumed = false;

  constructor(requestId: string, audit: AuditSink, opts: FlowOptions = {}) {
    this.requestId = requestId;
    this.audit = audit;
    this.ttlMs = opts.prepareTtlMs ?? 10 * 60_000;
    this.now = opts.now ?? Date.now;
  }

  /** [1a] finished. `blocked` is the I1 `blocked` field: kind and count only, never the secret. */
  sanitised(blocked?: SanitizedIntake['blocked']): void {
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
    if (this.state !== 'INTERPRETED') return this.refuse('clarify is only for INTERPRETED; policy clarifications come from the verdict', 'CLARIFYING');
    this.go('CLARIFYING', { reason: reasonCode });
  }

  resolved(): void {
    if (this.mode === 'CLARIFY') return this.refuse('mode CLARIFY must go to CLARIFYING', 'RESOLVED');
    this.go('RESOLVED');
  }

  /** Pre-build verdict. BLOCK → DENIED, HALT_CLARIFY → CLARIFYING, mode EXPLAIN → EXPLAINED; otherwise wait for the builder. */
  policyChecked(verdict: PolicyVerdict): void {
    const v = this.parse(PolicyVerdict, verdict, 'POLICY_CHECKED');
    this.go('POLICY_CHECKED', { status: v.status, rule_ids: v.rule_ids });
    this.verdict = v;
    if (v.status === 'BLOCK_VIOLATION') this.go('DENIED', { rule_ids: v.rule_ids });
    else if (v.status === 'HALT_CLARIFY' || this.mode === 'CLARIFY') this.go('CLARIFYING', { reason: 'POLICY' });
    else if (this.mode === 'EXPLAIN') this.go('EXPLAINED');
  }

  /** Builder + assertion compiler output, for a signable verdict in mode PREPARE or EXECUTE. */
  prepared(payload: UnsignedPayload, assertionSpec: AssertionSpec | null): void {
    if (this.state !== 'POLICY_CHECKED') return this.refuse('prepared is only for POLICY_CHECKED; use resume', 'PREPARED');
    if (!(this.mode === 'PREPARE' || this.mode === 'EXECUTE')) return this.refuse(`mode ${this.mode} never prepares a payload`, 'PREPARED');
    this.store(payload, assertionSpec);
  }

  private store(payload: UnsignedPayload, assertionSpec: AssertionSpec | null): void {
    const p = this.parse(UnsignedPayload, payload, 'PREPARED');
    const s = assertionSpec === null ? null : this.parse(AssertionSpec, assertionSpec, 'PREPARED');
    this.go('PREPARED');
    this.payload = p;
    this.spec = s;
    this.digest = null;
    this.boundDigest = null;
  }

  /**
   * Verifier K1–K4 passed for the prepared payload, the UI built its render model, and policy was re-run with the
   * verifier result (R9 needs "verifier passed"). The effective verdict is the stricter of the pre-build and final ones.
   * PREPARE stops here (TTL starts); EXECUTE moves on to AWAITING_CONFIRM, or AUTO_REDEEM only for ALLOW_AUTO.
   */
  verified(input: { bundle: SimulatedBundle; renderModel: RenderModel; verdict: PolicyVerdict }): void {
    if (this.state !== 'PREPARED' || !this.payload || !this.verdict) return this.refuse('verified without a prepared payload', 'VERIFIED');
    const bundle = this.parse(SimulatedBundle, input.bundle, 'VERIFIED');
    const rm = this.parse(RenderModel, input.renderModel, 'VERIFIED');
    const final = this.parse(PolicyVerdict, input.verdict, 'VERIFIED');
    if (!bundle.verified) return this.refuse('verifier did not pass K1–K4', 'VERIFIED');
    if (bundle.request_id !== this.requestId || rm.request_id !== this.requestId) return this.refuse('bundle or render model belongs to another request', 'VERIFIED');
    if (canonicalJson([bundle.payload, bundle.assertion_spec]) !== canonicalJson([this.payload, this.spec]))
      return this.refuse('verified bundle is not the prepared payload', 'VERIFIED');
    const status = maxStatus([this.verdict.status, final.status]);
    if (!SIGNABLE.includes(status)) {
      this.go('DENIED', { status, rule_ids: final.rule_ids });
      return;
    }
    this.digest = approvalDigest(this.payload, this.spec, rm);
    this.wordsCheck = rm.words_check !== undefined;
    this.go('VERIFIED', { digest: this.digest, status, rule_ids: final.rule_ids });
    if (this.mode === 'PREPARE') {
      this.expiresAt = this.now() + this.ttlMs;
      return;
    }
    // A resumed request was rebuilt for the wallet (not as a redemption), and nothing runs AUTO_REDEEM after a resume:
    // it would sit there with a payload the session key cannot sign. ALLOW_AUTO is possible when the planner proposed
    // PREPARE for a plain command inside a live delegation; the user still confirms it.
    if (status === 'ALLOW_AUTO' && this.mode === 'EXECUTE' && !this.resumed) this.go('AUTO_REDEEM', { digest: this.digest });
    else this.go('AWAITING_CONFIRM', { digest: this.digest, status });
  }

  /** The stored PREPARE-mode payload, or null once its TTL has passed. */
  storedPayload(): UnsignedPayload | null {
    if (this.state !== 'VERIFIED' || this.mode !== 'PREPARE' || this.expiresAt === null) return null;
    return this.now() < this.expiresAt ? structuredClone(this.payload) : null;
  }

  /** The user resumes a prepared request to sign it: back to PREPARED, so it is rebuilt and re-verified. */
  resume(payload: UnsignedPayload, assertionSpec: AssertionSpec | null): void {
    if (!this.storedPayload()) return this.refuse('nothing to resume (not prepared, or the TTL expired)', 'PREPARED');
    this.mode = 'EXECUTE';
    this.resumed = true;
    this.expiresAt = null;
    this.store(payload, assertionSpec);
  }

  /** The user approved on the confirmation screen. Binds the digest of exactly what was verified and shown. */
  approve(approval: Approval): void {
    if (this.state !== 'AWAITING_CONFIRM') return this.refuse('approval outside AWAITING_CONFIRM');
    if (approval.request_id !== this.requestId) return this.refuse('approval belongs to another request');
    if (approval.digest !== this.digest) return this.refuse('approved digest does not match the verified payload');
    // Read from the render model the digest covers, so no client can approve the request without the second yes.
    if (this.wordsCheck && approval.words_ack !== true) return this.refuse('the words of the request need a separate "Yes, send it" (words_check)');
    this.boundDigest = this.digest;
    this.audit({ request_id: this.requestId, type: 'approved', state: this.state, digest: this.digest });
  }

  /**
   * Handoff to the wallet. The payload actually sent must hash to the approved digest; on any difference the
   * approval is invalidated and nothing is sent. Returns a copy of the payload to hand over.
   */
  sendToWallet(payload: UnsignedPayload, assertionSpec: AssertionSpec | null, renderModel: RenderModel): UnsignedPayload {
    if (this.state !== 'AWAITING_CONFIRM' || !this.boundDigest) this.refuse('no approval bound', 'SENT_TO_WALLET');
    let sent: `0x${string}` | null = null;
    try {
      sent = approvalDigest(payload, assertionSpec, renderModel);
    } catch {
      // A payload the digest cannot even encode is a changed payload.
    }
    if (sent === null || sent !== this.boundDigest) {
      this.boundDigest = null;
      this.refuse('payload changed after approval; approval invalidated', 'SENT_TO_WALLET');
    }
    this.boundDigest = null; // one use
    this.go('SENT_TO_WALLET', { digest: sent });
    // Hand over the verified copy, never the caller's object: fields the digest does not cover cannot ride along.
    return structuredClone(this.payload ?? payload);
  }

  /** The digest the session signer process must re-check at AUTO_REDEEM (signRedemption, §5.12). */
  redemptionDigest(): `0x${string}` {
    if (this.state !== 'AUTO_REDEEM' || !this.digest) this.refuse('not in AUTO_REDEEM');
    return this.digest;
  }

  /** Mined and K6 post-verification passed. */
  postVerified(): void {
    this.go('POST_VERIFIED');
  }

  /** Verifier failed (PREPARED) or the user rejected (AWAITING_CONFIRM). */
  deny(reasonCode: CatalogueCode): void {
    this.boundDigest = null;
    this.reason = reasonCode;
    this.go('DENIED', { reason: reasonCode });
  }

  /** Wallet rejected, transaction reverted, or K6 mismatch. */
  fail(reasonCode: CatalogueCode): void {
    this.reason = reasonCode;
    this.go('FAILED', { reason: reasonCode });
  }

  private parse<T>(schema: { safeParse(x: unknown): { success: true; data: T } | { success: false } }, x: unknown, to: State): T {
    const r = schema.safeParse(x);
    if (!r.success) this.refuse(`schema-invalid input for ${to}`, to);
    return r.data;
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
