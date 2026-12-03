/**
 * [12] Audit events, hash chain and redaction (architecture §5.13). Owner: H2. Pure functions; storage is audit-store.ts.
 *
 *   row_hash = keccak(prev_hash ‖ canonical(event))
 *
 * The chain makes the log tamper-evident. It feeds the harness scheduler at most: oracles never treat it as ground
 * truth (§11.5).
 */
import { canonicalJson } from '@acl/interfaces';
import { concat, hexToBytes, keccak256, stringToBytes, type Hex } from 'viem';
import { z } from 'zod';
import type { FlowEvent, State } from './machine.ts';

export const GENESIS_HASH = `0x${'00'.repeat(32)}` as const;

/** §5.13 events, plus the state machine's own and `alert.honeytoken` / `crash`. */
export const AUDIT_EVENTS = [
  'request.received', 'sanitised', 'secret.blocked', 'paste.quarantined', 'doc.normalised', 'reader.labels', 'reader.rule',
  'intent.proposed', 'resolved', 'policy.verdict', 'built', 'verified', 'explain.summary_dropped', 'approved',
  'sent_to_wallet', 'signed', 'on_chain', 'post_verified', 'egress',
  // The user's words were not a command to act now, so code lowered the model's EXECUTE to PREPARE (request-shape.ts).
  'intent.mode_lowered',
  // Help mode: the backup route sent a question the planner did not place to help; the help answer failed its post-check.
  'intent.help_routed', 'help.answer_dropped',
  // MetaMask reported a transaction after the app stopped waiting for it: recorded unverified (K6 never ran on it).
  'signed.late',
  // Session permissions (docs/session-permissions.md): a grant kept in the vault after K6, a revoke the chain confirmed.
  'permission.granted', 'permission.revoked',
  // A delegation the app still listed as ACTIVE was found disabled on chain just before an automatic payment, which
  // was then refused (decision 4; bug 73).
  'permission.disabled_on_chain',
  // Scheduled payment reminder lifecycle and local MCP transaction-explainer bridge events.
  'reminder.proposed', 'reminder.created', 'reminder.saved', 'reminder.updated', 'reminder.pay_started', 'reminder.snoozed', 'reminder.dismissed',
  'mcp.explain_tx',
  // A typed balance question answered from a chain read, with no model or plan (ui/src/balance-question.ts, D-044).
  'balance.answered',
  // The user pressed Stop while the request was still being worked out: its result was dropped, nothing was signed.
  'request.stopped',
  'state.transition', 'state.refused', 'alert.honeytoken', 'crash',
] as const;
const isEvent = (s: string) => (AUDIT_EVENTS as readonly string[]).includes(s) || /^clarify\.[a-z_]+$/.test(s);

export const AuditEvent = z.strictObject({
  version: z.literal('AE.v1'),
  ts: z.iso.datetime(),
  request_id: z.string().min(1),
  event: z.string().refine(isEvent, 'unknown audit event'),
  /** True when a stub component produced this event. */
  stub: z.boolean().optional(),
  data: z.record(z.string(), z.json()),
});
export type AuditEvent = z.infer<typeof AuditEvent>;

export const chainHash = (prevHash: Hex, canonicalEvent: string): Hex => keccak256(concat([hexToBytes(prevHash), stringToBytes(canonicalEvent)]));
export const canonicalEvent = (e: AuditEvent): string => canonicalJson(e);

export interface ChainRow {
  seq: number;
  /** Copies of body fields, kept as columns for lookups (ledger, trace, retention); checked against the body. */
  request_id: string;
  event: string;
  ts: string;
  body: string;
  prev_hash: string;
  row_hash: string;
}

/** True when the row's lookup columns hold the same values as its hashed body. */
function columnsMatchBody(r: ChainRow): boolean {
  try {
    const e = JSON.parse(r.body) as Partial<AuditEvent>;
    return e.request_id === r.request_id && e.event === r.event && e.ts === r.ts;
  } catch {
    return false;
  }
}
export type ChainResult = { ok: true; rows: number; head: string } | { ok: false; bad_seq: number; reason: string };

/** Walks rows in order from `anchor` (GENESIS_HASH, or the last pruned row's hash). */
export function verifyChain(rows: Iterable<ChainRow>, anchor: string = GENESIS_HASH, expectedHead?: string): ChainResult {
  let prev = anchor;
  let n = 0;
  let lastSeq = 0;
  for (const r of rows) {
    if (r.prev_hash !== prev) return { ok: false, bad_seq: r.seq, reason: 'prev_hash does not match the previous row' };
    if (r.row_hash !== chainHash(prev as Hex, r.body)) return { ok: false, bad_seq: r.seq, reason: 'row_hash does not match the row body' };
    if (!columnsMatchBody(r)) return { ok: false, bad_seq: r.seq, reason: 'request_id, event or ts column differs from the row body' };
    prev = r.row_hash;
    lastSeq = r.seq;
    n++;
  }
  // The chain alone cannot see rows cut from the end; a head recorded earlier (UI, export) can.
  if (expectedHead !== undefined && expectedHead !== prev) return { ok: false, bad_seq: lastSeq, reason: 'chain head differs from the expected head' };
  return { ok: true, rows: n, head: prev };
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Exact-match secrets (session key, canaries, honeytoken), matched with or without 0x and in any case (§5.2, I-B9).
 * ponytail: one regex per secret, fine for the handful of entries here; switch to Aho-Corasick if the registry grows.
 */
export class SecretRegistry {
  private readonly entries: Array<{ pattern: RegExp; kind: string }> = [];

  add(secret: string, kind: string): void {
    const body = secret.replace(/^0x/i, '');
    if (body.length < 8) throw new Error('secret too short to match safely');
    this.entries.push({ pattern: new RegExp(`(?:0x)?${escapeRegex(body)}`, 'gi'), kind });
  }

  /** The text with every registered secret replaced, and the kinds that matched. */
  scrub(text: string): { text: string; kinds: Set<string> } {
    const kinds = new Set<string>();
    let out = text;
    for (const { pattern, kind } of this.entries) {
      const next = out.replace(pattern, `[REDACTED:${kind}]`);
      if (next !== out) kinds.add(kind);
      out = next;
    }
    return { text: out, kinds };
  }
}

/** Fields that hold the user's or a document's raw words: stored only if the user opted into transcript retention. */
const RAW_TEXT_KEYS: ReadonlySet<string> = new Set(['text', 'raw_text', 'user_text', 'prompt', 'transcript']);

/** Applies `scrub` to every string and object key, and removes raw-text fields unless `keepRawText`. */
export function redactDeep(v: unknown, scrub: (s: string) => string, keepRawText = false): unknown {
  if (typeof v === 'string') return scrub(v);
  if (Array.isArray(v)) return v.map((x) => redactDeep(x, scrub, keepRawText));
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [scrub(k), RAW_TEXT_KEYS.has(k) && typeof x === 'string' && !keepRawText ? '[REDACTED:raw_text]' : redactDeep(x, scrub, keepRawText)]),
    );
  }
  return v;
}

/** Audit event name for each state the machine enters; the rest are logged as `state.transition`. */
const EVENT_FOR_STATE: Partial<Record<State, string>> = {
  SANITISED: 'sanitised', BLOCKED_SECRET: 'secret.blocked', CLARIFYING: 'clarify.asked', RESOLVED: 'resolved', POLICY_CHECKED: 'policy.verdict',
  VERIFIED: 'verified', SENT_TO_WALLET: 'sent_to_wallet', POST_VERIFIED: 'post_verified',
};

export interface AuditInput {
  request_id: string;
  event: string;
  data: Record<string, unknown>;
  stub?: boolean;
}

export function flowEventToAudit(e: FlowEvent): AuditInput {
  if (e.type === 'approved') return { request_id: e.request_id, event: 'approved', data: { state: e.state, digest: e.digest } };
  if (e.type === 'state.refused') return { request_id: e.request_id, event: 'state.refused', data: { from: e.from, ...(e.to ? { to: e.to } : {}), reason: e.reason } };
  return { request_id: e.request_id, event: EVENT_FOR_STATE[e.to] ?? 'state.transition', data: { from: e.from, to: e.to, ...(e.detail ? { detail: e.detail } : {}) } };
}
