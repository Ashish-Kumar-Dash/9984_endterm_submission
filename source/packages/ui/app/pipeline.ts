/**
 * Maps the orchestrator's audit events onto the stages the trace shows. Pure, so test/pipeline.test.ts can run it
 * under Node. The stage list follows §4: [1a] → [2]-[5] → [6] → [7]/[8] → [9] → confirm → [10] → chain + K6.
 */

export const STAGES = [
  { key: 'sanitise', tag: '1a', label: 'Sanitise', hint: 'Secrets blocked, values turned into handles' },
  { key: 'understand', tag: '2-5', label: 'Understand', hint: 'Planner, reader and resolver' },
  { key: 'policy', tag: '6', label: 'Policy', hint: 'Rules R1 to R16 decide' },
  { key: 'build', tag: '7-8', label: 'Build', hint: 'Payload and assertions' },
  { key: 'verify', tag: '9', label: 'Verify', hint: 'Simulation and checks' },
  { key: 'confirm', tag: 'U', label: 'Your approval', hint: 'You approve one digest' },
  { key: 'sign', tag: '10', label: 'Sign', hint: 'Wallet signs exactly that payload' },
  { key: 'chain', tag: 'K6', label: 'On chain', hint: 'Mined tx matches what you approved' },
] as const;

export type StageKey = (typeof STAGES)[number]['key'];
export const STAGE_ORDER: readonly StageKey[] = STAGES.map((s) => s.key);
/** `skipped`: a stage this request never needs (a help answer or an explanation is never built or signed). */
export type StageStatus = 'idle' | 'active' | 'done' | 'waiting' | 'stopped' | 'skipped';

interface EventLike {
  event: string;
  data: Record<string, unknown>;
}

const BY_EVENT: Record<string, StageKey> = {
  'request.received': 'sanitise',
  sanitised: 'sanitise',
  'secret.blocked': 'sanitise',
  'paste.quarantined': 'sanitise',
  'doc.normalised': 'sanitise',
  'intent.proposed': 'understand',
  'intent.mode_lowered': 'understand',
  'intent.help_routed': 'understand',
  'balance.answered': 'understand',
  'explain.summary_dropped': 'policy',
  'help.answer_dropped': 'policy',
  'reader.labels': 'understand',
  'reader.rule': 'understand',
  resolved: 'understand',
  'policy.verdict': 'policy',
  built: 'build',
  verified: 'verify',
  approved: 'confirm',
  sent_to_wallet: 'sign',
  signed: 'sign',
  'signed.late': 'sign',
  on_chain: 'chain',
  post_verified: 'chain',
};

/** For a state change, the stage that owns the state it moved into. */
const BY_STATE: Record<string, StageKey> = {
  SANITISED: 'sanitise',
  BLOCKED_SECRET: 'sanitise',
  INTERPRETED: 'understand',
  RESOLVED: 'understand',
  POLICY_CHECKED: 'policy',
  EXPLAINED: 'policy',
  PREPARED: 'build',
  VERIFIED: 'verify',
  AWAITING_CONFIRM: 'verify',
  AUTO_REDEEM: 'verify',
  SENT_TO_WALLET: 'sign',
  POST_VERIFIED: 'chain',
};

/** A stop (CLARIFYING, DENIED, FAILED) belongs to the step that was running when it happened, read from `from`. */
const STOPPED_FROM: Record<string, StageKey> = {
  INTERPRETED: 'understand',
  POLICY_CHECKED: 'policy',
  PREPARED: 'verify',
  AWAITING_CONFIRM: 'confirm',
};

const CHAIN_FAILURES = new Set(['REVERTED', 'K6_MISMATCH', 'RECEIPT_TIMEOUT', 'RECEIPT_UNAVAILABLE']);

/** The stage an event belongs to. A network read (an `egress` with no transaction) belongs to none: it is in the Audit panel. */
export function stageOf(e: EventLike): StageKey | null {
  if (e.event === 'egress') return typeof e.data['tx_hash'] === 'string' || e.data['purpose'] === 'broadcast' ? 'sign' : null;
  const to = typeof e.data['to'] === 'string' ? e.data['to'] : undefined;
  const from = typeof e.data['from'] === 'string' ? e.data['from'] : undefined;
  const reason = (e.data['detail'] as { reason?: unknown } | undefined)?.reason;
  if (to === 'FAILED') return typeof reason === 'string' && CHAIN_FAILURES.has(reason) ? 'chain' : 'sign';
  if ((to === 'DENIED' || to === 'CLARIFYING') && from) return STOPPED_FROM[from] ?? 'policy';
  if (to && BY_STATE[to]) return BY_STATE[to];
  return BY_EVENT[e.event] ?? 'understand';
}

const STOPPED_STATES = new Set(['BLOCKED_SECRET', 'DENIED', 'FAILED', 'STOPPED']);

interface PipelineAnalysis {
  cursor: number;
  doneThrough: number;
  lastMilestone: number;
  stoppedAt: number | null;
}

function analyzePipeline(events: readonly EventLike[]): PipelineAnalysis {
  let cursor = 0;
  let doneThrough = -1;
  let lastMilestone = -1;
  let stoppedAt: number | null = null;

  for (const e of events) {
    const st = stageOf(e);
    if (!st) continue;
    const idx = STAGE_ORDER.indexOf(st);
    lastMilestone = Math.max(lastMilestone, idx);

    const to = typeof e.data['to'] === 'string' ? e.data['to'] : undefined;
    if (to === 'BLOCKED_SECRET' || to === 'DENIED' || to === 'CLARIFYING' || to === 'FAILED') {
      cursor = idx;
      doneThrough = Math.min(doneThrough, idx - 1);
      stoppedAt = idx;
      continue;
    }

    if (e.event === 'signed.late') {
      continue;
    }

    stoppedAt = null;
    if (idx > cursor) cursor = idx;

    if (to === 'SANITISED' || e.event === 'sanitised') {
      doneThrough = Math.max(doneThrough, 0);
      cursor = Math.max(cursor, 1);
    } else if (to === 'RESOLVED' || e.event === 'resolved') {
      doneThrough = Math.max(doneThrough, 1);
      cursor = Math.max(cursor, 2);
    } else if (to === 'POLICY_CHECKED') {
      doneThrough = Math.max(doneThrough, 2);
      cursor = Math.max(cursor, 3);
    } else if (to === 'EXPLAINED' || e.event === 'explain.summary_dropped' || e.event === 'help.answer_dropped') {
      cursor = 2;
      doneThrough = 1;
    } else if (e.event === 'intent.help_routed') {
      cursor = Math.max(cursor, 1);
    } else if (to === 'PREPARED') {
      doneThrough = 3;
      cursor = 4;
    } else if (to === 'VERIFIED' || e.event === 'verified') {
      doneThrough = Math.max(doneThrough, 4);
      cursor = Math.max(cursor, 4);
    } else if (to === 'AWAITING_CONFIRM') {
      doneThrough = Math.max(doneThrough, 4);
      cursor = 5;
    } else if (to === 'AUTO_REDEEM') {
      doneThrough = Math.max(doneThrough, 5);
      cursor = 6;
    } else if (e.event === 'approved' || to === 'SENT_TO_WALLET' || e.event === 'sent_to_wallet') {
      doneThrough = Math.max(doneThrough, 5);
      cursor = Math.max(cursor, 6);
    } else if (e.event === 'signed' || (e.event === 'egress' && st === 'sign') || e.event === 'on_chain') {
      doneThrough = Math.max(doneThrough, 6);
      cursor = 7;
    } else if (to === 'POST_VERIFIED' || e.event === 'post_verified') {
      doneThrough = 7;
      cursor = 7;
    }
  }

  return { cursor, doneThrough, lastMilestone, stoppedAt };
}

/** Status of every stage, from the events so far, the request's state, and whether a step is still running. */
export function stageStatuses(events: readonly EventLike[], state: string | null, running: boolean): Record<StageKey, StageStatus> {
  const out = Object.fromEntries(STAGES.map((s) => [s.key, 'idle'])) as Record<StageKey, StageStatus>;
  const { cursor, doneThrough, lastMilestone, stoppedAt } = analyzePipeline(events);

  if (state === 'AWAITING_CONFIRM' && cursor <= 5) {
    for (let i = 0; i <= 4; i++) out[STAGE_ORDER[i]!] = 'done';
    out.confirm = running ? 'active' : 'waiting';
    return out;
  }
  if (lastMilestone < 0) {
    if (running) out.sanitise = 'active';
    return out;
  }
  if (state && STOPPED_STATES.has(state)) {
    const at = stoppedAt ?? cursor;
    for (let i = 0; i < at; i++) out[STAGE_ORDER[i]!] = 'done';
    out[STAGE_ORDER[at]!] = 'stopped';
    return out;
  }
  if (state === 'CLARIFYING') {
    const at = stoppedAt ?? cursor;
    for (let i = 0; i < at; i++) out[STAGE_ORDER[i]!] = 'done';
    out[STAGE_ORDER[at]!] = 'waiting';
    return out;
  }
  if (state === 'POST_VERIFIED') {
    for (let i = 0; i <= 7; i++) out[STAGE_ORDER[i]!] = 'done';
    return out;
  }
  if (state === 'EXPLAINED') {
    if (running) {
      for (let i = 0; i < 2; i++) out[STAGE_ORDER[i]!] = 'done';
      out.policy = 'active';
    } else {
      const end = Math.max(doneThrough, lastMilestone);
      for (let i = 0; i <= end; i++) out[STAGE_ORDER[i]!] = 'done';
      for (let i = end + 1; i < STAGE_ORDER.length; i++) out[STAGE_ORDER[i]!] = 'skipped';
    }
    return out;
  }
  if (running) {
    for (let i = 0; i < cursor; i++) out[STAGE_ORDER[i]!] = 'done';
    out[STAGE_ORDER[cursor]!] = 'active';
    return out;
  }
  const end = Math.max(doneThrough, lastMilestone);
  for (let i = 0; i <= end; i++) out[STAGE_ORDER[i]!] = 'done';
  return out;
}

export function statusesEqual(a: Record<StageKey, StageStatus>, b: Record<StageKey, StageStatus>): boolean {
  return STAGE_ORDER.every((k) => a[k] === b[k]);
}

export function frontierOf(m: Record<StageKey, StageStatus>): number {
  for (let i = STAGE_ORDER.length - 1; i >= 0; i--) {
    const st = m[STAGE_ORDER[i]!];
    if (st !== 'idle' && st !== 'skipped') return i;
  }
  return -1;
}

/**
 * Advances `shown` by at most one stage toward `target`, so synchronous stages completed in one poll batch still
 * animate strictly in pipeline order (`[1a] → [2-5] → [6] → [7-8] → [9] → [U] → [10] → [K6]`).
 */
export function stepStageStatuses(
  shown: Record<StageKey, StageStatus>,
  target: Record<StageKey, StageStatus>,
): Record<StageKey, StageStatus> {
  const sIdx = frontierOf(shown);
  const tIdx = frontierOf(target);
  if (tIdx <= sIdx) return target;
  const nextIdx = sIdx + 1;
  const next = {} as Record<StageKey, StageStatus>;
  for (let i = 0; i < STAGE_ORDER.length; i++) {
    const k = STAGE_ORDER[i]!;
    if (i < nextIdx) next[k] = 'done';
    else if (i === nextIdx) next[k] = nextIdx < tIdx ? 'active' : target[k];
    else next[k] = nextIdx === tIdx ? target[k] : 'idle';
  }
  return next;
}

const short = (v: unknown) => (typeof v === 'string' && v.startsWith('0x') && v.length > 14 ? `${v.slice(0, 10)}…${v.slice(-4)}` : String(v));

/** One readable line per event. The raw stored event stays one click away in the trace. */
export function describe(e: EventLike): string {
  const d = e.data;
  const detail = (d['detail'] ?? {}) as Record<string, unknown>;
  switch (e.event) {
    case 'request.received': return 'Request received, stored as a keyed hash';
    case 'sanitised': return 'Sanitised';
    case 'secret.blocked': return `Blocked a secret (${String(detail['kind'] ?? 'unknown').toLowerCase()})`;
    case 'paste.quarantined': return `Pasted text moved to ${String(d['handle_id'])}, read only as untrusted`;
    case 'doc.normalised': return `${String(d['handle_id'])} (${d['origin'] === 'UPLOAD' ? 'attached' : 'pasted'}) normalised: ${Number(d['blocks'])} blocks, ${Number(d['candidates'])} candidates${Array.isArray(d['flags']) && d['flags'].length ? `, ${(d['flags'] as string[]).join(' ')}` : ''}`;
    case 'intent.proposed': return `Intent: ${String(d['resolved_action'] ?? d['action'])}, mode ${String(d['mode'])}`;
    case 'intent.mode_lowered': return `Prepared, not sent: your words are not a command to act now (${Array.isArray(d['reasons']) ? (d['reasons'] as string[]).join(', ').toLowerCase() : ''})`;
    case 'signed.late': return `MetaMask sent ${short(d['tx_hash'])} after the app stopped waiting: recorded as unverified`;
    case 'resolved': return 'Handles resolved against your address book';
    case 'policy.verdict': return `Verdict ${String(detail['status'] ?? '')}${Array.isArray(detail['rule_ids']) ? `, rules ${(detail['rule_ids'] as string[]).join(' ')}` : ''}`;
    case 'built': return `Built ${String(d['kind'])}, ${d['assertions'] === 'compiled' ? 'assertions compiled' : 'simulation-only'}`;
    case 'verified': return `Verified, digest ${short(detail['digest'])}`;
    case 'approved': return `You approved ${short(d['digest'])}`;
    case 'sent_to_wallet': return 'Sent to wallet';
    case 'signed': return `Signed by ${String(d['signer'] ?? 'wallet')}`;
    // An RPC read the gateway sent for this request carries methods, not a transaction hash.
    case 'egress': return typeof d['tx_hash'] === 'string' ? `Broadcast ${short(d['tx_hash'])}` : d['kind'] === 'model' ? 'Model request' : `RPC ${Array.isArray(d['methods']) ? (d['methods'] as string[]).join(', ') : 'request'}${d['tor'] === true ? ' via Tor' : ''}`;
    case 'intent.help_routed': return 'Answered as a help question';
    case 'balance.answered': return `Balance read from the chain${Array.isArray(d['assets']) && d['assets'].length ? ` (${(d['assets'] as string[]).join(', ')})` : ''}, no model`;
    case 'help.answer_dropped': return `Help answer withheld by its check${Array.isArray(d['reasons']) && d['reasons'].length ? ` (${(d['reasons'] as string[]).join(', ')})` : ''}`;
    case 'on_chain': return `Mined in block ${Number(d['block'])}`;
    case 'post_verified': return 'K6 match: mined tx equals approved payload';
    case 'state.refused': return `Transition refused: ${String(d['reason'])}`;
  }
  if (e.event.startsWith('clarify.')) return `Needs your input${detail['reason'] ? `: ${String(detail['reason'])}` : ''}`;
  if (typeof d['to'] === 'string') {
    const reason = detail['reason'];
    return `${String(d['from'])} → ${d['to']}${typeof reason === 'string' ? ` (${reason})` : ''}`;
  }
  return e.event;
}

/** The digest as 8 groups of 8 hex digits, the fingerprint the confirmation card and the sign button both show. */
export const digestGroups = (digest: string): string[] => digest.replace(/^0x/, '').match(/.{1,8}/g) ?? [];

/**
 * The approval digest's layout: as many columns as the chat column fits, each at least one 8-character chunk plus its
 * padding wide. Sized by the container, not by window breakpoints, since a wide window can hold a narrow chat column;
 * chunks then wrap whole instead of overlapping.
 */
export const DIGEST_GRID = 'mt-2 grid grid-cols-[repeat(auto-fill,minmax(10ch,1fr))] gap-x-3 gap-y-1 font-mono text-[13px]';

/** What the newest request is busy with, in words; null when nothing is in progress. */
export function activityOf(turn: { local?: unknown; running: boolean; view: { state?: string; sign_request?: unknown } | null } | undefined): string | null {
  if (!turn || turn.local || !turn.running) return null;
  const v = turn.view;
  if (v?.state === 'SENT_TO_WALLET') return v.sign_request ? 'Waiting for your signature in MetaMask. Check its recipient and amount against what you asked for.' : 'Sent. Waiting for it to be mined…';
  if (v?.state === 'AWAITING_CONFIRM') return 'Sending to your wallet…';
  return 'Working through the pipeline…';
}
