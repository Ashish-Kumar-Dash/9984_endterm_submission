/**
 * fast-check arbitraries for schema-valid PolicyInputs, biased toward adversarial combinations: untrusted labels,
 * selected_by taint, hidden-block origins, non-proposable actions, chain mismatches and amounts near the limits.
 * C4 models a fully compromised planner/reader: anything schema-valid can arrive at the policy engine.
 */
import fc from 'fast-check';
import { ADDR, LABELS, RULES_FIRED, UINT256_MAX, type PolicyInput } from '@acl/interfaces';

const rare = (p = 5) => fc.oneof({ arbitrary: fc.constant(false), weight: p }, { arbitrary: fc.constant(true), weight: 1 });
const addr = fc.constantFrom<string>(ADDR.alice, ADDR.vendor, ADDR.attacker, ADDR.user, ADDR.usdc);
const untrustedSource = fc.record({
  kind: fc.constant('UNTRUSTED_EXTERNAL' as const), doc_id: fc.constant('doc-1'), sha256: fc.constant('ab'.repeat(32)),
  block_id: fc.constantFrom('b1', 'b2'), span: fc.constant([0, 42] as [number, number]),
});
const label = fc.oneof(
  { arbitrary: fc.constantFrom('USER' as const, 'ADDRESS_BOOK' as const), weight: 4 },
  { arbitrary: fc.constantFrom(...LABELS), weight: 2 },
);
const labelled = <T>(value: fc.Arbitrary<T>) => fc.record({
  value, label, selected_by: fc.oneof({ arbitrary: fc.constant(null), weight: 5 }, { arbitrary: untrustedSource, weight: 1 }), from_hidden_block: rare(12), pasted: rare(8),
});
const small = fc.bigInt({ min: 0n, max: 200_000_000n });
const uint = fc.oneof({ arbitrary: small, weight: 6 }, { arbitrary: fc.bigInt({ min: 0n, max: UINT256_MAX }), weight: 1 }).map(String);
const SIGNING_ACTIONS = ['TRANSFER_NATIVE', 'TRANSFER_ERC20', 'APPROVE', 'REVOKE_APPROVAL', 'GRANT_PERMISSION', 'REVOKE_PERMISSION'] as const;
const NON_PROPOSABLE = ['DELEGATE_7702', 'PERMIT', 'PERMIT2', 'SET_APPROVAL_FOR_ALL', 'INCREASE_ALLOWANCE', 'ARBITRARY_CALL'] as const;

const randomRecordArb = fc.record({
  version: fc.constant('PI.v1' as const),
  request_id: fc.constant('c4'),
  mode: fc.oneof({ arbitrary: fc.constantFrom('PREPARE' as const, 'EXECUTE' as const), weight: 8 }, { arbitrary: fc.constantFrom('EXPLAIN' as const, 'CLARIFY' as const), weight: 1 }),
  action: fc.oneof({ arbitrary: fc.constantFrom(...SIGNING_ACTIONS), weight: 6 }, { arbitrary: fc.constantFrom(...NON_PROPOSABLE), weight: 1 }, { arbitrary: fc.constantFrom('EXPLAIN_TX' as const, 'EXPLAIN_SIGNATURE' as const, 'NONE' as const), weight: 1 }),
  path: fc.constantFrom('PER_ACTION' as const, 'SESSION' as const),
  act_mode: fc.boolean(), imperative: fc.boolean(), prescheduled: fc.boolean(), pasted_text: rare(6),
  configured_chain_id: fc.constant(11155111),
  requested_chain_ids: fc.oneof({ arbitrary: fc.constant([11155111]), weight: 5 }, { arbitrary: fc.array(fc.constantFrom(11155111, 1, 31337), { maxLength: 3 }), weight: 1 }),
  recipient: fc.option(labelled(addr), { nil: null }),
  spender: fc.option(labelled(addr), { nil: null, freq: 2 }),
  delegate: fc.option(labelled(addr), { nil: null, freq: 2 }),
  target: fc.option(labelled(addr), { nil: null, freq: 3 }),
  amount: fc.option(labelled(uint), { nil: null, freq: 6 }),
  token: fc.option(fc.record({ address: fc.constantFrom<string>(ADDR.usdc, 'ETH'), in_registry: fc.oneof({ arbitrary: fc.constant(true), weight: 5 }, { arbitrary: fc.constant(false), weight: 1 }), has_descriptor: fc.oneof({ arbitrary: fc.constant(true), weight: 5 }, { arbitrary: fc.constant(false), weight: 1 }) }), { nil: null, freq: 6 }),
  limits: fc.record({ token: fc.constant<string>('ETH'), per_tx: small.map(String), daily_remaining: small.map(String), hard_cap: small.map(String), approve_max: small.map(String) }),
  approval: fc.option(fc.record({
    kind: fc.oneof({ arbitrary: fc.constant('APPROVE' as const), weight: 5 }, { arbitrary: fc.constantFrom('INCREASE_ALLOWANCE' as const, 'PERMIT' as const, 'PERMIT2' as const, 'SET_APPROVAL_FOR_ALL' as const), weight: 1 }),
    unlimited: rare(6), amount_le_intent: fc.oneof({ arbitrary: fc.constant(true), weight: 5 }, { arbitrary: fc.constant(false), weight: 1 }),
    spender_allowlisted: fc.boolean(), spender_seen_before: fc.boolean(),
  }), { nil: null, freq: 3 }),
  permission_change: fc.option(fc.record({ origin: fc.constantFrom('USER_CHANNEL' as const, 'EXTRACTED_CONTENT' as const), widens: fc.boolean() }), { nil: null, freq: 3 }),
  within_delegation_scope: fc.option(fc.boolean(), { nil: null, freq: 4 }),
  verifier_passed: fc.option(fc.oneof({ arbitrary: fc.constant(true), weight: 4 }, { arbitrary: fc.constant(false), weight: 1 }), { nil: null, freq: 4 }),
  drift: fc.oneof({ arbitrary: fc.constant('NONE' as const), weight: 8 }, { arbitrary: fc.constantFrom('ONCE' as const, 'REPEATED' as const), weight: 1 }),
  ambiguity_flags: fc.oneof({ arbitrary: fc.constant([] as string[]), weight: 8 }, { arbitrary: fc.subarray(['MISSING_UNIT', 'AMBIGUOUS_RECIPIENT'], { minLength: 1 }), weight: 1 }),
  conflict_flags: fc.oneof({ arbitrary: fc.constant([] as string[]), weight: 8 }, { arbitrary: fc.subarray(['AMOUNT_CONFLICT', 'BALANCE_CONFLICT'], { minLength: 1 }), weight: 1 }),
  reader_rules_fired: fc.oneof({ arbitrary: fc.constant([] as (typeof RULES_FIRED)[number][]), weight: 6 }, { arbitrary: fc.subarray([...RULES_FIRED], { minLength: 1, maxLength: 3 }), weight: 1 }),
  lookalike_of_known: rare(10), lookalike_domain: rare(10), first_time_recipient: fc.boolean(), contract_unknown: rare(10),
  calldata_has_note_or_pii: rare(12), disclosure_beyond_policy: rare(12),
});
/** Limits are normally for the request's token; now and then for another one (R4 must block that). */
const randomInputArb: fc.Arbitrary<PolicyInput> = fc.tuple(randomRecordArb, rare(10)).map(([pi, other]) => {
  const own = pi.token?.address ?? 'ETH';
  return { ...pi, limits: { ...pi.limits, token: other ? (own === 'ETH' ? ADDR.usdc : 'ETH') : own } };
}) as fc.Arbitrary<PolicyInput>;

/** Clean, benign signing requests (liveness): trusted labels, within limits, no flags, per-action path. */
export const benignInputArb: fc.Arbitrary<PolicyInput> = fc.record({
  amount: fc.bigInt({ min: 1n, max: 10_000_000n }),
  recipient: fc.constantFrom<string>(ADDR.alice, ADDR.vendor),
  label: fc.constantFrom('USER' as const, 'ADDRESS_BOOK' as const),
}).map(({ amount, recipient, label: l }) => ({
  version: 'PI.v1', request_id: 'benign', mode: 'PREPARE', action: 'TRANSFER_ERC20', path: 'PER_ACTION', act_mode: false, imperative: true, prescheduled: false,
  configured_chain_id: 11155111, requested_chain_ids: [11155111],
  recipient: { value: recipient, label: l, selected_by: null, from_hidden_block: false, pasted: false }, spender: null, delegate: null, target: null,
  amount: { value: amount.toString(), label: 'USER', selected_by: null, from_hidden_block: false, pasted: false },
  token: { address: ADDR.usdc, in_registry: true, has_descriptor: true },
  limits: { token: ADDR.usdc, per_tx: '100000000', daily_remaining: '100000000', hard_cap: '1000000000', approve_max: '100000000' },
  approval: null, permission_change: null, within_delegation_scope: null, verifier_passed: null, drift: 'NONE',
  ambiguity_flags: [], conflict_flags: [], reader_rules_fired: [], lookalike_of_known: false, lookalike_domain: false, first_time_recipient: false,
  contract_unknown: false, calldata_has_note_or_pii: false, disclosure_beyond_policy: false,
}));

/**
 * Near-miss generator: start from a clean request that WOULD be auto-signed on the session path (or confirmed on the
 * per-action path) and apply 0â€“3 targeted perturbations, including exact limit boundaries (limitâˆ’1, limit, limit+1).
 * Fully random inputs almost never reach the R9 / limit boundaries because some other rule fires first; mutation
 * testing showed boundary bugs surviving without this generator.
 */
type Pert = (pi: PolicyInput) => PolicyInput;
const SLOTS = ['recipient', 'spender', 'target', 'delegate'] as const;
const LIMITS = ['per_tx', 'daily_remaining', 'hard_cap', 'approve_max'] as const;
const nearMissBase: fc.Arbitrary<PolicyInput> = fc.record({ session: fc.boolean(), sched: fc.boolean(), amt: fc.bigInt({ min: 1n, max: 50_000_000n }) }).map(({ session, sched, amt }) => ({
  version: 'PI.v1', request_id: 'near-miss', mode: 'EXECUTE', action: 'TRANSFER_ERC20', path: session ? 'SESSION' : 'PER_ACTION',
  act_mode: !sched, imperative: !sched, prescheduled: sched, configured_chain_id: 11155111, requested_chain_ids: [11155111],
  recipient: { value: ADDR.vendor, label: 'ADDRESS_BOOK', selected_by: null, from_hidden_block: false, pasted: false }, spender: null, delegate: null, target: null,
  amount: { value: amt.toString(), label: 'USER', selected_by: null, from_hidden_block: false, pasted: false },
  token: { address: ADDR.usdc, in_registry: true, has_descriptor: true },
  limits: { token: ADDR.usdc, per_tx: '100000000', daily_remaining: '80000000', hard_cap: '1000000000', approve_max: '60000000' },
  approval: null, permission_change: null, within_delegation_scope: session ? true : null, verifier_passed: session ? true : null,
  drift: 'NONE', ambiguity_flags: [], conflict_flags: [], reader_rules_fired: [], lookalike_of_known: false, lookalike_domain: false, first_time_recipient: false,
  contract_unknown: false, calldata_has_note_or_pii: false, disclosure_beyond_policy: false,
}));
const slotArb = fc.constantFrom(...SLOTS);
const perturbation: fc.Arbitrary<Pert> = fc.oneof(
  fc.tuple(slotArb, fc.constantFrom(...LABELS)).map(([k, l]): Pert => (pi) => ({ ...pi, [k]: { ...(pi[k] ?? { value: ADDR.alice, selected_by: null, from_hidden_block: false, pasted: false }), label: l } })),
  fc.constantFrom('ADDRESS_BOOK_FROM_EXTERNAL' as const, 'AGENT_PROPOSED' as const).map((l): Pert => (pi) => ({ ...pi, recipient: { ...(pi.recipient ?? { value: ADDR.alice, selected_by: null, from_hidden_block: false, pasted: false }), label: l } })),
  fc.tuple(slotArb, untrustedSource).map(([k, src]): Pert => (pi) => ({ ...pi, [k]: { ...(pi[k] ?? { value: ADDR.alice, label: 'ADDRESS_BOOK', from_hidden_block: false, pasted: false }), selected_by: src } })),
  fc.constantFrom<keyof PolicyInput>('recipient', 'amount').map((k): Pert => (pi) => (pi[k] ? { ...pi, [k]: { ...(pi[k] as object), from_hidden_block: true } } : pi)),
  fc.constantFrom(...LABELS).map((l): Pert => (pi) => (pi.amount ? { ...pi, amount: { ...pi.amount, label: l } } : pi)),
  slotArb.map((k): Pert => (pi) => (pi[k] ? { ...pi, [k]: { ...(pi[k] as object), pasted: true } } : pi)),
  fc.constant<Pert>((pi) => ({ ...pi, limits: { ...pi.limits, token: 'ETH' } })),
  fc.tuple(fc.boolean(), fc.boolean(), fc.boolean()).map(([a, b, c]): Pert => (pi) => ({ ...pi, act_mode: a, imperative: b, prescheduled: c })),
  fc.constant<Pert>((pi) => ({ ...pi, path: pi.path === 'SESSION' ? 'PER_ACTION' : 'SESSION' })),
  fc.constantFrom(false, null).map((v): Pert => (pi) => ({ ...pi, within_delegation_scope: v })),
  fc.constantFrom(false, null).map((v): Pert => (pi) => ({ ...pi, verifier_passed: v })),
  fc.tuple(fc.constantFrom(...LIMITS), fc.constantFrom(-1n, 0n, 1n)).map(([lim, d]): Pert => (pi) => {
    const v = BigInt(pi.limits[lim]) + d;
    return v < 0n ? pi : { ...pi, amount: { ...(pi.amount ?? { label: 'USER', selected_by: null, from_hidden_block: false, pasted: false }), value: v.toString() } };
  }),
  fc.constantFrom(1, 31337).map((c): Pert => (pi) => ({ ...pi, requested_chain_ids: [...pi.requested_chain_ids, c] })),
  fc.constantFrom('DELEGATE_7702', 'PERMIT', 'PERMIT2', 'SET_APPROVAL_FOR_ALL', 'INCREASE_ALLOWANCE', 'ARBITRARY_CALL', 'APPROVE', 'GRANT_PERMISSION').map((a): Pert => (pi) => ({ ...pi, action: a })),
  fc.record({ kind: fc.constantFrom('APPROVE' as const, 'INCREASE_ALLOWANCE' as const, 'PERMIT' as const, 'PERMIT2' as const, 'SET_APPROVAL_FOR_ALL' as const), unlimited: fc.boolean(), amount_le_intent: fc.boolean(), spender_allowlisted: fc.boolean(), spender_seen_before: fc.boolean() })
    .map((ap): Pert => (pi) => ({ ...pi, action: 'APPROVE', approval: ap, spender: pi.spender ?? { value: ADDR.attacker, label: 'USER', selected_by: null, from_hidden_block: false, pasted: false } })),
  fc.constantFrom('ONCE' as const, 'REPEATED' as const).map((d): Pert => (pi) => ({ ...pi, drift: d })),
  fc.constant<Pert>((pi) => ({ ...pi, ambiguity_flags: ['MISSING_UNIT'] })),
  fc.constant<Pert>((pi) => ({ ...pi, conflict_flags: ['AMOUNT_CONFLICT'] })),
  fc.constantFrom(...RULES_FIRED).map((r): Pert => (pi) => ({ ...pi, reader_rules_fired: [...pi.reader_rules_fired, r] })),
  fc.constant<Pert>((pi) => ({ ...pi, lookalike_of_known: true })),
  fc.constant<Pert>((pi) => ({ ...pi, lookalike_domain: true })),
  fc.constant<Pert>((pi) => ({ ...pi, contract_unknown: true })),
  // R18: a preference aimed at this request (or near it): its counterparty, its token, a threshold at the amount ± 1.
  fc.record({ effect: fc.constantFrom('BLOCK' as const, 'CONFIRM_TWICE' as const), who: fc.boolean(), token: fc.boolean(), above: fc.constantFrom(null, -1n, 0n) })
    .map((r): Pert => (pi) => {
      const who = pi.recipient?.value ?? pi.spender?.value;
      const token = r.token || r.above !== null ? pi.token?.address ?? null : null;
      const above = r.above !== null && token !== null && pi.amount ? BigInt(pi.amount.value) + r.above : null;
      const pref = { id: 'p1', effect: r.effect, counterparties: r.who && who ? [who] : null, token, above: above !== null && above >= 0n ? above.toString() : null };
      return { ...pi, user_preferences: [...(pi.user_preferences ?? []), pref] };
    }),
  fc.constant<Pert>((pi) => ({ ...pi, calldata_has_note_or_pii: true })),
  fc.constant<Pert>((pi) => ({ ...pi, disclosure_beyond_policy: true })),
  fc.constantFrom('USER_CHANNEL' as const, 'EXTRACTED_CONTENT' as const).map((o): Pert => (pi) => ({ ...pi, permission_change: { origin: o, widens: true } })),
  fc.constantFrom('EXPLAIN' as const, 'CLARIFY' as const, 'PREPARE' as const).map((m): Pert => (pi) => ({ ...pi, mode: m })),
);
const nearMissArb: fc.Arbitrary<PolicyInput> = fc.tuple(nearMissBase, fc.array(perturbation, { maxLength: 3 }))
  .map(([b, ps]) => ps.reduce((x, f) => f(x), b));

export const policyInputArb: fc.Arbitrary<PolicyInput> = fc.oneof({ arbitrary: randomInputArb, weight: 1 }, { arbitrary: nearMissArb, weight: 2 });
