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

export const PREFERENCE_EFFECTS = ['BLOCK', 'CONFIRM_TWICE'] as const;

/**
 * R18: one of the user's own preferences, in the form the engine enforces. The sentence the user wrote was compiled into
 * this once, when it was saved, and the user accepted the result in plain words; nothing here is read by a model at
 * transaction time. A preference can only add a step or a block: there is no effect that allows anything.
 *
 * It matches a value-moving action (transfer or approval) when every part that is set matches:
 *   counterparties  the recipient or spender is one of these addresses (null: anyone)
 *   token           the asset moved ('ETH' or the token contract; null: any asset)
 *   above           the amount, in that token's base units, is strictly above this (null: any amount, including none)
 */
export const UserPreference = z
  .strictObject({
    /** Assigned by the settings store, never by a model; the UI uses it to show which sentence fired. */
    id: z.string().regex(/^[a-z0-9-]{1,24}$/),
    effect: z.enum(PREFERENCE_EFFECTS),
    counterparties: z.array(Address).min(1).max(16).nullable(),
    token: z.union([Address, z.literal('ETH')]).nullable(),
    above: Uint256Str.nullable(),
  })
  .superRefine((p, ctx) => {
    // An amount means nothing without its unit: "above 100" of what?
    if (p.above !== null && p.token === null) ctx.addIssue({ code: 'custom', path: ['above'], message: 'an amount threshold needs a token' });
  });
export type UserPreference = z.infer<typeof UserPreference>;

/** How an R18 outcome names the preference that fired: `Preference <id>: …`. The id is the settings store's, never request text. */
export const PREFERENCE_DETAIL = /^Preference ([a-z0-9-]{1,24}):/;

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
  /**
   * R9: the message had pasted text that stayed in the user's words (I1 `pasted_inline`), so the planner may have read
   * the action, a saved contact or the amount from it. Never signed automatically. Absent: nothing pasted inline.
   */
  pasted_text: z.boolean().optional(),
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
  /** R15: a token transfer pays a contract the app knows (an allowlisted spender or a registry token). Absent = no. */
  recipient_is_contract: z.boolean().optional(),
  /** R5: the user's typed clarification reply gave the spender back (its address or its allowlisted name). Absent = no. */
  spender_confirmed: z.boolean().optional(),
  /** R17: the user's words or a document name a site that imitates a known dApp or wallet site (@acl/lookalike). */
  lookalike_domain: z.boolean(),
  /** R11: first-time recipient (warning only). */
  first_time_recipient: z.boolean(),
  /** The recipient or spender is a contact saved from pasted text, whatever named it (warning only). Absent = no. */
  saved_from_paste: z.boolean().optional(),
  /** A document mentions a saved contact, but the recipient or spender is not its address (warning only). Absent = no. */
  vendor_name_match: z.boolean().optional(),
  /** A document links to a look-alike site the request does not act on (warning, never auto-signed). Absent = no. */
  lookalike_link: z.boolean().optional(),
  /** R15 near tier: the counterparty shares 4-5 characters at its ends with a known address (explicit confirm, never auto). Absent = no. */
  near_lookalike: z.boolean().optional(),
  /** R9: the recipient is exactly the recipient the active session grant names, which the user confirmed on the grant's
   *  screen (compared by address in the orchestrator). Lets R9 auto-sign an ADDRESS_BOOK_FROM_EXTERNAL recipient, and
   *  only that one. A grant without a recipient never sets it. Absent = no. */
  recipient_is_grant_recipient: z.boolean().optional(),
  /** A document names another network; the user chose to pay on the configured one (warning only). Absent = no. */
  doc_chain_mismatch: z.boolean().optional(),
  /** R12: contract interaction without bundled descriptor / outside the allowlist. */
  contract_unknown: z.boolean(),
  /** R10: disclosure policy. */
  calldata_has_note_or_pii: z.boolean(),
  disclosure_beyond_policy: z.boolean(),
  /** R18: the user's own preferences, from settings only (never from the request). Absent = none. */
  user_preferences: z.array(UserPreference).max(64).optional(),
});
export type PolicyInput = z.infer<typeof PolicyInput>;
