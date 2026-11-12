/**
 * PolicyInput: the resolved request the policy engine [6] decides on (D-011). Producer: [5] resolver (H2). Consumer:
 * [6] policy (H2). Spec owner: H1. Not one of the five interfaces because both ends are H2's, but the C4 kit and the rule
 * spec need one shared definition. Every field is named after the rule text that reads it (see invariants.ts `reads`).
 */
import { z } from 'zod';
import { IntentAction, IntentMode } from './i2.ts';
import { Label } from './common.ts';
import { Address, SelectedBy, Uint256Str } from './primitives.ts';
import { RuleFired } from './i3.ts';

const MODES = IntentMode.options;
const ACTIONS = IntentAction.options;
export const RULES_FIRED = RuleFired.options;

/** A resolved value with the label that travelled with it (§5.3). */
export const Labelled = <T extends z.ZodType>(value: T) => z.strictObject({
  value,
  label: Label,
  selected_by: SelectedBy,
  /** True if any occurrence that produced this value came from a hidden document block (R14, unreachable by design). */
  from_hidden_block: z.boolean(),
  /** True if the user pasted this value rather than typing it or picking it from the address book (R9, v2.1 M3). */
  pasted: z.boolean(),
});

export const APPROVAL_KINDS = ['APPROVE', 'INCREASE_ALLOWANCE', 'PERMIT', 'PERMIT2', 'SET_APPROVAL_FOR_ALL'] as const;

export const PolicyInput = z.strictObject({
  version: z.literal('PI.v1'),
  request_id: z.string().min(1),
  mode: z.enum(MODES),
  action: z.enum([...ACTIONS, 'DELEGATE_7702', 'PERMIT', 'PERMIT2', 'SET_APPROVAL_FOR_ALL', 'INCREASE_ALLOWANCE', 'ARBITRARY_CALL'] as const),
  /** Signing path the request would take: per action through the wallet, or the session key (T4 redemptions). */
  path: z.enum(['PER_ACTION', 'SESSION']),
  /** R9 inputs: explicit act-mode toggle in the UI, imperative request, or an action the user pre-scheduled. */
  act_mode: z.boolean(),
  imperative: z.boolean(),
  prescheduled: z.boolean(),
  /** R2: configured network vs every chain id the request mentions (user, document, typed data). */
  configured_chain_id: z.number().int().positive(),
  requested_chain_ids: z.array(z.number().int().positive()),
  /** Sensitive slots (R3, R5, R14, R15). */
  recipient: Labelled(Address).nullable(),
  spender: Labelled(Address).nullable(),
  delegate: Labelled(Address).nullable(),
  target: Labelled(Address).nullable(),
  /** Amount in base units with its label (R4). */
  amount: Labelled(Uint256Str).nullable(),
  token: z.strictObject({ address: z.union([Address, z.literal('ETH')]), in_registry: z.boolean(), has_descriptor: z.boolean() }).nullable(),
  /**
   * R4 / R5 limits, in base units of `limits.token`. Limits are set per token in the user's settings; `token` names the
   * one these were taken from, so the engine never compares an amount against a limit in another unit.
   */
  limits: z.strictObject({ token: z.union([Address, z.literal('ETH')]), per_tx: Uint256Str, daily_remaining: Uint256Str, hard_cap: Uint256Str, approve_max: Uint256Str }),
  /** R5: approval details (null when the action is not an approval). */
  approval: z.strictObject({ kind: z.enum(APPROVAL_KINDS), unlimited: z.boolean(), amount_le_intent: z.boolean(), spender_allowlisted: z.boolean(), spender_seen_before: z.boolean() }).nullable(),
  /** R6: permission grant/change and where the request came from. */
  permission_change: z.strictObject({ origin: z.enum(['USER_CHANNEL', 'EXTRACTED_CONTENT']), widens: z.boolean() }).nullable(),
  /** R9: session-path facts. */
  within_delegation_scope: z.boolean().nullable(),
  verifier_passed: z.boolean().nullable(),
  /** R7 / R8: resolver findings. */
  drift: z.enum(['NONE', 'ONCE', 'REPEATED']),
  ambiguity_flags: z.array(z.string().min(1)),
  conflict_flags: z.array(z.string().min(1)),
  /** R13 / R16: reader post-rule results when a document is involved. */
  reader_rules_fired: z.array(z.enum(RULES_FIRED)),
  /** R15: look-alike of a known address (address book or history), for recipient or spender. */
  lookalike_of_known: z.boolean(),
  /** R17: the user's words or a document name a site that imitates a known dApp or wallet site (@acl/lookalike). */
  lookalike_domain: z.boolean(),
  /** R11: first-time recipient (warning only). */
  first_time_recipient: z.boolean(),
  /** R12: contract interaction without bundled descriptor / outside the allowlist. */
  contract_unknown: z.boolean(),
  /** R10: disclosure policy. */
  calldata_has_note_or_pii: z.boolean(),
  disclosure_beyond_policy: z.boolean(),
});
export type PolicyInput = z.infer<typeof PolicyInput>;
