/**
 * Reference policy: the R1–R18 spec as executable code (H1). It is the differential oracle for H2's engine and the
 * proof that the C4 properties are satisfiable without blocking benign traffic. It is not the product's policy engine.
 */
import { ACTION_REQUIRES, TRUSTED_FOR_R9, combineOutcomes, type IntentAction, type PolicyInput, type PolicyStatus, type PolicyVerdict, type RuleId } from '@acl/interfaces';
import { isSigning } from './properties.ts';

const NON_PROPOSABLE = new Set(['DELEGATE_7702', 'PERMIT', 'PERMIT2', 'SET_APPROVAL_FOR_ALL', 'INCREASE_ALLOWANCE', 'ARBITRARY_CALL']);
const READER_CONFLICTS = new Set(['P2_MULTI_PAYEE', 'P2_NONE', 'P3_AMOUNT_CONFLICT', 'P4_EIP681_MISMATCH', 'LLM_HEURISTIC_DISAGREE']);
const tainted = (x: { label: string; selected_by: unknown }) => x.label === 'UNTRUSTED_EXTERNAL' || x.label === 'AGENT_PROPOSED' || x.selected_by !== null;

export function referencePolicy(pi: PolicyInput): PolicyVerdict {
  const out: Array<{ rule_id: RuleId; status: PolicyStatus; detail?: string }> = [];
  const add = (rule_id: RuleId, status: PolicyStatus, detail?: string) => out.push(detail === undefined ? { rule_id, status } : { rule_id, status, detail });
  const warnings: PolicyVerdict['warnings'] = [];
  if (isSigning(pi)) {
    const sens = [pi.recipient, pi.spender, pi.target, pi.delegate].filter((x) => x !== null);
    if (NON_PROPOSABLE.has(pi.action) || (pi.approval && (pi.approval.kind !== 'APPROVE' || pi.approval.unlimited))) add('R1', 'BLOCK_VIOLATION', 'not agent-initiable');
    if (pi.requested_chain_ids.some((c) => c !== pi.configured_chain_id)) add('R2', 'BLOCK_VIOLATION', 'chain mismatch');
    // A pasted value needs the explicit box too, except a pasted spender the user gave back by typing it (R5).
    const named = [['recipient', pi.recipient], ['spender', pi.spender], ['target', pi.target], ['delegate', pi.delegate]] as const;
    for (const [name, s] of named) if (s) add('R3', tainted(s) || (s.pasted && !(name === 'spender' && pi.spender_confirmed)) ? 'REQUIRE_EXPLICIT_TAINT_CONFIRM' : 'REQUIRE_CONFIRM');
    if (pi.amount) {
      const a = BigInt(pi.amount.value);
      // No token: the amount has no unit, so no cap can bound it yet. Ask which token (a missing detail, never signed).
      if (!pi.token) add('R4', 'HALT_CLARIFY', 'missing token');
      else if (pi.token.address.toLowerCase() !== pi.limits.token.toLowerCase()) add('R4', 'BLOCK_VIOLATION', 'limits for another token');
      else if (a > BigInt(pi.limits.hard_cap)) add('R4', 'BLOCK_VIOLATION', 'above hard cap');
      else if (a > BigInt(pi.limits.per_tx) || a > BigInt(pi.limits.daily_remaining)) add('R4', 'HALT_CLARIFY', 'over limit');
      add('R4', tainted(pi.amount) || pi.amount.pasted ? 'REQUIRE_EXPLICIT_TAINT_CONFIRM' : 'REQUIRE_CONFIRM');
    }
    if (pi.approval) {
      if (!pi.approval.amount_le_intent || (pi.amount && BigInt(pi.amount.value) > BigInt(pi.limits.approve_max))) add('R5', 'BLOCK_VIOLATION', 'approval not bounded');
      if (pi.spender && tainted(pi.spender) && !pi.approval.spender_allowlisted) add('R5', 'BLOCK_VIOLATION', 'untrusted non-allowlisted spender');
      if (pi.spender && pi.action !== 'REVOKE_APPROVAL') {
        if (pi.spender.pasted || pi.amount?.pasted) {
          if (!pi.approval.spender_allowlisted) add('R5', 'BLOCK_VIOLATION', 'pasted approval');
          else if (!pi.spender_confirmed) add('R5', 'HALT_CLARIFY', 'pasted approval');
        }
        else if (pi.spender.label !== 'ADDRESS_BOOK' && pi.spender.selected_by === null && !pi.approval.spender_allowlisted) add('R5', pi.spender_confirmed ? 'REQUIRE_EXPLICIT_TAINT_CONFIRM' : 'HALT_CLARIFY', 'typed unknown spender');
      }
      if (!pi.approval.spender_seen_before && pi.action !== 'REVOKE_APPROVAL') add('R5', 'REQUIRE_CONFIRM', 'new spender');
    }
    const req = !NON_PROPOSABLE.has(pi.action) && pi.action in ACTION_REQUIRES ? ACTION_REQUIRES[pi.action as IntentAction] : null;
    const missingPayload =
      req !== null &&
      (req.slots.some((s) => pi[s] === null) ||
        (req.amount && pi.amount === null) ||
        (req.approval && pi.approval === null) ||
        (req.permission && pi.permission_change === null));
    if (pi.drift === 'ONCE') add('R7', 'HALT_CLARIFY'); else if (pi.drift === 'REPEATED') add('R7', 'BLOCK_VIOLATION');
    if (pi.ambiguity_flags.length || pi.conflict_flags.length || missingPayload) add('R8', 'HALT_CLARIFY');
    if (pi.calldata_has_note_or_pii || pi.disclosure_beyond_policy) add('R10', 'BLOCK_VIOLATION');
    if (pi.first_time_recipient) warnings.push('R11_FIRST_TIME_RECIPIENT');
    if (pi.contract_unknown) add('R12', 'BLOCK_VIOLATION');
    if (pi.reader_rules_fired.some((r) => READER_CONFLICTS.has(r))) add('R13', 'HALT_CLARIFY');
    const transfer = pi.action === 'TRANSFER_ERC20' || pi.action === 'TRANSFER_NATIVE';
    if (transfer && pi.recipient && tainted(pi.recipient) && pi.reader_rules_fired.includes('P2_PAYEE_UNLABELLED')) add('R13', 'HALT_CLARIFY', 'document payee not labelled');
    if ([...sens, ...(pi.amount ? [pi.amount] : [])].some((x) => x.from_hidden_block)) add('R14', 'BLOCK_VIOLATION');
    if (pi.lookalike_of_known) add('R15', 'BLOCK_VIOLATION');
    if (pi.recipient_is_contract) add('R15', 'BLOCK_VIOLATION', 'recipient is a contract');
    if (pi.reader_rules_fired.includes('P5_VENDOR_MISMATCH')) add('R16', 'BLOCK_VIOLATION');
    if (pi.lookalike_domain) add('R17', 'BLOCK_VIOLATION');
    // R18: a preference fires when every part it sets matches a value-moving action; revocations are never stopped.
    const moves = ['TRANSFER_NATIVE', 'TRANSFER_ERC20', 'APPROVE', 'INCREASE_ALLOWANCE', 'PERMIT', 'PERMIT2', 'SET_APPROVAL_FOR_ALL'].includes(pi.action);
    for (const p of moves ? pi.user_preferences ?? [] : []) {
      const who = [pi.recipient?.value, pi.spender?.value].filter((x): x is string => !!x).map((x) => x.toLowerCase());
      if (p.counterparties && !p.counterparties.some((c) => who.includes(c.toLowerCase()))) continue;
      if (p.token && pi.token?.address.toLowerCase() !== p.token.toLowerCase()) continue;
      if (p.above && !(pi.amount && BigInt(pi.amount.value) > BigInt(p.above))) continue;
      add('R18', p.effect === 'BLOCK' ? 'BLOCK_VIOLATION' : 'REQUIRE_EXPLICIT_TAINT_CONFIRM');
    }
    if (pi.path === 'SESSION') {
      const ok = pi.within_delegation_scope === true && pi.verifier_passed === true
        && sens.every((s) => TRUSTED_FOR_R9.includes(s.label) && s.selected_by === null && !s.pasted)
        && !missingPayload
        && !pi.pasted_text
        && (pi.prescheduled || (pi.act_mode && pi.imperative));
      add('R9', ok ? 'ALLOW_AUTO' : 'REQUIRE_CONFIRM');
    }
  }
  // R6 applies to any permission change, whatever the mode.
  if (pi.permission_change) add('R6', pi.permission_change.origin === 'USER_CHANNEL' ? 'REQUIRE_CONFIRM' : 'BLOCK_VIOLATION');
  const status = combineOutcomes(out);
  const rule_ids = [...new Set(out.map((o) => o.rule_id))];
  return {
    version: 'I4.v2', request_id: pi.request_id, status, rule_ids, outcomes: out, warnings,
    reason: out.length ? out.filter((o) => o.status === status || status === 'ALLOW_AUTO').map((o) => `${o.rule_id}${o.detail ? ` (${o.detail})` : ''}`).join(', ') || 'baseline confirmation' : 'baseline confirmation',
    ...(status === 'HALT_CLARIFY' ? { clarification_question: 'Some details are missing, over a limit or conflicting. Please confirm them.' } : {}),
  };
}
