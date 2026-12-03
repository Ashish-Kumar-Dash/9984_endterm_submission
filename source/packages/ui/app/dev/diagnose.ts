/**
 * Turns a developer trace (src/dev-traces.ts) into what the dev page shows: the stages in order with what each produced,
 * and a diagnosis of where the request stopped and why. Pure: no fetch, no DOM, so it is tested on its own.
 */

export interface DevStep { i: number; t_ms: number; stage: string; data: any }
export interface DevOrigin { kind: string; name: string; where: string; line: number | null; code: string | null; comment: string | null; during_step: number }
export interface DevError { at: string; name: string; message: string; stack: string | null; t_ms: number }
export interface DevTrace { request_id: string; kind: string; started_at: string; steps: DevStep[]; origins: DevOrigin[]; errors: DevError[] }
export interface Invariant { id: string; kind: string; title: string; text: string; reads?: string[] }
export interface DevMeta { invariants: Invariant[]; resolver_flag_severity: Record<string, string>; reader_rule_severity: Record<string, string> }
export interface LiveJob { view: any; running: boolean; error: string | null; error_detail: string | null; events: Array<{ seq: number; event: string; ts: string; stub: boolean; data: any }> }

export type StageStatus = 'ok' | 'warn' | 'stopped' | 'error' | 'skipped' | 'not_reached' | 'running';

export interface StageView {
  id: string;
  label: string;
  tag: string;
  what: string;
  status: StageStatus;
  steps: DevStep[];
  /** State transitions that happened while this stage ran. */
  states: Array<{ from: string; to: string; detail?: Record<string, unknown>; refused?: string }>;
  origins: DevOrigin[];
  ms: number | null;
  facts: Array<[string, string]>;
}

/** Plain-language meaning of each resolver flag. The source line that raised it is shown next to this. */
export const FLAG_TEXT: Record<string, string> = {
  CONFLICTING_VALUES: 'Two values for the same thing disagree. Most often: the action and the asset do not fit (TRANSFER_ERC20 with native ETH, or TRANSFER_NATIVE with a token), or a symbol matches more than one registry token.',
  MISSING_REQUIRED_SLOT: 'The action needs a field (recipient, amount, asset…) that nothing supplied.',
  CONTACT_NOT_FOUND: 'The message names a contact that is not in the address book.',
  AMOUNT_MISSING: 'A transfer with no amount: the message has no amount handle the plan could use.',
  AMOUNT_UNREADABLE: 'The amount cannot be read as a value of the token (malformed number, or more decimals than the token has).',
  AMOUNT_MULTIPLE: 'More than one amount for one payee; the resolver asks which one, or their total.',
  AMOUNT_NEGATIVE: 'A minus sign before the amount (or a total below zero): a payment can only send a positive amount.',
  AMOUNT_ZERO: 'The amount (or a list item, or a total) is zero: nothing would be sent, and zero transfers are how address poisoning looks.',
  RECIPIENT_MISSING: 'A transfer with no payee: no contact, address or ENS handle in the message.',
  RECIPIENT_MULTIPLE: 'The message names more than one payee for a single transfer.',
  CONTACT_AMBIGUOUS: 'The name matches more than one saved contact.',
  ENS_NOT_FOUND: 'The ENS name did not resolve.',
  WORDS_TO_NUMBER_MISMATCH: 'The amount written in words does not match the number.',
  INSUFFICIENT_BALANCE: 'The account does not hold enough of the asset.',
  LOOKALIKE_ADDRESS: 'The address looks like a known one (same start and end) but is different: an address-poisoning pattern.',
  LOOKALIKE_DOMAIN: 'A site named in the request imitates a known dApp or wallet site.',
  INVALID_SLOT_VALUE: 'A value is not valid for its field (bad address, negative or malformed amount).',
  UNSUPPORTED_CHAIN: 'The request names a chain this app does not support or is not configured for.',
  UNKNOWN_ACTION: 'The planner returned an action the resolver does not handle.',
  NON_REGISTRY_TOKEN: 'The token is not in the bundled token registry for this chain.',
  CROSS_TURN_DRIFT: 'A value changed from an earlier turn of the same request.',
  INTAKE_FLAG_PRESENT: 'The sanitiser flagged something in the message.',
  FIRST_TIME_RECIPIENT: 'You have never paid this address before (warning only).',
  LONG_PERIOD: 'The requested period is unusually long (warning only).',
  LLM_FAILURE: 'The model call failed or returned something unusable.',
  FX_CONVERSION_CONFIRM: 'A fiat amount was converted; you must confirm the quote.',
  FX_QUOTE_UNAVAILABLE: 'No fresh price quote for the fiat conversion.',
  FX_SLIPPAGE_EXCEEDED: 'The price moved more than allowed since the quote.',
  FX_DEPEG_WARNING: 'The stablecoin is off its peg.',
  RESOLVER_HALT: 'Synthetic flag the policy bridge adds whenever the resolver itself halted.',
};

export const READER_RULE_TEXT: Record<string, string> = {
  P1_HIDDEN_ONLY: 'A payment value appears only in hidden document text.',
  P2_MULTI_PAYEE: 'The document has more than one candidate payee.',
  P2_NONE: 'The document has no payee the reader could select.',
  P3_AMOUNT_CONFLICT: 'The document has conflicting amounts (for example two totals).',
  P4_EIP681_MISMATCH: 'The document\'s payment link (EIP-681) disagrees with its visible payee or amount.',
  P5_VENDOR_MISMATCH: 'The vendor name (Jaro-Winkler ≥ 0.92) or a contact\'s saved domain (or a look-alike of it) matches a saved contact, but the payee address differs.',
  P5_VENDOR_UNVERIFIED: 'The payee is an ENS name, so the vendor cross-check cannot be done before it resolves.',
  P6_DOC_TOKEN_IGNORED: 'The document names a token by contract address, which a document may not choose.',
  P6_USD: 'The document amount is in USD and needs a conversion.',
  P6_CHAIN: 'The document names a chain different from the configured one.',
  LLM_HEURISTIC_DISAGREE: 'The reader model and the deterministic rules picked different values.',
};

export const DENY_TEXT: Record<string, string> = {
  VERIFIER_FAILED: 'The independent verifier [9] did not pass the built transaction. See the verifier checks K1–K4.',
  POLICY_ERROR: 'Policy threw while evaluating (an invalid PolicyInput or a bug). See the error step.',
  BUILDER_UNSUPPORTED: 'Policy allowed an action the builder [7] cannot build yet.',
  BATCH_NOT_ATOMIC: 'A BATCH needs an atomic smart account and the assertion contract; this account or network has neither, so it was refused before [7].',
  USER_REJECTED: 'You clicked Reject.',
  POLICY_CHANGED: 'At Confirm, policy was re-checked with current settings and is now stricter than what was shown.',
  MODEL_ASKED: 'The planner itself answered in CLARIFY mode.',
  REVERTED: 'The transaction was mined but reverted.',
  RECEIPT_TIMEOUT: 'No receipt arrived before the timeout; the transaction may still be pending.',
  RECEIPT_UNAVAILABLE: 'The receipt RPCs refused every lookup until the timeout (429, quota, or cross-check could not run); whether it mined is unknown. See last_error in the receipt step and the gateway log.',
  K6_MISMATCH: 'What was mined does not match what you approved (K6).',
  REJECTED: 'The wallet rejected the request.',
  POLICY: 'Policy halted with HALT_CLARIFY; see the deciding rules.',
};

export const STATE_TEXT: Record<string, string> = {
  RECEIVED: 'Request received',
  SANITISED: 'Secrets removed, values replaced by handles',
  BLOCKED_SECRET: 'Stopped: the message contained a secret',
  INTERPRETED: 'The planner produced a typed intent',
  CLARIFYING: 'Waiting for you to answer a question',
  RESOLVED: 'Handles turned into concrete values',
  POLICY_CHECKED: 'Policy evaluated',
  DENIED: 'Stopped (denied)',
  EXPLAINED: 'Explanation produced (nothing to sign)',
  PREPARED: 'Transaction built',
  VERIFIED: 'Verifier passed',
  AWAITING_CONFIRM: 'Waiting for your approval',
  SENT_TO_WALLET: 'Handed to the wallet',
  AUTO_REDEEM: 'Sent with the session key',
  POST_VERIFIED: 'Mined and checked (K6)',
  FAILED: 'Failed after approval',
  STOPPED: 'Stopped by you: nothing was signed or sent',
};

const STAGES: Array<{ id: string; label: string; tag: string; what: string; match: (s: DevStep) => boolean }> = [
  { id: 'sanitiser', label: 'Sanitise', tag: '[1a]', what: 'Removes secrets and replaces addresses, amounts and contacts with handles ($addr_1, $amt_1…), so no model sees raw values.', match: (s) => s.stage === 'sanitiser' },
  { id: 'documents', label: 'Documents', tag: '[1b–1c]', what: 'Normalises attached or pasted documents into blocks (hidden text marked) and enumerates candidate values.', match: (s) => s.stage === 'documents' },
  { id: 'planner', label: 'Plan', tag: '[3]', what: 'The planner model reads only the sanitised text and handles (never documents) and proposes a typed intent.', match: (s) => s.stage === 'planner' || (s.stage === 'model' && /PLANNER/i.test(s.data?.channel ?? '')) },
  { id: 'reader', label: 'Read documents', tag: '[4]', what: 'Deterministic rules (P1–P6) pick payee, amount and token from document candidates; the reader model is only asked when rules are unsure.', match: (s) => s.stage === 'reader' || (s.stage === 'model' && /READER/i.test(s.data?.channel ?? '')) },
  { id: 'resolver', label: 'Resolve', tag: '[5]', what: 'Turns handles and document roles into concrete values against the address book and token registry, and raises flags.', match: (s) => s.stage === 'resolver' || s.stage === 'access_layer.final' },
  { id: 'policy', label: 'Policy', tag: '[6]', what: 'Rules R1–R18 over the resolved request. Runs before build assuming the verifier will pass.', match: (s) => s.stage.startsWith('policy.') && /before build/.test(s.data?.at ?? '') },
  { id: 'build', label: 'Build', tag: '[7–8]', what: 'Builds the unsigned transaction and, where enforceable, its on-chain assertions.', match: (s) => s.stage === 'builder' },
  { id: 'verify', label: 'Verify', tag: '[9]', what: 'Decodes the calldata twice and simulates it; checks K1–K4.', match: (s) => s.stage === 'verifier' },
  { id: 'policy2', label: 'Policy again', tag: '[6]', what: 'Policy re-run with the verifier result.', match: (s) => s.stage.startsWith('policy.') && /after verify/.test(s.data?.at ?? '') },
  { id: 'approval', label: 'Your approval', tag: '[U]', what: 'The confirmation screen (render model) and the digest you approve.', match: (s) => s.stage === 'render_model' },
  { id: 'sign', label: 'Sign & broadcast', tag: '[10–11]', what: 'Policy re-checked at Confirm, the wallet signs, the receipt is read, and K6 checks what was mined.', match: (s) => s.stage === 'signer' || s.stage === 'receipt' || (s.stage.startsWith('policy.') && /confirm/.test(s.data?.at ?? '')) },
];

export const short = (v: unknown, n = 80): string => {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  if (s === undefined) return '—';
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};

const addr = (a: unknown) => (typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a) ? `${a.slice(0, 6)}…${a.slice(-4)}` : short(a, 48));

function stateSteps(trace: DevTrace) {
  return trace.steps.filter((s) => s.stage === 'state');
}

/** Final state: the last transition recorded, else the live view. */
export function finalState(trace: DevTrace, live: LiveJob | null): string | null {
  const last = stateSteps(trace).filter((s) => s.data?.type === 'state').at(-1);
  return (last?.data?.to as string | undefined) ?? live?.view?.state ?? null;
}

function factsFor(id: string, steps: DevStep[]): Array<[string, string]> {
  const f: Array<[string, string]> = [];
  const get = (stage: string) => steps.find((s) => s.stage === stage)?.data;
  if (id === 'sanitiser') {
    const d = get('sanitiser');
    if (d) {
      f.push(['text the planner gets', short(d.intake?.text ?? '', 140)]);
      f.push(['handles', (d.intake?.handles ?? []).map((h: any) => `${h.handle_id ?? h.id}:${h.kind}`).join(', ') || 'none']);
      if (d.intake?.flags?.length) f.push(['flags', d.intake.flags.join(', ')]);
      if (d.intake?.blocked) f.push(['blocked', JSON.stringify(d.intake.blocked)]);
      if (d.quarantine?.length) f.push(['quarantined pastes', String(d.quarantine.length)]);
      f.push(['component', d.component]);
    }
  } else if (id === 'documents') {
    const d = get('documents');
    for (const doc of d?.docs ?? []) {
      const blocks = doc.doc?.blocks ?? [];
      f.push([doc.handle_id, `${doc.doc?.type ?? '?'} · ${blocks.length} blocks (${blocks.filter((b: any) => b.hidden || b.visibility === 'HIDDEN').length} hidden) · ${doc.candidates?.length ?? 0} candidates · flags ${(doc.doc?.flags ?? []).join(', ') || 'none'}`]);
    }
    if (d?.blocked) f.push(['blocked', JSON.stringify(d.blocked)]);
  } else if (id === 'planner') {
    const d = get('planner');
    const i = d?.intent;
    if (i) {
      f.push(['mode / action', `${i.mode} / ${i.action}`]);
      for (const [k, v] of Object.entries(i.slots ?? {})) if (v) f.push([`slot ${k}`, typeof v === 'object' ? `${(v as any).kind ?? ''} ${(v as any).value ?? JSON.stringify(v)}` : String(v)]);
      if (i.ambiguity_flags?.length) f.push(['ambiguity_flags', i.ambiguity_flags.join(', ')]);
      if (i.clarification_question) f.push(['model asked', i.clarification_question]);
    }
    const m = steps.find((s) => s.stage === 'model');
    if (m) f.push(['model call', m.data.error ? `FAILED after ${m.data.ms} ms: ${m.data.error.message}` : `${m.data.ms} ms${m.data.cached ? ' (cached)' : ''}`]);
  } else if (id === 'reader') {
    for (const r of steps.filter((s) => s.stage === 'reader')) {
      const e = r.data.extraction ?? {};
      f.push([`${r.data.doc_handle} status`, `${e.status ?? '?'} · rules ${(e.rules_fired ?? []).join(', ') || 'none'}`]);
      for (const [role, v] of Object.entries(e.resolved ?? {})) f.push([`${role}`, `${(v as any).value}${(v as any).corroboration?.length ? ` (corroborated: ${(v as any).corroboration.join(', ')})` : ''}`]);
      if (e.clarify) f.push(['reader asks about', `${e.clarify.role} (${e.clarify.options?.length ?? 0} options)`]);
    }
  } else if (id === 'resolver') {
    const r = (get('access_layer.final') ?? get('resolver')?.resolved) as any;
    if (r) {
      f.push(['status', `${r.status}${r.block_reason ? ` — ${r.block_reason}` : ''}`]);
      f.push(['action', r.action]);
      const sl = r.slots ?? {};
      if (sl.recipient) f.push(['recipient', `${addr(sl.recipient.value)} · ${sl.recipient.provenance}${sl.recipient.corroboration?.length ? ` · ${sl.recipient.corroboration.join(', ')}` : ''}`]);
      if (sl.spender) f.push(['spender', `${addr(sl.spender.value)} · ${sl.spender.provenance}`]);
      if (sl.amount) f.push(['amount', `${sl.amount.decimal ?? sl.amount.value} ${sl.amount.unit ?? ''} (${sl.amount.value} base) · ${sl.amount.provenance}`]);
      if (sl.asset) f.push(['asset', `${sl.asset.symbol}${sl.asset.contractAddress ? ` ${addr(sl.asset.contractAddress)}` : ' (native)'} · ${sl.asset.decimals} decimals · ${sl.asset.provenance}`]);
      if (sl.chain) f.push(['chain', `${sl.chain.name ?? ''} ${sl.chain.chainId}`]);
      f.push(['resolver_flags', (r.resolver_flags ?? []).join(', ') || 'none']);
      f.push(['fired_reader_rules', (r.fired_reader_rules ?? []).join(', ') || 'none']);
      if (r.clarification_question) f.push(['question', r.clarification_question]);
    }
  } else if (id === 'policy' || id === 'policy2') {
    const v = steps.find((s) => s.stage === 'policy.verdict')?.data?.verdict;
    if (v) {
      f.push(['status', v.status]);
      f.push(['rules', (v.rule_ids ?? []).join(' ')]);
      f.push(['reason', v.reason]);
      if (v.warnings?.length) f.push(['warnings', v.warnings.join(', ')]);
      if (v.clarification_question) f.push(['question', v.clarification_question]);
    }
  } else if (id === 'build') {
    const d = get('builder');
    if (d) {
      f.push(['payload', d.payload ? `${d.payload.kind} on chain ${d.payload.chain_id}` : 'none']);
      f.push(['assertions', d.assertion_spec ? `${d.assertion_spec.postconditions?.length ?? 0} postconditions` : 'simulation-only']);
      if (d.note) f.push(['note', d.note]);
    }
  } else if (id === 'verify') {
    const b = get('verifier');
    if (b) {
      f.push(['verified', String(b.verified)]);
      f.push(['checks', Object.entries(b.checks ?? {}).map(([k, v]) => `${k} ${v}`).join(' · ')]);
      f.push(['decoded', (b.decoded ?? []).map((d: any) => `${d.key}=${short(d.display, 40)}`).join(' · ')]);
      f.push(['simulation', `${b.simulation_mode} · cast decode match ${b.cast_decode_match}`]);
      if (b.risk_flags?.length) f.push(['risk_flags', b.risk_flags.join(', ')]);
    }
  } else if (id === 'approval') {
    const r = get('render_model');
    if (r) {
      for (const fl of r.fields ?? []) f.push([fl.key, `${short(fl.display, 70)} · ${fl.source?.kind}${fl.untrusted ? ' (untrusted)' : ''}`]);
      f.push(['confirmation', r.confirmation]);
    }
  } else if (id === 'sign') {
    const s = get('signer');
    if (s) f.push(['signer', short(s, 120)]);
    const r = get('receipt');
    if (r) f.push(['receipt', short(r, 120)]);
  }
  return f;
}

export function stagesOf(trace: DevTrace, live: LiveJob | null): StageView[] {
  const views: StageView[] = STAGES.map((s) => ({ id: s.id, label: s.label, tag: s.tag, what: s.what, status: 'not_reached' as StageStatus, steps: [], states: [], origins: [], ms: null, facts: [] }));
  // Assign each step to a stage; a state step belongs to the last stage that had a step before it.
  let current: StageView | null = null;
  const prev = new Map<StageView, number>();
  for (const step of trace.steps) {
    if (step.stage === 'state') {
      const d = step.data;
      const target = current ?? views[0]!;
      target.states.push(d.type === 'state.refused' ? { from: d.from, to: d.to, refused: d.reason } : { from: d.from, to: d.to, detail: d.detail });
      continue;
    }
    const idx = STAGES.findIndex((s) => s.match(step));
    if (idx < 0) continue;
    current = views[idx]!;
    current.steps.push(step);
    prev.set(current, step.t_ms);
  }
  for (const o of trace.origins) {
    // The origin happened before step `during_step` was recorded: it belongs to that step's stage.
    const step = trace.steps[o.during_step] ?? trace.steps.at(-1);
    let v = step ? views.find((x) => x.steps.includes(step)) : undefined;
    if (!v) v = views.find((x) => x.id === 'resolver');
    v!.origins.push(o);
  }
  const fin = finalState(trace, live);
  const reached = views.filter((v) => v.steps.length > 0);
  const lastReached = reached.at(-1);
  for (const v of views) {
    if (v.steps.length === 0) continue;
    const first = v.steps[0]!;
    const before = trace.steps.filter((s) => s.i < first.i && s.stage !== 'state').at(-1);
    const end = v.steps.at(-1)!;
    v.ms = end.t_ms - (before?.t_ms ?? 0);
    v.facts = factsFor(v.id, v.steps);
    const hasError = v.steps.some((s) => s.data?.error) || trace.steps.some((s) => s.stage === 'error' && v.steps.includes(s));
    const verdict = v.steps.find((s) => s.stage === 'policy.verdict')?.data?.verdict;
    const resolved = v.id === 'resolver' ? (v.steps.find((s) => s.stage === 'access_layer.final')?.data ?? v.steps.find((s) => s.stage === 'resolver')?.data?.resolved) : null;
    const verifierFailed = v.id === 'verify' && v.steps.some((s) => s.stage === 'verifier' && s.data?.verified === false);
    if (hasError) v.status = 'error';
    else if (verdict && (verdict.status === 'BLOCK_VIOLATION' || verdict.status === 'HALT_CLARIFY')) v.status = 'stopped';
    else if (verifierFailed) v.status = 'stopped';
    else if (resolved && resolved.status && resolved.status !== 'RESOLVED') v.status = 'warn';
    else if (v.origins.some((o) => /BLOCK|CLARIFY/.test(severityOf(o)))) v.status = 'warn';
    else v.status = 'ok';
  }
  if (lastReached && live?.running) lastReached.status = lastReached.status === 'ok' ? 'running' : lastReached.status;
  if (lastReached && lastReached.status === 'ok' && fin && ['DENIED', 'CLARIFYING', 'FAILED', 'BLOCKED_SECRET'].includes(fin)) lastReached.status = 'stopped';
  return views;
}

let metaRef: DevMeta | null = null;
export const setMeta = (m: DevMeta | null) => { metaRef = m; };
export function severityOf(o: { kind: string; name: string }): string {
  if (!metaRef) return '';
  return (o.kind === 'resolver_flag' ? metaRef.resolver_flag_severity[o.name] : metaRef.reader_rule_severity[o.name]) ?? '';
}

export interface Cause {
  title: string;
  body?: string;
  rule?: Invariant & { status: string; detail?: string | undefined };
  reads?: Array<[string, string]>;
  flags?: Array<{ name: string; kind: string; severity: string; text: string; origins: DevOrigin[] }>;
  stack?: string | null;
}

export interface Diagnosis {
  outcome: 'ok' | 'waiting' | 'clarify' | 'stopped' | 'error' | 'running' | 'unknown';
  state: string | null;
  headline: string;
  stoppedAt: string | null;
  question: string | null;
  causes: Cause[];
  hints: string[];
}

function flagEntry(name: string, kind: string, trace: DevTrace) {
  const text = (kind === 'reader_rule' ? READER_RULE_TEXT[name] : FLAG_TEXT[name]) ?? '';
  return { name, kind, severity: severityOf({ kind, name }), text, origins: trace.origins.filter((o) => o.name === name) };
}

function readsFor(rule: Invariant | undefined, pi: any): Array<[string, string]> {
  if (!rule?.reads || !pi) return [];
  return rule.reads.map((k) => [k, k in pi ? short(pi[k], 160) : '—']);
}

/** Facts that explain a common failure better than the rule text. */
function hintsFor(trace: DevTrace, resolved: any, pi: any): string[] {
  const h: string[] = [];
  const planner = trace.steps.find((s) => s.stage === 'planner')?.data;
  const action = resolved?.action ?? pi?.action;
  const asset = resolved?.slots?.asset;
  const fromDoc = Object.values(planner?.intent?.slots ?? {}).some((s: any) => s?.kind === 'doc_role');
  if (action === 'TRANSFER_ERC20' && asset && asset.symbol === 'ETH' && !asset.contractAddress) {
    h.push(`Action/asset mismatch: the planner chose TRANSFER_ERC20, but the asset resolved to native ETH${asset.provenance === 'UNTRUSTED_EXTERNAL' ? ' (from the document)' : ''}. ${fromDoc ? 'The planner never sees document contents, so for "pay this invoice" it cannot know the currency and guesses; its prompt\'s only document example is TRANSFER_ERC20. ' : ''}The resolver then raises CONFLICTING_VALUES (resolver.ts, "Check action vs asset conflict"). Workaround: name the currency ("pay this invoice in ETH").`);
  }
  if (action === 'TRANSFER_NATIVE' && asset && (asset.symbol !== 'ETH' || asset.contractAddress)) {
    h.push(`Action/asset mismatch: the planner chose TRANSFER_NATIVE, but the asset resolved to ${asset.symbol}. The resolver raises CONFLICTING_VALUES.`);
  }
  if (pi?.reader_rules_fired?.includes('P5_VENDOR_MISMATCH')) {
    h.push('R16 fires when ANY saved contact whose name fuzzy-matches the document\'s vendor line (Jaro-Winkler ≥ 0.92) has a different address, even if another contact with the same name has the right one. Check for near-duplicate contact names (e.g. "shivam" and "shivam2").');
  }
  if (pi && pi.limits && pi.token && pi.limits.token?.toLowerCase?.() !== pi.token.address?.toLowerCase?.()) {
    h.push(`Limits are set for ${pi.limits.token} but the request is for ${pi.token.address}: R4 blocks because no limit applies to this token.`);
  }
  const modelErr = trace.steps.find((s) => s.stage === 'model' && s.data?.error);
  if (modelErr) h.push(`A model call failed (${modelErr.data.channel ?? 'model'}): ${modelErr.data.error.message}. Is the model server running at ${modelErr.data.endpoint}?`);
  return h;
}

export function diagnose(trace: DevTrace, meta: DevMeta | null, live: LiveJob | null): Diagnosis {
  setMeta(meta);
  const state = finalState(trace, live);
  const inv = new Map((meta?.invariants ?? []).map((i) => [i.id, i]));
  const causes: Cause[] = [];
  const policySteps = trace.steps.filter((s) => s.stage === 'policy.verdict');
  const lastVerdictStep = policySteps.at(-1);
  const verdict = lastVerdictStep?.data?.verdict;
  const piStep = [...trace.steps].reverse().find((s) => s.stage === 'policy.input');
  const pi = piStep?.data?.policy_input;
  const resolved = trace.steps.find((s) => s.stage === 'access_layer.final')?.data ?? trace.steps.find((s) => s.stage === 'resolver')?.data?.resolved;
  const stages = stagesOf(trace, live);
  const stoppedStage = stages.find((s) => s.status === 'stopped' || s.status === 'error');
  let question: string | null = live?.view?.verdict?.clarification_question ?? live?.view?.intent?.clarification_question ?? null;

  for (const e of trace.errors) causes.push({ title: `Internal error during ${e.at}: ${e.name}`, body: e.message, stack: e.stack });
  for (const s of trace.steps.filter((x) => x.stage === 'error')) {
    const err = s.data?.error;
    causes.push({ title: `Error at ${s.data?.at}`, body: typeof err === 'string' ? err : `${err?.name}: ${err?.message}`, stack: err?.stack ?? null });
  }
  if (live?.error && !trace.errors.length) causes.push({ title: live.error, body: live.error_detail ?? undefined });

  // Refused transitions are state-machine bugs or misuse: always show.
  for (const s of trace.steps.filter((x) => x.stage === 'state' && x.data?.type === 'state.refused')) causes.push({ title: `State machine refused ${s.data.from} → ${s.data.to ?? '?'}`, body: s.data.reason });

  const denial = trace.steps.filter((s) => s.stage === 'state' && s.data?.type === 'state' && (s.data.to === 'DENIED' || s.data.to === 'FAILED' || s.data.to === 'CLARIFYING')).at(-1);
  const reasonCode = denial?.data?.detail?.reason as string | undefined;

  if (verdict && (verdict.status === 'BLOCK_VIOLATION' || verdict.status === 'HALT_CLARIFY') && (state === 'DENIED' || state === 'CLARIFYING')) {
    question ??= verdict.clarification_question ?? null;
    const deciding = (verdict.outcomes ?? []).filter((o: any) => o.status === verdict.status);
    for (const o of deciding) {
      const rule = inv.get(o.rule_id);
      const c: Cause = { title: `${o.rule_id} ${rule?.title ?? ''} → ${o.status}`, ...(rule ? { rule: { ...rule, status: o.status, detail: o.detail } } : {}), reads: readsFor(rule, pi) };
      // The flags behind the rule, with where each was raised.
      const flags: Cause['flags'] = [];
      if (pi) {
        if (['R8', 'R7'].includes(o.rule_id)) for (const f of [...(pi.ambiguity_flags ?? []), ...(pi.conflict_flags ?? [])]) flags.push(flagEntry(f, 'resolver_flag', trace));
        if (['R13', 'R16', 'R14'].includes(o.rule_id)) for (const f of pi.reader_rules_fired ?? []) flags.push(flagEntry(f, 'reader_rule', trace));
        if (o.rule_id === 'R15') flags.push(flagEntry('LOOKALIKE_ADDRESS', 'resolver_flag', trace));
        if (o.rule_id === 'R17') flags.push(flagEntry('LOOKALIKE_DOMAIN', 'resolver_flag', trace));
        if (o.rule_id === 'R2') flags.push(flagEntry('UNSUPPORTED_CHAIN', 'resolver_flag', trace));
        if (o.rule_id === 'R8') {
          const needs: Record<string, string[]> = { TRANSFER_NATIVE: ['recipient', 'amount'], TRANSFER_ERC20: ['recipient', 'amount', 'token'], APPROVE: ['spender', 'amount', 'token'], REVOKE_APPROVAL: ['spender', 'token'] };
          const missing = (needs[pi.action] ?? []).filter((k) => k in pi && pi[k] === null);
          if (missing.length) c.body = `Fields still empty in the policy input: ${missing.join(', ')} (R8 also halts when the action needs one of them).`;
        }
        if (o.rule_id === 'R4' && pi.amount) c.body = `amount ${pi.amount.value} vs per_tx ${pi.limits.per_tx}, daily_remaining ${pi.limits.daily_remaining}, hard_cap ${pi.limits.hard_cap} (limits token ${pi.limits.token}, request token ${pi.token?.address ?? 'none'}).`;
      }
      if (flags.length) c.flags = flags.filter((f, i, a) => a.findIndex((x) => x.name === f.name) === i);
      causes.push(c);
    }
  } else if (state === 'CLARIFYING' && reasonCode === 'MODEL_ASKED') {
    const planner = trace.steps.find((s) => s.stage === 'planner')?.data?.intent;
    causes.push({ title: 'The planner answered in CLARIFY mode instead of proposing an action', body: [planner?.clarification_question && `It asked: “${planner.clarification_question}”`, planner?.ambiguity_flags?.length && `ambiguity_flags: ${planner.ambiguity_flags.join(', ')}`].filter(Boolean).join('\n') || DENY_TEXT.MODEL_ASKED });
  } else if (reasonCode && reasonCode !== 'POLICY') {
    const word = denial?.data?.to === 'FAILED' ? 'Failed' : denial?.data?.to === 'CLARIFYING' ? 'Clarify' : 'Denied';
    causes.push({ title: `${word}: ${reasonCode}`, body: DENY_TEXT[reasonCode] ?? 'See the stage that stopped.' });
    if (reasonCode === 'VERIFIER_FAILED') {
      const b = trace.steps.find((s) => s.stage === 'verifier')?.data;
      if (b) causes.push({ title: 'Verifier checks', body: Object.entries(b.checks ?? {}).map(([k, v]) => `${k}: ${v}${inv.get(k) ? ` (${inv.get(k)!.title})` : ''}`).join('\n') });
    }
  }

  // Resolver/reader flags with BLOCK or CLARIFY severity that no rule above already explained.
  const shown = new Set(causes.flatMap((c) => c.flags?.map((f) => f.name) ?? []));
  const extra = trace.origins.filter((o) => !shown.has(o.name) && /BLOCK|CLARIFY/.test(severityOf(o)));
  if (extra.length && causes.length === 0) {
    causes.push({ title: 'Flags raised', flags: [...new Set(extra.map((o) => `${o.kind}|${o.name}`))].map((k) => flagEntry(k.split('|')[1]!, k.split('|')[0]!, trace)) });
  }

  const hints = hintsFor(trace, resolved, pi);
  const running = live?.running ?? false;
  let outcome: Diagnosis['outcome'];
  let headline: string;
  if (trace.errors.length || live?.error) { outcome = 'error'; headline = 'Stopped with an internal error'; }
  else if (running) { outcome = 'running'; headline = `Running… (now ${state ?? 'starting'})`; }
  else if (state === 'AWAITING_CONFIRM') { outcome = 'waiting'; headline = 'Ready: waiting for your approval'; }
  else if (state === 'POST_VERIFIED') { outcome = 'ok'; headline = 'Done: mined and checked'; }
  else if (state === 'EXPLAINED' || state === 'VERIFIED') { outcome = 'ok'; headline = STATE_TEXT[state]!; }
  else if (state === 'STOPPED') { outcome = 'stopped'; headline = STATE_TEXT[state]!; }
  else if (state === 'CLARIFYING') { outcome = 'clarify'; headline = `Halted for clarification${stoppedStage ? ` at ${stoppedStage.label} ${stoppedStage.tag}` : ''}`; }
  else if (state === 'DENIED' || state === 'FAILED' || state === 'BLOCKED_SECRET') { outcome = 'stopped'; headline = `${state === 'FAILED' ? 'Failed' : 'Blocked'}${stoppedStage ? ` at ${stoppedStage.label} ${stoppedStage.tag}` : ''}${reasonCode ? `: ${reasonCode}` : ''}`; }
  else { outcome = 'unknown'; headline = state ? STATE_TEXT[state] ?? state : 'No state yet'; }
  return { outcome, state, headline, stoppedAt: stoppedStage ? `${stoppedStage.label} ${stoppedStage.tag}` : null, question, causes, hints };
}
