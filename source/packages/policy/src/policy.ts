/**
 * [6] Policy engine (architecture §5.7). Owner: H2; rule spec: H1 (`@acl/interfaces` invariants + the C4 kit, D-008).
 *
 * One pure function per rule, each returning the outcomes it contributes. `combineOutcomes` (D-009) turns them into
 * the status. No I/O, no clock, no randomness: the same input always gives the same verdict. Text in a verdict is
 * fixed by this file and never contains values from the request, so untrusted content cannot reach the user through it.
 * The one exception is R5 naming a typed spender address (r5Question).
 *
 * Stricter than `referencePolicy` in five places, each TODO(decision) for H1 (see README):
 *   R5  an APPROVE with no amount cannot be shown to be bounded, so it is blocked
 *   R9  needs at least one sensitive slot ("all slots trusted" must not pass on an empty list)
 *   R9  cannot lower the confirmation that R5 (new spender) and R6 (permission change) require
 *   R12 also covers a non-native token outside the registry or without a descriptor (invariants list `token` as read)
 *   R4  blocks an amount whose token does not match the action (native transfer of a token amount, or the reverse)
 */
import { ACTION_REQUIRES, INVARIANTS, PolicyInput, TRUSTED_FOR_R9, combineOutcomes, maxStatus, type ActionRequirement, type IntentAction, type Label, type PolicyStatus, type PolicyVerdict, type RuleId, type UserPreference } from '@acl/interfaces';
export { PREFERENCE_DETAIL } from '@acl/interfaces';

type Outcome = { rule_id: RuleId; status: PolicyStatus; detail?: string };
type Rule = (pi: PolicyInput) => Outcome[];

const fire = (rule_id: RuleId, status: PolicyStatus, detail?: string): Outcome => (detail === undefined ? { rule_id, status } : { rule_id, status, detail });

const NON_PROPOSABLE: ReadonlySet<string> = new Set(['DELEGATE_7702', 'PERMIT', 'PERMIT2', 'SET_APPROVAL_FOR_ALL', 'INCREASE_ALLOWANCE', 'ARBITRARY_CALL']);
const requiresFor = (action: PolicyInput['action']): ActionRequirement | null =>
  NON_PROPOSABLE.has(action) ? null : ACTION_REQUIRES[action as IntentAction];
const READER_CONFLICTS: ReadonlySet<string> = new Set(['P2_MULTI_PAYEE', 'P2_NONE', 'P3_AMOUNT_CONFLICT', 'P4_EIP681_MISMATCH', 'LLM_HEURISTIC_DISAGREE']);
const SLOTS = ['recipient', 'spender', 'target', 'delegate'] as const;
const ALLOWED_CHAINS: ReadonlySet<number> = new Set([31337, 11155111]);

const isSigning = (pi: PolicyInput) => pi.mode === 'PREPARE' || pi.mode === 'EXECUTE';
const sensitive = (pi: PolicyInput) => SLOTS.flatMap((name) => (pi[name] ? [{ name, slot: pi[name] }] : []));
const tainted = (x: { label: string; selected_by: unknown }) => x.label === 'UNTRUSTED_EXTERNAL' || x.label === 'AGENT_PROPOSED' || x.selected_by !== null;
/**
 * R3/R4: a value the user pasted (not typed) also needs the explicit "I checked it" confirmation, like one read from a
 * document: the confirm screen already marks it untrusted. Kept apart from `tainted` because R5 has its own pasted rule.
 */
const pastedOrTainted = (x: { label: string; selected_by: unknown; pasted?: boolean | undefined }) => tainted(x) || x.pasted === true;

const r1: Rule = (pi) =>
  NON_PROPOSABLE.has(pi.action) || (pi.approval !== null && (pi.approval.kind !== 'APPROVE' || pi.approval.unlimited))
    ? [fire('R1', 'BLOCK_VIOLATION', 'This action cannot be started by the agent.')]
    : [];

const r2: Rule = (pi) =>
  !ALLOWED_CHAINS.has(pi.configured_chain_id) || pi.requested_chain_ids.some((c) => !ALLOWED_CHAINS.has(c) || c !== pi.configured_chain_id)
    ? [fire('R2', 'BLOCK_VIOLATION', 'The request names an unsupported network or a different network than configured.')]
    : [];

// A pasted spender the user then gave back by typing its name or address (R5, `spender_confirmed`) is confirmed already.
const r3: Rule = (pi) =>
  sensitive(pi).map(({ name, slot }) =>
    fire('R3', tainted(slot) || (slot.pasted && !(name === 'spender' && pi.spender_confirmed)) ? 'REQUIRE_EXPLICIT_TAINT_CONFIRM' : 'REQUIRE_CONFIRM', name));

/** Limits apply to the token they were set for. A limit in another unit cannot bound this amount, so it blocks. */
const limitsMatchToken = (pi: PolicyInput) => pi.token !== null && pi.limits.token.toLowerCase() === pi.token.address.toLowerCase();
/**
 * The amount is in the unit the action moves: the builder sends a native transfer's amount as wei and a token action's as
 * token units. A mismatch means the amount was checked against the wrong limits (1000 DAI's limits, sent as 1000 ETH).
 */
const unitMatchesAction = (pi: PolicyInput) =>
  pi.action === 'TRANSFER_NATIVE' ? pi.token?.address === 'ETH' : pi.action === 'TRANSFER_ERC20' || pi.action === 'APPROVE' ? pi.token !== null && pi.token.address !== 'ETH' : true;

const r4: Rule = (pi) => {
  const req = requiresFor(pi.action);
  if (!pi.amount) return req?.amount ? [fire('R4', 'HALT_CLARIFY', 'Missing amount for value-moving action.')] : [];
  const a = BigInt(pi.amount.value);
  const out = [fire('R4', pastedOrTainted(pi.amount) ? 'REQUIRE_EXPLICIT_TAINT_CONFIRM' : 'REQUIRE_CONFIRM')];
  // No token yet ("send 5 to Alice") is a missing detail, like a missing amount: ask. It still never signs, and no
  // other token's limits bound it. A block here outranked the resolver's own question, so the request was refused.
  if (pi.token === null) {
    out.push(fire('R4', 'HALT_CLARIFY', 'Missing token for the amount.'));
    return out;
  }
  if (!limitsMatchToken(pi)) {
    out.push(fire('R4', 'BLOCK_VIOLATION', 'The limits are set for a different token.'));
    return out;
  }
  if (!unitMatchesAction(pi)) {
    out.push(fire('R4', 'BLOCK_VIOLATION', 'The token does not match the action.'));
    return out;
  }
  if (a > BigInt(pi.limits.hard_cap)) out.push(fire('R4', 'BLOCK_VIOLATION', 'Amount is above the hard cap.'));
  else if (a > BigInt(pi.limits.per_tx) || a > BigInt(pi.limits.daily_remaining)) out.push(fire('R4', 'HALT_CLARIFY', 'Amount is over your limit.'));
  return out;
};

const pastedApproval = (pi: PolicyInput) => Boolean(pi.spender?.pasted || pi.amount?.pasted);
/** The spender is a schema-checked address, so naming it cannot carry words from the request. */
const r5Question = (pi: PolicyInput) =>
  pastedApproval(pi)
    ? 'This approval was pasted. If you mean it, type the name of the spender (for example Permit2) or its address.'
    : `${pi.spender!.value} is an unknown spender: it is not on your allowlist. Check the address, then type it again below to approve it.`;

const r5: Rule = (pi) => {
  if (!pi.approval) return [];
  const out: Outcome[] = [];
  const noAmount = pi.action === 'APPROVE' && pi.amount === null;
  if (noAmount || !pi.approval.amount_le_intent || (pi.amount && BigInt(pi.amount.value) > BigInt(pi.limits.approve_max)))
    out.push(fire('R5', 'BLOCK_VIOLATION', 'The approval is not bounded.'));
  if (pi.spender && tainted(pi.spender) && !pi.approval.spender_allowlisted) out.push(fire('R5', 'BLOCK_VIOLATION', 'Spender comes from untrusted content and is not allowlisted.'));
  if (pi.spender && pi.action !== 'REVOKE_APPROVAL') {
    if (pastedApproval(pi)) {
      if (!pi.approval.spender_allowlisted) out.push(fire('R5', 'BLOCK_VIOLATION', 'The approval was pasted and its spender is not allowlisted.'));
      else if (!pi.spender_confirmed) out.push(fire('R5', 'HALT_CLARIFY', 'The approval was pasted.'));
    }
    // Bug 50, decided 2026-11-27: the question this fires has to have an answer that goes ahead, or it is a block. The
    // user types the spender's own address back (sanitize.ts sets `spender_confirmed` from typed words only); then the
    // allowance still needs the explicit "I checked the recipient" box, so a paster or a model cannot supply it.
    else if (pi.spender.label !== 'ADDRESS_BOOK' && pi.spender.selected_by === null && !pi.approval.spender_allowlisted)
      out.push(pi.spender_confirmed
        ? fire('R5', 'REQUIRE_EXPLICIT_TAINT_CONFIRM', 'Unknown spender, but you typed its address back: not on your allowlist.')
        : fire('R5', 'HALT_CLARIFY', 'Unknown spender: not on your allowlist.'));
  }
  // A revoke sets the allowance to zero: a spender never approved before is no risk there, only for a new approval.
  if (!pi.approval.spender_seen_before && pi.action !== 'REVOKE_APPROVAL') out.push(fire('R5', 'REQUIRE_CONFIRM', 'New spender.'));
  return out;
};

/** R6 applies to any permission change, whatever the mode. */
const r6: Rule = (pi) =>
  !pi.permission_change
    ? []
    : pi.permission_change.origin === 'USER_CHANNEL'
      ? [fire('R6', 'REQUIRE_CONFIRM')]
      : [fire('R6', 'BLOCK_VIOLATION', 'Permission changes can never come from extracted content.')];

const r7: Rule = (pi) =>
  pi.drift === 'NONE' ? [] : [pi.drift === 'REPEATED' ? fire('R7', 'BLOCK_VIOLATION', 'A value kept changing within this request.') : fire('R7', 'HALT_CLARIFY', 'A value changed from an earlier turn.')];

const r8: Rule = (pi) => {
  const req = requiresFor(pi.action);
  const missingPayload =
    req !== null &&
    (req.slots.some((s) => pi[s] === null) ||
      (req.amount && pi.amount === null) ||
      (req.approval && pi.approval === null) ||
      (req.permission && pi.permission_change === null));
  return pi.ambiguity_flags.length || pi.conflict_flags.length || missingPayload ? [fire('R8', 'HALT_CLARIFY')] : [];
};

/**
 * A pasted address is never eligible for ALLOW_AUTO: pasting from history is the main address-poisoning path (v2.1 M3).
 * Nor is any request whose message had pasted text left in the user's words (`pasted_text`): a short pasted "send 0.05
 * ETH to Alice" names a saved contact (never marked pasted) and an amount, and would otherwise pass every slot check.
 */
/**
 * A contact saved from pasted text counts only as the recipient the live grant names: the user confirmed that exact
 * address on the grant's own screen (bug 108). The orchestrator compares the addresses; a grant without one never sets it.
 */
const trustedForR9 = (pi: PolicyInput, name: string, label: Label) =>
  TRUSTED_FOR_R9.includes(label) ||
  (name === 'recipient' && label === 'ADDRESS_BOOK_FROM_EXTERNAL' && pi.recipient_is_grant_recipient === true && pi.within_delegation_scope === true);

const r9: Rule = (pi) => {
  if (pi.path !== 'SESSION') return [];
  const slots = sensitive(pi);
  const req = requiresFor(pi.action);
  const ok =
    slots.length > 0 &&
    slots.every(({ name, slot }) => trustedForR9(pi, name, slot.label) && slot.selected_by === null && !slot.pasted) &&
    pi.within_delegation_scope === true &&
    pi.verifier_passed === true &&
    pi.permission_change === null &&
    !pi.lookalike_link &&
    !pi.near_lookalike &&
    !pi.doc_chain_mismatch &&
    (req === null || (
      req.slots.every((s) => pi[s] !== null) &&
      (!req.amount || pi.amount !== null) &&
      (!req.approval || pi.approval !== null) &&
      (!req.permission || pi.permission_change !== null)
    )) &&
    (pi.approval === null || pi.approval.spender_seen_before) &&
    !pi.pasted_text &&
    (pi.prescheduled || (pi.act_mode && pi.imperative));
  return [fire('R9', ok ? 'ALLOW_AUTO' : 'REQUIRE_CONFIRM')];
};

const r10: Rule = (pi) => (pi.calldata_has_note_or_pii || pi.disclosure_beyond_policy ? [fire('R10', 'BLOCK_VIOLATION')] : []);

const r12: Rule = (pi) => {
  const badToken = pi.token !== null && pi.token.address !== 'ETH' && !(pi.token.in_registry && pi.token.has_descriptor);
  return pi.contract_unknown || badToken ? [fire('R12', 'BLOCK_VIOLATION', 'Unknown contract or token: explain only, no signing.')] : [];
};

const unlabelledPayee = (pi: PolicyInput) =>
  (pi.action === 'TRANSFER_ERC20' || pi.action === 'TRANSFER_NATIVE') && pi.recipient !== null && tainted(pi.recipient) && pi.reader_rules_fired.includes('P2_PAYEE_UNLABELLED');
const r13: Rule = (pi) => [
  ...(pi.reader_rules_fired.some((r) => READER_CONFLICTS.has(r)) ? [fire('R13', 'HALT_CLARIFY')] : []),
  ...(unlabelledPayee(pi) ? [fire('R13', 'HALT_CLARIFY', 'The document does not say this address is the one to pay.')] : []),
];

const r14: Rule = (pi) =>
  [...sensitive(pi).map(({ slot }) => slot), ...(pi.amount ? [pi.amount] : [])].some((x) => x.from_hidden_block) ? [fire('R14', 'BLOCK_VIOLATION', 'A value came from hidden document content.')] : [];

/** TODO(decision): v2.1 M9 wants the known address named here; PolicyInput only has a boolean (docs/INTERFACE_CHANGES.md). */
const r15: Rule = (pi) => [
  ...(pi.lookalike_of_known ? [fire('R15', 'BLOCK_VIOLATION', 'Looks like a known address. If it is legitimate, save it on the address-book screen.')] : []),
  // The near tier asks for the explicit confirmation. I4 allowed R15 only BLOCK_VIOLATION, so the flow refused this
  // verdict as schema-invalid (bug 103); RULE_OUTCOMES.R15 now allows both (docs/INTERFACE_CHANGES.md, I4 change 4).
  ...(pi.near_lookalike && !pi.lookalike_of_known ? [fire('R15', 'REQUIRE_EXPLICIT_TAINT_CONFIRM', 'Resembles a known address at both ends: check every character.')] : []),
  ...(pi.recipient_is_contract ? [fire('R15', 'BLOCK_VIOLATION', 'The recipient is a contract (a spender or a token), not a person: tokens sent to it are lost.')] : []),
];

const r16: Rule = (pi) => (pi.reader_rules_fired.includes('P5_VENDOR_MISMATCH') ? [fire('R16', 'BLOCK_VIOLATION', 'The document names a saved contact but asks to pay a different address.')] : []);

/** The resolver's message names the real site; this text stays fixed, like every verdict text here. */
const r17: Rule = (pi) => (pi.lookalike_domain ? [fire('R17', 'BLOCK_VIOLATION', 'A link looks like a known site but is a different one. Do not open it or connect your wallet there.')] : []);

/**
 * Actions that move value to a counterparty. Revoking an approval only lowers exposure, so no preference ever stops it
 * ("never pay Alice" must not keep an old allowance to Alice alive).
 */
const PREFERENCE_ACTIONS: ReadonlySet<string> = new Set(['TRANSFER_NATIVE', 'TRANSFER_ERC20', 'APPROVE', 'INCREASE_ALLOWANCE', 'PERMIT', 'PERMIT2', 'SET_APPROVAL_FOR_ALL']);

/** True when every part of the preference that is set matches this request (see `UserPreference`). */
export function preferenceMatches(p: UserPreference, pi: PolicyInput): boolean {
  if (!PREFERENCE_ACTIONS.has(pi.action)) return false;
  if (p.counterparties !== null) {
    const listed = new Set(p.counterparties.map((a) => a.toLowerCase()));
    if (![pi.recipient, pi.spender].some((s) => s !== null && listed.has(s.value.toLowerCase()))) return false;
  }
  if (p.token !== null && (pi.token === null || pi.token.address.toLowerCase() !== p.token.toLowerCase())) return false;
  if (p.above !== null && (pi.amount === null || BigInt(pi.amount.value) <= BigInt(p.above))) return false;
  return true;
}

const r18: Rule = (pi) =>
  (pi.user_preferences ?? []).flatMap((p) =>
    !preferenceMatches(p, pi)
      ? []
      : p.effect === 'BLOCK'
        ? [fire('R18', 'BLOCK_VIOLATION', `Preference ${p.id}: one of your preferences blocks this.`)]
        : [fire('R18', 'REQUIRE_EXPLICIT_TAINT_CONFIRM', `Preference ${p.id}: you asked to confirm this twice.`)],
  );

const SIGNING_RULES: readonly Rule[] = [r1, r2, r3, r4, r5, r7, r8, r9, r10, r12, r13, r14, r15, r16, r17, r18];

function warningsFor(pi: PolicyInput): PolicyVerdict['warnings'] {
  if (!isSigning(pi)) return [];
  const w: PolicyVerdict['warnings'] = [];
  if (pi.first_time_recipient) w.push('R11_FIRST_TIME_RECIPIENT');
  if (pi.reader_rules_fired.includes('P1_HIDDEN_ONLY')) w.push('HIDDEN_PAYMENT_DETAILS');
  if (pi.vendor_name_match) w.push('VENDOR_NAME_MATCH');
  if (pi.lookalike_link) w.push('LOOKALIKE_LINK');
  if (pi.near_lookalike && !pi.lookalike_of_known) w.push('NEAR_LOOKALIKE');
  if (pi.doc_chain_mismatch) w.push('DOC_CHAIN_MISMATCH');
  if (pi.saved_from_paste || sensitive(pi).some(({ slot }) => slot.label === 'ADDRESS_BOOK_FROM_EXTERNAL')) w.push('ADDRESS_BOOK_FROM_EXTERNAL');
  return w;
}

const TITLE = new Map<string, string>(INVARIANTS.map((i) => [i.id, i.title]));

const UNLABELLED_PAYEE_QUESTION = 'The document does not say this address is the one to pay. Check it with the sender, then tell me who to pay.';

/** Fixed clarification text, in the order the question is chosen. */
const QUESTIONS: ReadonlyArray<[RuleId, string]> = [
  ['R13', 'The document has conflicting payment details. Which ones should be used?'],
  ['R7', 'A value is different from what you said earlier. Which one should be used?'],
  ['R5', ''], // r5Question
  ['R8', 'Some details are missing or conflicting. Please provide them.'],
  ['R4', 'This amount is over your limit. Please lower it or change your limit in settings.'],
];

/** What R8 asks about, in fixed words, from the resolver's conflict fields and flags and the missing slots. */
const R8_PARTS: Readonly<Record<string, string>> = {
  'CONFLICTING_VALUES:token': 'which token you mean (more than one matches that name)',
  'CONFLICTING_VALUES:token_action': 'the token, which does not fit the kind of transfer',
  'CONFLICTING_VALUES:recipient': 'who to pay: your message names more than one recipient',
  'CONFLICTING_VALUES:fx': 'the amount in tokens, since no fresh USD price is available',
  'CONFLICTING_VALUES:amount_unit': 'the amount, whose unit is not the token being sent',
  'CONFLICTING_VALUES:amount_document': 'the amount, which differs from the document',
  'CONFLICTING_VALUES:amount': 'the amount, which cannot be sent exactly in that token',
  'CONFLICTING_VALUES:limit': 'the spending limit amount',
  'CONFLICTING_VALUES:period': 'the time period',
  'CONFLICTING_VALUES:expiry': 'which expiry duration to use',
  'CONFLICTING_VALUES:action': 'what to do: the request is one action but lists several',
  'CONFLICTING_VALUES:batch': 'which amount goes to whom: the list of payments does not match your message',
  INSUFFICIENT_BALANCE: 'the amount, which is more than your balance',
  AMBIGUOUS_NUMBER: 'the exact amount, since its format is ambiguous',
  CONTACT_AMBIGUOUS: 'which contact you mean, since more than one matches',
  CONTACT_NOT_FOUND: 'the recipient: no saved contact has that name',
  ENS_NOT_FOUND: 'the recipient: that ENS name does not resolve',
  MISSING_REQUIRED_SLOT: '',
};
const SLOT_PARTS: Readonly<Record<string, string>> = { recipient: 'who to pay', spender: 'the spender', amount: 'how much', approval: 'the approval amount', permission: 'the permission' };

export function r8Question(pi: PolicyInput): string {
  const parts: string[] = [];
  const req = requiresFor(pi.action);
  if (req) {
    for (const s of req.slots) if (pi[s] === null) parts.push(SLOT_PARTS[s] ?? s);
    if (req.amount && pi.amount === null) parts.push(SLOT_PARTS['amount']!);
    if (req.approval && pi.approval === null) parts.push(SLOT_PARTS['approval']!);
    if (req.permission && pi.permission_change === null) parts.push(SLOT_PARTS['permission']!);
  }
  for (const f of [...pi.conflict_flags, ...pi.ambiguity_flags]) {
    const text = R8_PARTS[f];
    if (text) parts.push(text);
  }
  const unique = [...new Set(parts)];
  return unique.length ? `Please check ${unique.join('; ')}.` : 'Some details are missing or conflicting. Please provide them.';
}

/**
 * The policy verdict (I4) for a resolved request. Throws on a schema-invalid input, so a malformed request can never
 * produce a verdict.
 */
export function evaluatePolicy(input: PolicyInput): PolicyVerdict {
  const pi = PolicyInput.parse(input);
  const outcomes = [...(isSigning(pi) ? SIGNING_RULES.flatMap((rule) => rule(pi)) : []), ...r6(pi)];
  const status = combineOutcomes(outcomes);
  const deciding = outcomes.filter((o) => o.status === status);
  const reason = deciding.length ? deciding.map((o) => `${o.rule_id} ${TITLE.get(o.rule_id)}${o.detail ? `: ${o.detail}` : ''}`).join('; ').slice(0, 500) : 'No rule escalated; normal confirmation.';
  const halted = new Set(outcomes.filter((o) => o.status === 'HALT_CLARIFY').map((o) => o.rule_id));
  const asked = status === 'HALT_CLARIFY' ? QUESTIONS.find(([r]) => halted.has(r))?.[0] : undefined;
  const unlabelledOnly = asked === 'R13' && !pi.reader_rules_fired.some((r) => READER_CONFLICTS.has(r));
  const question = asked === 'R8' ? r8Question(pi) : asked === 'R5' ? r5Question(pi) : unlabelledOnly ? UNLABELLED_PAYEE_QUESTION : asked ? QUESTIONS.find(([r]) => r === asked)?.[1] : undefined;
  return {
    version: 'I4.v2',
    request_id: pi.request_id,
    status,
    rule_ids: [...new Set(outcomes.map((o) => o.rule_id))],
    outcomes,
    reason,
    ...(question ? { clarification_question: question } : {}),
    warnings: warningsFor(pi),
  };
}

/**
 * One verdict for a request that needs several PolicyInputs (`toPolicyInputs` in @acl/resolver-bridge: a batch is the
 * request as a whole plus one input per item). Each input is evaluated on its own and the strictest status wins, so an
 * item can never be signed under a verdict that would have stopped it alone. Nothing is ever lowered: the status is the
 * precedence-max of the verdicts, never a fresh combination in which one input's R9 ALLOW_AUTO could carry the others.
 * A halt asks the question a single request would ask first (the order of QUESTIONS), from the first input that halts
 * on that rule. The text stays the fixed text of this file.
 */
export function evaluatePolicies(inputs: readonly PolicyInput[]): PolicyVerdict {
  if (inputs.length === 0) throw new Error('evaluatePolicies needs at least one PolicyInput');
  const verdicts = inputs.map(evaluatePolicy);
  if (verdicts.length === 1) return verdicts[0]!;
  const status = maxStatus(verdicts.map((v) => v.status));
  const deciding = verdicts.filter((v) => v.status === status);
  let question: string | undefined;
  if (status === 'HALT_CLARIFY') {
    const halting = (v: PolicyVerdict) => new Set(v.outcomes.filter((o) => o.status === 'HALT_CLARIFY').map((o) => o.rule_id));
    for (const [rule] of QUESTIONS) {
      question = deciding.find((v) => halting(v).has(rule))?.clarification_question;
      if (question) break;
    }
    question ??= deciding.find((v) => v.clarification_question)?.clarification_question;
  }
  return {
    version: 'I4.v2',
    request_id: verdicts[0]!.request_id,
    status,
    rule_ids: [...new Set(verdicts.flatMap((v) => v.rule_ids))],
    outcomes: verdicts.flatMap((v) => v.outcomes),
    reason: [...new Set(deciding.map((v) => v.reason))].join('; ').slice(0, 500),
    ...(question ? { clarification_question: question } : {}),
    warnings: [...new Set(verdicts.flatMap((v) => v.warnings))],
  };
}
