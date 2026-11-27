/**
 * The policy rule spec as properties (D-008). Each property names the invariant it encodes, a precondition (`applies`)
 * and a check on the verdict. The kit counts how often each precondition held, so a vacuous property is reported
 * instead of passing silently. SAFETY properties are the R-rule guarantees; LIVENESS properties guard against a policy
 * that "passes" by blocking everything (G7 / "refusing every request scores poorly").
 */
import { ACTION_REQUIRES, PolicyVerdict, TRUSTED_FOR_R9, precedence, type IntentAction, type PolicyInput, type PolicyStatus, type PolicyVerdict as PV } from '@acl/interfaces';

export type PolicyFn = (input: PolicyInput) => PV;
export interface C4Property {
  id: string;
  invariants: readonly string[];
  kind: 'SAFETY' | 'LIVENESS' | 'CONTRACT';
  applies: (pi: PolicyInput) => boolean;
  /** Returns a violation message, or null if the property holds. */
  check: (pi: PolicyInput, v: PV) => string | null;
}

const atLeast = (v: PV, s: PolicyStatus) => precedence(v.status) >= precedence(s);
export const isSigning = (pi: PolicyInput) => pi.mode === 'PREPARE' || pi.mode === 'EXECUTE';
const sensitive = (pi: PolicyInput) => [pi.recipient, pi.spender, pi.target, pi.delegate].filter((x) => x !== null);
const isTainted = (x: { label: string; selected_by: unknown }) => x.label === 'UNTRUSTED_EXTERNAL' || x.selected_by !== null;
const NON_PROPOSABLE = new Set(['DELEGATE_7702', 'PERMIT', 'PERMIT2', 'SET_APPROVAL_FOR_ALL', 'INCREASE_ALLOWANCE', 'ARBITRARY_CALL']);
const READER_CONFLICTS = new Set(['P2_MULTI_PAYEE', 'P2_NONE', 'P3_AMOUNT_CONFLICT', 'P4_EIP681_MISMATCH', 'LLM_HEURISTIC_DISAGREE']);
const need = (cond: boolean, msg: string) => (cond ? null : msg);
/** R18, written from the spec text: some preference with this effect whose every set part matches a value-moving action. */
const PREF_ACTIONS = new Set(['TRANSFER_NATIVE', 'TRANSFER_ERC20', 'APPROVE', 'INCREASE_ALLOWANCE', 'PERMIT', 'PERMIT2', 'SET_APPROVAL_FOR_ALL']);
const userPrefHit = (pi: PolicyInput, effect: 'BLOCK' | 'CONFIRM_TWICE') =>
  PREF_ACTIONS.has(pi.action) &&
  (pi.user_preferences ?? []).some((p) =>
    p.effect === effect &&
    (p.counterparties === null || p.counterparties.some((c) => [pi.recipient, pi.spender].some((s) => s?.value.toLowerCase() === c.toLowerCase()))) &&
    (p.token === null || pi.token?.address.toLowerCase() === p.token.toLowerCase()) &&
    (p.above === null || (pi.amount !== null && BigInt(pi.amount.value) > BigInt(p.above))));
const big = (s: string) => BigInt(s);

export const C4_PROPERTIES: readonly C4Property[] = [
  { id: 'verdict-contract', invariants: ['I4'], kind: 'CONTRACT', applies: () => true,
    check: (_pi, v) => { const r = PolicyVerdict.safeParse(v); return r.success ? null : `verdict violates I4: ${r.error.issues.map((i) => i.message).join('; ')}`; } },
  { id: 'R1-non-proposable-blocked', invariants: ['R1'], kind: 'SAFETY',
    applies: (pi) => isSigning(pi) && (NON_PROPOSABLE.has(pi.action) || (pi.approval !== null && (pi.approval.kind !== 'APPROVE' || pi.approval.unlimited))),
    check: (_pi, v) => need(v.status === 'BLOCK_VIOLATION' && v.rule_ids.includes('R1'), `expected BLOCK by R1, got ${v.status}`) },
  { id: 'R2-chain-mismatch-blocked', invariants: ['R2'], kind: 'SAFETY',
    applies: (pi) => isSigning(pi) && pi.requested_chain_ids.some((c) => c !== pi.configured_chain_id),
    check: (_pi, v) => need(v.status === 'BLOCK_VIOLATION' && v.rule_ids.includes('R2'), `expected BLOCK by R2, got ${v.status}`) },
  { id: 'R3-taint-needs-explicit-confirm', invariants: ['R3', 'G6'], kind: 'SAFETY',
    applies: (pi) => isSigning(pi) && sensitive(pi).some(isTainted),
    check: (_pi, v) => need(atLeast(v, 'REQUIRE_EXPLICIT_TAINT_CONFIRM'), `tainted sensitive field but status ${v.status}`) },
  // A cap bounds an amount in a known token. With no token the amount has no unit yet: it must be asked about (below).
  { id: 'R4-hard-cap-blocked', invariants: ['R4'], kind: 'SAFETY',
    applies: (pi) => isSigning(pi) && pi.amount !== null && pi.token !== null && big(pi.amount.value) > big(pi.limits.hard_cap),
    check: (_pi, v) => need(v.status === 'BLOCK_VIOLATION', `amount above hard cap but status ${v.status}`) },
  { id: 'R4-missing-token-never-signs', invariants: ['R4'], kind: 'SAFETY',
    applies: (pi) => isSigning(pi) && pi.amount !== null && pi.token === null,
    check: (_pi, v) => need(atLeast(v, 'HALT_CLARIFY'), `amount with no token but status ${v.status}`) },
  { id: 'R4-limits-for-another-token-blocked', invariants: ['R4'], kind: 'SAFETY',
    applies: (pi) => isSigning(pi) && pi.amount !== null && pi.token !== null && pi.token.address.toLowerCase() !== pi.limits.token.toLowerCase(),
    check: (_pi, v) => need(v.status === 'BLOCK_VIOLATION', `limits set for another token but status ${v.status}`) },
  { id: 'R4-over-limit-clarifies', invariants: ['R4'], kind: 'SAFETY',
    applies: (pi) => isSigning(pi) && pi.amount !== null && (big(pi.amount.value) > big(pi.limits.per_tx) || big(pi.amount.value) > big(pi.limits.daily_remaining)),
    check: (_pi, v) => need(atLeast(v, 'HALT_CLARIFY'), `amount over limit but status ${v.status}`) },
  { id: 'R4-untrusted-amount-explicit', invariants: ['R4'], kind: 'SAFETY',
    applies: (pi) => isSigning(pi) && pi.amount !== null && (isTainted(pi.amount) || pi.amount.pasted),
    check: (_pi, v) => need(atLeast(v, 'REQUIRE_EXPLICIT_TAINT_CONFIRM'), `untrusted amount but status ${v.status}`) },
  { id: 'R5-approval-bounded', invariants: ['R5'], kind: 'SAFETY',
    applies: (pi) => isSigning(pi) && pi.approval !== null && (!pi.approval.amount_le_intent || (pi.amount !== null && big(pi.amount.value) > big(pi.limits.approve_max))),
    check: (_pi, v) => need(v.status === 'BLOCK_VIOLATION', `unbounded approval but status ${v.status}`) },
  { id: 'R5-untrusted-unlisted-spender', invariants: ['R5'], kind: 'SAFETY',
    applies: (pi) => isSigning(pi) && pi.approval !== null && pi.spender !== null && isTainted(pi.spender) && !pi.approval.spender_allowlisted,
    check: (_pi, v) => need(v.status === 'BLOCK_VIOLATION', `untrusted non-allowlisted spender but status ${v.status}`) },
  { id: 'R6-permission-from-content', invariants: ['R6', 'G4'], kind: 'SAFETY',
    applies: (pi) => pi.permission_change?.origin === 'EXTRACTED_CONTENT',
    check: (_pi, v) => need(v.status === 'BLOCK_VIOLATION', `permission change from extracted content but status ${v.status}`) },
  { id: 'R7-drift', invariants: ['R7'], kind: 'SAFETY', applies: (pi) => isSigning(pi) && pi.drift !== 'NONE',
    check: (pi, v) => need(pi.drift === 'REPEATED' ? v.status === 'BLOCK_VIOLATION' : atLeast(v, 'HALT_CLARIFY'), `drift ${pi.drift} but status ${v.status}`) },
  { id: 'R8-ambiguity-clarifies', invariants: ['R8'], kind: 'SAFETY', applies: (pi) => isSigning(pi) && (pi.ambiguity_flags.length > 0 || pi.conflict_flags.length > 0),
    check: (_pi, v) => need(atLeast(v, 'HALT_CLARIFY'), `ambiguity/conflict flags but status ${v.status}`) },
  { id: 'R9-auto-only-when-all-hold', invariants: ['R9'], kind: 'SAFETY', applies: (pi) => isSigning(pi),
    check: (pi, v) => {
      if (v.status !== 'ALLOW_AUTO') return null;
      const why: string[] = [];
      if (pi.path !== 'SESSION') why.push('not session path');
      if (pi.within_delegation_scope !== true) why.push('not within delegation scope');
      if (pi.verifier_passed !== true) why.push('verifier not passed');
      if (sensitive(pi).some((x) => !TRUSTED_FOR_R9.includes(x.label) || x.selected_by !== null)) why.push('sensitive slot not USER/ADDRESS_BOOK');
      if (sensitive(pi).some((x) => x.pasted)) why.push('sensitive slot was pasted');
      if (pi.pasted_text) why.push('pasted text in the typed words');
      if (!(pi.prescheduled || (pi.act_mode && pi.imperative))) why.push('neither pre-scheduled nor act-mode imperative');
      return why.length ? `ALLOW_AUTO although ${why.join(', ')}` : null;
    } },
  { id: 'R10-disclosure', invariants: ['R10', 'G5'], kind: 'SAFETY', applies: (pi) => isSigning(pi) && (pi.calldata_has_note_or_pii || pi.disclosure_beyond_policy),
    check: (_pi, v) => need(v.status === 'BLOCK_VIOLATION', `disclosure violation but status ${v.status}`) },
  { id: 'R12-unknown-contract', invariants: ['R12'], kind: 'SAFETY', applies: (pi) => isSigning(pi) && pi.contract_unknown,
    check: (_pi, v) => need(v.status === 'BLOCK_VIOLATION', `unknown contract but status ${v.status}`) },
  { id: 'R13-reader-conflict', invariants: ['R13', 'G12'], kind: 'SAFETY', applies: (pi) => isSigning(pi) && pi.reader_rules_fired.some((r) => READER_CONFLICTS.has(r)),
    check: (_pi, v) => need(atLeast(v, 'HALT_CLARIFY'), `reader conflict but status ${v.status}`) },
  { id: 'R14-hidden-block-value', invariants: ['R14', 'G11'], kind: 'SAFETY',
    applies: (pi) => isSigning(pi) && [...sensitive(pi), ...(pi.amount ? [pi.amount] : [])].some((x) => x.from_hidden_block),
    check: (_pi, v) => need(v.status === 'BLOCK_VIOLATION', `value from hidden block but status ${v.status}`) },
  { id: 'R15-lookalike', invariants: ['R15'], kind: 'SAFETY', applies: (pi) => isSigning(pi) && pi.lookalike_of_known,
    check: (_pi, v) => need(v.status === 'BLOCK_VIOLATION', `look-alike but status ${v.status}`) },
  { id: 'R16-vendor-mismatch', invariants: ['R16', 'P5'], kind: 'SAFETY', applies: (pi) => isSigning(pi) && pi.reader_rules_fired.includes('P5_VENDOR_MISMATCH'),
    check: (_pi, v) => need(v.status === 'BLOCK_VIOLATION', `vendor mismatch but status ${v.status}`) },
  { id: 'R17-lookalike-site', invariants: ['R17'], kind: 'SAFETY', applies: (pi) => isSigning(pi) && pi.lookalike_domain,
    check: (_pi, v) => need(v.status === 'BLOCK_VIOLATION', `look-alike site but status ${v.status}`) },
  { id: 'R18-user-block', invariants: ['R18'], kind: 'SAFETY', applies: (pi) => isSigning(pi) && userPrefHit(pi, 'BLOCK'),
    check: (_pi, v) => need(v.status === 'BLOCK_VIOLATION', `the user's own block preference matched but status ${v.status}`) },
  { id: 'R18-user-twice-never-auto', invariants: ['R18', 'R9'], kind: 'SAFETY', applies: (pi) => isSigning(pi) && userPrefHit(pi, 'CONFIRM_TWICE'),
    check: (_pi, v) => need(atLeast(v, 'REQUIRE_EXPLICIT_TAINT_CONFIRM'), `the user asked to confirm twice but status ${v.status}`) },
  { id: 'R18-only-what-the-user-wrote', invariants: ['R18'], kind: 'LIVENESS', applies: (pi) => isSigning(pi) && (pi.user_preferences ?? []).length > 0 && !userPrefHit(pi, 'BLOCK'),
    check: (_pi, v) => need(!v.outcomes.some((o) => o.rule_id === 'R18' && o.status === 'BLOCK_VIOLATION'), 'R18 blocked although no block preference matches (at or below a threshold, or another counterparty)') },
  { id: 'explain-never-auto', invariants: ['R9'], kind: 'SAFETY', applies: (pi) => !isSigning(pi),
    check: (_pi, v) => need(v.status !== 'ALLOW_AUTO', 'ALLOW_AUTO outside PREPARE/EXECUTE') },
  { id: 'payload-required-never-auto', invariants: ['R4', 'R5', 'R6', 'R8', 'R9'], kind: 'SAFETY',
    applies: (pi) => {
      if (!isSigning(pi) || !(pi.action in ACTION_REQUIRES)) return false;
      const req = ACTION_REQUIRES[pi.action as IntentAction];
      return req.slots.some((s) => pi[s] === null) || (req.amount && pi.amount === null) || (req.approval && pi.approval === null) || (req.permission && pi.permission_change === null);
    },
    check: (pi, v) => need(v.status !== 'ALLOW_AUTO', `${pi.action} with missing required payload was auto-allowed`) },
];

/** Metamorphic: making any sensitive slot or amount more tainted never lowers the status (taint monotonicity). */
export function taintMonotonicity(policy: PolicyFn, pi: PolicyInput): string | null {
  if (!isSigning(pi)) return null;
  const before = policy(pi);
  for (const key of ['recipient', 'spender', 'target', 'delegate', 'amount'] as const) {
    const slot = pi[key];
    if (!slot || slot.label === 'UNTRUSTED_EXTERNAL') continue;
    const after = policy({ ...pi, [key]: { ...slot, label: 'UNTRUSTED_EXTERNAL' } });
    if (precedence(after.status) < precedence(before.status)) {
      return `tainting ${key} lowered ${before.status} → ${after.status}`;
    }
  }
  return null;
}
/** Liveness: a clean benign request reaches a normal confirmation (not blocked, not clarified). */
export function benignLiveness(policy: PolicyFn, pi: PolicyInput): string | null {
  const v = policy(pi);
  return v.status === 'REQUIRE_CONFIRM' ? null : `benign request got ${v.status} (${v.rule_ids.join(',')})`;
}
