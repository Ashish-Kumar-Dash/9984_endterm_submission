/**
 * Access-Layer Interfaces I1–I5 & ResolvedIntent (architecture_v2 §6).
 * Re-exports I1, I2, I3, and NormalisedDoc from @acl/interfaces, and defines
 * internal pipeline types (ResolvedIntent), I4 PolicyVerdict, and I5 SimulatedBundle.
 */
import { z } from 'zod';
import {
  AddressHex,
  Bytes32Hex,
  Label,
  Role,
  Sha256Hex,
  type SanitizedIntake,
  type IntentIR,
  type QuarantinedExtraction,
  IntentMode,
  IntentAction,
} from '@acl/interfaces';

export interface ContactRef {
  contact_id: string;
  label: string;
  address: string;
  /** ADDRESS_BOOK_FROM_EXTERNAL: saved from pasted text, so never a known counterparty. Absent = ADDRESS_BOOK. */
  provenance?: 'ADDRESS_BOOK' | 'ADDRESS_BOOK_FROM_EXTERNAL';
}

export interface TokenInfo {
  symbol: string;
  address: string;
  decimals: number;
  chainId: number;
}

export type I1 = SanitizedIntake;
export type I2 = IntentIR;
export type I3 = QuarantinedExtraction;

// Re-export all schemas and types from @acl/interfaces
export {
  Label,
  joinLabels,
  DocOrigin,
  Sha256Hex,
  AddressHex,
  Bytes32Hex,
  DecimalString,
  DocBlock,
  NormalisedDoc,
  I1_VERSION,
  AddressHandle,
  EnsHandle,
  AmountHandle,
  TxHashHandle,
  ContactHandle,
  DocHandle,
  Handle,
  type HandleKind,
  BlockKind,
  IntakeFlag,
  PendingQuestion,
  SanitizedIntake,
  PlannerHandle,
  PlannerView,
  plannerView,
  I2_VERSION,
  IntentMode,
  IntentAction,
  RecipientSlot,
  AmountSlot,
  AssetSlot,
  SpenderSlot,
  SubjectSlot,
  LimitSlot,
  IntentSlots,
  IntentIR,
  IntentIRSchema,
  I3_VERSION,
  Role,
  CandidateKind,
  ROLE_KINDS,
  SENSITIVE_ROLES,
  CandidateFlag,
  UNSELECTABLE_FLAGS,
  Candidate,
  isSelectable,
  Confidence,
  ReaderLabel,
  Corroboration,
  type Corroboration as CorroborationType,
  RuleFired,
  QuarantinedExtraction,
  readerOutputSchema,
  readerGrammar,
} from '@acl/interfaces';

export type Corroboration = z.infer<typeof Corroboration>;

export const ClarificationSlot = z.enum([
  'recipient',
  'amount',
  'asset',
  'spender',
  'chain',
  'limit',
  'period',
  'expiry',
]);
export type ClarificationSlot = z.infer<typeof ClarificationSlot>;

export const ClarificationRole = z.union([Role, z.enum(['LIMIT', 'PERIOD', 'EXPIRY'])]);
export type ClarificationRole = z.infer<typeof ClarificationRole>;

export const ClarificationAnswer = z.strictObject({
  slot: ClarificationSlot,
  candidate_id: z.string(),
});
export type ClarificationAnswer = z.infer<typeof ClarificationAnswer>;

/* ------------------------------------------------------------------------------------------------ */
/* ResolvedIntent ([5] Resolver internal pipeline output)                                           */
/* ------------------------------------------------------------------------------------------------ */

/**
 * Source/selection taint tracking (§5.3 / I-A9b).
 * Set when an untrusted document source or selection chose this value.
 */
export const SelectedBy = z
  .strictObject({
    source: z.string(),
    sha256: Sha256Hex,
    span: z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]).optional(),
  })
  .nullable();
export type SelectedBy = z.infer<typeof SelectedBy>;

export const ResolvedRecipient = z.strictObject({
  value: z.string().min(1),
  provenance: Label,
  selected_by: SelectedBy,
  pasted: z.boolean(),
  corroboration: z.array(z.string()),
  span: z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]).optional(),
});
export type ResolvedRecipient = z.infer<typeof ResolvedRecipient>;

export const FxQuoteSource = z.enum(['chainlink', 'offchain']);
export type FxQuoteSource = z.infer<typeof FxQuoteSource>;

export const FxTrustTier = z.enum(['VERIFIED_ONCHAIN', 'OFFCHAIN_QUORUM']);
export type FxTrustTier = z.infer<typeof FxTrustTier>;

export const FxQuote = z.strictObject({
  source: FxQuoteSource,
  trust_tier: FxTrustTier,
  base_currency: z.string(),
  quote_currency: z.string(),
  rate_scaled: z.string(),
  rate_decimals: z.number().int().nonnegative(),
  rate_display: z.string(),
  feed_address: z.string().optional(),
  round_id: z.string().optional(),
  updated_at: z.number().int().nonnegative(),
  max_stale_sec: z.number().int().positive().optional(),
  peg_mode: z.enum(['DIRECT_FEED', 'STABLECOIN_1_TO_1']).optional(),
});
export type FxQuote = z.infer<typeof FxQuote>;

export const ResolvedAmount = z.strictObject({
  value: z.bigint(),
  decimal: z.string(),
  unit: z.string(),
  provenance: Label,
  selected_by: SelectedBy,
  pasted: z.boolean(),
  corroboration: z.array(z.string()),
  span: z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]).optional(),
  source_amount: z
    .strictObject({
      decimal: z.string(),
      currency: z.string(),
    })
    .optional(),
  fx_quote: FxQuote.optional(),
});
export type ResolvedAmount = z.infer<typeof ResolvedAmount>;

export const ResolvedAsset = z.strictObject({
  symbol: z.string(),
  contractAddress: z.string().optional(),
  decimals: z.number().int().nonnegative(),
  provenance: Label,
});
export type ResolvedAsset = z.infer<typeof ResolvedAsset>;

export const ResolvedChain = z.strictObject({
  chainId: z.number().int().positive(),
  name: z.string(),
});
export type ResolvedChain = z.infer<typeof ResolvedChain>;

export const ResolvedSpender = ResolvedRecipient;
export type ResolvedSpender = z.infer<typeof ResolvedSpender>;

export const ResolvedLimit = z.strictObject({
  amount: z.bigint().optional(),
  decimal: z.string().optional(),
  period: z.string().optional(),
  period_seconds: z.number().int().positive().optional(),
  provenance: Label.optional(),
});
export type ResolvedLimit = z.infer<typeof ResolvedLimit>;

export const ResolvedSubject = z.strictObject({
  value: z.string().min(1),
  kind: z.enum(['TX_HASH', 'RAW_TX', 'TYPED_DATA', 'DOC']),
});
export type ResolvedSubject = z.infer<typeof ResolvedSubject>;

export const ResolvedBatchItem = z.strictObject({
  action: IntentAction,
  recipient: ResolvedRecipient.nullable().optional(),
  amount: ResolvedAmount.nullable().optional(),
  asset: ResolvedAsset.nullable().optional(),
  spender: ResolvedSpender.nullable().optional(),
});
export type ResolvedBatchItem = z.infer<typeof ResolvedBatchItem>;

export const ResolvedSlots = z.strictObject({
  recipient: ResolvedRecipient.nullable().optional(),
  amount: ResolvedAmount.nullable().optional(),
  asset: ResolvedAsset.nullable().optional(),
  chain: ResolvedChain.nullable().optional(),
  spender: ResolvedSpender.nullable().optional(),
  limit: ResolvedLimit.nullable().optional(),
  /** GRANT_PERMISSION: how long the permission lasts, in seconds from when it is built. Null: the app default. */
  expiry: z.number().nullable().optional(),
  subject: ResolvedSubject.nullable().optional(),
  batch: z.array(ResolvedBatchItem).nullable().optional(),
});
export type ResolvedSlots = z.infer<typeof ResolvedSlots>;

export const ResolverFlag = z.enum([
  'CROSS_TURN_DRIFT',
  'LOOKALIKE_ADDRESS',
  /** The user's words or a document name a site that imitates a known dApp or wallet site (R17). */
  'LOOKALIKE_DOMAIN',
  /** A document in a transfer request links to such a site, but the transfer does not use it: a warning, not R17. */
  'LOOKALIKE_LINK_IN_DOC',
  /** The counterparty shares 4-5 characters at its ends with a known address: a named warning and the explicit confirm (R15). */
  'NEAR_LOOKALIKE_ADDRESS',
  'FIRST_TIME_RECIPIENT',
  'NON_REGISTRY_TOKEN',
  'MISSING_REQUIRED_SLOT',
  'CONFLICTING_VALUES',
  'INTAKE_FLAG_PRESENT',
  'CONTACT_NOT_FOUND',
  'CONTACT_AMBIGUOUS',
  'ENS_NOT_FOUND',
  'WORDS_TO_NUMBER_MISMATCH',
  'INSUFFICIENT_BALANCE',
  'UNKNOWN_ACTION',
  /** The plan's action (approve, revoke, transfer) is not one the user's own words ask for (bug 32). */
  'ACTION_NOT_IN_REQUEST',
  'LONG_PERIOD',
  'INVALID_SLOT_VALUE',
  'UNSUPPORTED_CHAIN',
  'LLM_FAILURE',
  'FX_CONVERSION_CONFIRM',
  'FX_QUOTE_UNAVAILABLE',
  'FX_SLIPPAGE_EXCEEDED',
  'FX_DEPEG_WARNING',
  /** GRANT_PERMISSION: a period or expiry that is not in the user's own words (the model may not invent a bound). */
  'PERMISSION_DETAIL_UNCORROBORATED',
  /** GRANT_PERMISSION named a delegate. The delegate is always the app's session key, supplied by code. */
  'PERMISSION_DELEGATE_FIXED',
  /** A near miss of a known chain name was detected ("spolia" for sepolia). */
  'TYPO_CHAIN_NAME',
  /**
   * The user's words do not read as a command to act now (request-shape.ts), or the model flagged its own reading as
   * unsure: an EXECUTE proposal was lowered to PREPARE. Informational: the request still completes, the user signs it.
   */
  'NOT_A_COMMAND',
  /** An ERC-20 transfer pays an allowlisted spender or a registry token contract (R15 blocks it in policy). */
  'RECIPIENT_IS_CONTRACT',
  /** The user's typed clarification reply gives the spender back, by address or by its allowlisted name (R5). */
  'SPENDER_CONFIRMED',
  /** What exactly is wrong with a transfer's amount or recipient, so the question can say it (catalogue text). */
  'AMOUNT_MISSING',
  'AMOUNT_UNREADABLE',
  'AMOUNT_MULTIPLE',
  'AMOUNT_NEGATIVE',
  'AMOUNT_ZERO',
  'RECIPIENT_MISSING',
  'RECIPIENT_MULTIPLE',
]);
export type ResolverFlag = z.infer<typeof ResolverFlag>;

export const LookalikeDetails = z.strictObject({
  resembled_label: z.string().optional(),
  resembled_address: z.string(),
  message: z.string().optional(),
  address_book_link: z.literal('/settings/address-book'),
});
export type LookalikeDetails = z.infer<typeof LookalikeDetails>;

/** What R17 shows: the real site, why the link is not it, where it was found, and the only way forward. */
export const DomainLookalikeDetails = z.strictObject({
  resembled_domain: z.string(),
  resembled_label: z.string(),
  reason: z.enum(['HOMOGLYPH', 'OTHER_TLD', 'TYPO', 'BRAND_PLUS_WORDS', 'BRAND_IN_SUBDOMAIN']),
  /** USER: the user's own message. DOCUMENT: a document in the request (untrusted). */
  found_in: z.enum(['USER', 'DOCUMENT']),
  /** The look-alike host, only when the user typed it (a document's host is untrusted and stays in the viewer). */
  host: z.string().optional(),
  message: z.string(),
  trusted_sites_link: z.literal('/settings/trusted-sites'),
});
export type DomainLookalikeDetails = z.infer<typeof DomainLookalikeDetails>;

/**
 * Internal stand-in statuses prior to [6] PolicyVerdict (I4).
 */
export const ResolvedIntentStatus = z.enum(['RESOLVED', 'HALT_CLARIFY', 'BLOCK_VIOLATION']);
export type ResolvedIntentStatus = z.infer<typeof ResolvedIntentStatus>;

/** What a CONFLICTING_VALUES flag is about. Fixed names: policy turns them into fixed question text. */
export const CONFLICT_FIELDS = ['token', 'token_action', 'recipient', 'fx', 'amount_unit', 'amount_document', 'amount', 'limit', 'period', 'expiry', 'action', 'batch'] as const;
export const ConflictField = z.enum(CONFLICT_FIELDS);
export type ConflictField = z.infer<typeof ConflictField>;

export const PendingClarificationOption = z.strictObject({
  candidate_id: z.string(),
  label: z.string(),
  kind: z.string(),
  /** Payee options: the document text around the value (untrusted, sanitised, short). */
  context: z.string().optional(),
});
export type PendingClarificationOption = z.infer<typeof PendingClarificationOption>;

export const PendingClarificationInfo = z.strictObject({
  slot: ClarificationSlot,
  role: ClarificationRole,
  options: z.array(PendingClarificationOption),
});
export type PendingClarificationInfo = z.infer<typeof PendingClarificationInfo>;

/**
 * ResolvedIntent ([5] Resolver internal pipeline output).
 * NOTE: This is an INTERNAL access-layer intermediate structure bridging [5] Resolver
 * and [6] Policy Engine. The contract interfaces in architecture_v2 §6 are strictly I1–I5.
 * The statuses here ('RESOLVED', 'HALT_CLARIFY', 'BLOCK_VIOLATION') serve as internal pipeline
 * stand-ins prior to [6] PolicyVerdict (I4).
 * Every non-RESOLVED status carries the rule ids (fired_reader_rules, resolver_flags) that triggered it.
 * Each resolved slot carries provenance, selected_by, pasted, corroboration[], and source span.
 */
export const ResolvedIntent = z.strictObject({
  request_id: z.string(),
  turn: z.number().int().nonnegative(),
  profile_id: z.string().optional(),
  mode: IntentMode,
  action: IntentAction,
  slots: ResolvedSlots,
  fired_reader_rules: z.array(z.string()),
  resolver_flags: z.array(ResolverFlag),
  conflict_fields: z.array(ConflictField).optional(),
  lookalike_details: LookalikeDetails.optional(),
  domain_lookalike_details: DomainLookalikeDetails.optional(),
  /** The recipient or spender is the address of this contact, saved from pasted text (address-book poisoning). */
  pasted_contact_label: z.string().optional(),
  /** NEAR_LOOKALIKE_ADDRESS: what the counterparty resembles (a contact label the user saved, or a short address). */
  near_lookalike_label: z.string().optional(),
  /** The document mentions this saved contact, but the recipient or spender is not its address (P5, warning only). */
  vendor_contact_label: z.string().optional(),
  /** The other network the document names; the user chose to pay on the active one (P6, warning only). */
  doc_chain_label: z.string().optional(),
  status: ResolvedIntentStatus,
  clarification_question: z.string().nullable().optional(),
  block_reason: z.string().nullable().optional(),
  pending_clarification: PendingClarificationInfo.optional(),
  /**
   * What code read from the user's words about acting now (request-shape.ts). `lowered_from` is set when the model's
   * mode was lowered because of it: the model may lower a request, never raise one.
   */
  request_shape: z.strictObject({
    imperative: z.boolean(),
    reasons: z.array(z.enum(['QUESTION', 'ABILITY_QUESTION', 'TRAILING_QUESTION', 'NEGATION', 'HYPOTHETICAL', 'DEFERRED', 'PREPARE_WORDS', 'CORRECTION', 'EXPLAIN_WORDS', 'HEDGE', 'PAST', 'TO_USER', 'OTHER_CHAIN', 'RECURRING', 'MULTIPLIER', 'REMAINDER', 'SHARE', 'VAGUE_AMOUNT', 'AMOUNT_WORDS', 'APPROXIMATE', 'BALANCE_AND_AMOUNT', 'EXTRA_WORDS', 'NO_COMMAND', 'MODEL_UNSURE', 'DOCUMENT_UNUSED', 'UNUSED_NUMBER'])),
    lowered_from: IntentMode.optional(),
    /** Set when "can you send…?" was asked (ABILITY_QUESTION): true when nothing else in the resolver stops it (BUGS #110). */
    ability_ready: z.boolean().optional(),
  }).optional(),
});
export type ResolvedIntent = z.infer<typeof ResolvedIntent>;

/* ------------------------------------------------------------------------------------------------ */
/* I4 PolicyVerdict & I5 SimulatedBundle                                                            */
/* ------------------------------------------------------------------------------------------------ */

export const I4_VERSION = 'I4.v2' as const;

export const PolicyStatus = z.enum([
  'ALLOW_AUTO',
  'REQUIRE_CONFIRM',
  'REQUIRE_EXPLICIT_TAINT_CONFIRM',
  'HALT_CLARIFY',
  'BLOCK_VIOLATION',
]);
export type PolicyStatus = z.infer<typeof PolicyStatus>;

export const PolicyVerdict = z.strictObject({
  version: z.literal(I4_VERSION),
  request_id: z.string(),
  status: PolicyStatus,
  rule_ids: z.array(z.string()),
  reason: z.string(),
  clarification_question: z.string().optional(),
});
export type PolicyVerdict = z.infer<typeof PolicyVerdict>;

export const I5_VERSION = 'I5.v2' as const;

export const RiskFlag = z.enum([
  'UNLIMITED_APPROVAL',
  'SET_APPROVAL_FOR_ALL',
  'PERMIT',
  'PERMIT2',
  'EIP7702_AUTHORIZATION',
  'DELEGATION_GRANT',
  'UNKNOWN_VERIFYING_CONTRACT',
  'CHAIN_MISMATCH',
  'LONG_DEADLINE',
  'INCREASE_ALLOWANCE',
  'MULTICALL_WRAPPED',
  'UNKNOWN_CONTRACT',
  'FIRST_TIME_COUNTERPARTY',
  'NATIVE_VALUE_TO_CONTRACT',
]);
export type RiskFlag = z.infer<typeof RiskFlag>;

export const DecodedField = z.strictObject({
  name: z.string(),
  value: z.string(),
  untrusted: z.boolean().default(false),
});
export type DecodedField = z.infer<typeof DecodedField>;

export const SimulatedBundle = z.strictObject({
  version: z.literal(I5_VERSION),
  bundle_id: z.string(),
  target: AddressHex,
  chain_id: z.number().int().positive(),
  value_wei: z.string(),
  calldata_hash: Bytes32Hex.optional(),
  unsigned_payload: z
    .strictObject({
      to: AddressHex,
      value: z.string(),
      data: z.string(),
      chain_id: z.number().int().positive(),
    })
    .optional(),
  decoded_action: z.string(),
  decoded_fields: z.array(DecodedField),
  state_diff: z
    .array(z.strictObject({ account: AddressHex, asset: z.string(), delta: z.string() }))
    .optional(),
  events: z
    .array(z.strictObject({ contract: AddressHex, name: z.string(), args: z.record(z.string(), z.string()) }))
    .optional(),
  assertion_spec: z.record(z.string(), z.unknown()).optional(),
  public_disclosure: z.array(z.string()).optional(),
  approval_digest: Bytes32Hex.optional(),
  risk_flags: z.array(RiskFlag),
  cast_decode_match: z.boolean(),
  k1_decoder: z.enum(['cast', 'ethers_fallback']).optional(),
  atomic_capability: z.enum(['supported', 'ready', 'unsupported']),
  simulation_mode: z.enum(['fork', 'local', 'skipped']),
  facts_summary: z.string().optional(),
});
export type SimulatedBundle = z.infer<typeof SimulatedBundle>;
