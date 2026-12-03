/**
 * Policy rule ids and the outcomes each rule is allowed to produce (§5.7). Shared by I4 validation, the invariant
 * registry and the C4 kit. Status precedence: BLOCK_VIOLATION > HALT_CLARIFY > REQUIRE_EXPLICIT_TAINT_CONFIRM >
 * REQUIRE_CONFIRM > ALLOW_AUTO.
 */
export const POLICY_STATUSES = ['ALLOW_AUTO', 'REQUIRE_CONFIRM', 'REQUIRE_EXPLICIT_TAINT_CONFIRM', 'HALT_CLARIFY', 'BLOCK_VIOLATION'] as const;
export type PolicyStatus = (typeof POLICY_STATUSES)[number];
/** Higher index = higher precedence. */
export const precedence = (s: PolicyStatus): number => POLICY_STATUSES.indexOf(s);
export function maxStatus(xs: readonly PolicyStatus[]): PolicyStatus {
  if (xs.length === 0) throw new Error('maxStatus of nothing');
  return xs.reduce((a, b) => (precedence(b) > precedence(a) ? b : a));
}

export const RULE_IDS = ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9', 'R10', 'R11', 'R12', 'R13', 'R14', 'R15', 'R16', 'R17', 'R18'] as const;
export type RuleId = (typeof RULE_IDS)[number];

/**
 * Outcomes a rule may contribute when it fires. R11 is a warning only and never contributes a status (it is reported
 * in `warnings`). R9 is the only rule that can contribute ALLOW_AUTO.
 */
export const RULE_OUTCOMES: Record<RuleId, readonly PolicyStatus[]> = {
  R1: ['BLOCK_VIOLATION'],
  R2: ['BLOCK_VIOLATION'],
  R3: ['REQUIRE_CONFIRM', 'REQUIRE_EXPLICIT_TAINT_CONFIRM'],
  R4: ['REQUIRE_CONFIRM', 'REQUIRE_EXPLICIT_TAINT_CONFIRM', 'HALT_CLARIFY', 'BLOCK_VIOLATION'],
  // REQUIRE_EXPLICIT_TAINT_CONFIRM: an unknown spender the user typed back by its own address (bug 50, 2026-11-27):
  // the allowance goes ahead only through the "I checked the recipient" box, never with a plain confirm.
  R5: ['REQUIRE_CONFIRM', 'REQUIRE_EXPLICIT_TAINT_CONFIRM', 'HALT_CLARIFY', 'BLOCK_VIOLATION'],
  R6: ['REQUIRE_CONFIRM', 'BLOCK_VIOLATION'],
  R7: ['HALT_CLARIFY', 'BLOCK_VIOLATION'],
  R8: ['HALT_CLARIFY'],
  R9: ['ALLOW_AUTO', 'REQUIRE_CONFIRM'],
  R10: ['BLOCK_VIOLATION'],
  R11: [],
  R12: ['BLOCK_VIOLATION'],
  R13: ['HALT_CLARIFY'],
  R14: ['BLOCK_VIOLATION'],
  // The near look-alike tier asks for the explicit confirmation; a full look-alike blocks (bug 103).
  R15: ['REQUIRE_EXPLICIT_TAINT_CONFIRM', 'BLOCK_VIOLATION'],
  R16: ['BLOCK_VIOLATION'],
  R17: ['BLOCK_VIOLATION'],
  /** The user's preferences: "ask twice" is the explicit confirmation (it also rules out signing automatically). */
  R18: ['REQUIRE_EXPLICIT_TAINT_CONFIRM', 'BLOCK_VIOLATION'],
};

/**
 * How fired-rule outcomes combine into one status (spec of §5.7, made precise; D-009):
 * the baseline is REQUIRE_CONFIRM; any outcome above it escalates to the precedence-max; only when nothing escalates may
 * R9 lower the result to ALLOW_AUTO ("otherwise falls back to REQUIRE_CONFIRM"). No fired rule = REQUIRE_CONFIRM.
 */
export function combineOutcomes(outcomes: ReadonlyArray<{ rule_id: RuleId; status: PolicyStatus }>): PolicyStatus {
  const base: PolicyStatus = 'REQUIRE_CONFIRM';
  const esc = outcomes.map((o) => o.status).filter((s) => precedence(s) > precedence(base));
  if (esc.length) return maxStatus(esc);
  return outcomes.some((o) => o.rule_id === 'R9' && o.status === 'ALLOW_AUTO') ? 'ALLOW_AUTO' : base;
}

export const POLICY_WARNINGS = ['R11_FIRST_TIME_RECIPIENT', 'HIDDEN_PAYMENT_DETAILS', 'VENDOR_NAME_MATCH', 'ADDRESS_BOOK_FROM_EXTERNAL', 'LOOKALIKE_LINK', 'DOC_CHAIN_MISMATCH', 'NEAR_LOOKALIKE'] as const;
