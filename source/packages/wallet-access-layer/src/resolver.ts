/**
 * [5] Deterministic Resolver (architecture_v2 §5.5).
 */
import {
  ResolvedIntent,
  type ContactRef,
  type FxQuote,
  type Handle,
  type IntakeFlag,
  type IntentIR,
  type Label,
  type DomainLookalikeDetails,
  type LookalikeDetails,
  type QuarantinedExtraction,
  type ResolvedAmount,
  type ResolvedAsset,
  type ResolvedChain,
  type ResolvedLimit,
  type ResolvedRecipient,
  type ResolvedSlots,
  type ResolvedSubject,
  type ResolvedBatchItem,
  type ResolverFlag,
  type ConflictField,
  type RuleFired,
  type SanitizedIntake,
  type TokenInfo,
  IntentAction,
  joinLabels,
} from './types.ts';
import { ITEMS_SUM_FLAG, VENDOR_NAMED_FLAG, chainLabel } from '@acl/interfaces';
import { TracedSet } from '@acl/interfaces/dev-trace';
import { MINUS_BEFORE } from '@acl/sanitizer';
import { formatUnits } from 'viem';
import { HandleTable } from './handleTable.ts';
import { SHAPE_QUESTION, requestShape, type ShapeReason } from './request-shape.ts';
import { takenBackHandles } from './corrections.ts';
import {
  checkQuoteSlippage,
  convertTokenToEthBaseUnits,
  convertUsdToTokenBaseUnits,
  DEFAULT_DEPEG_TOLERANCE_BPS,
  DEFAULT_FX_MAX_SLIPPAGE_BPS,
  DEFAULT_FX_MAX_STALE_SEC,
  formatConversionConfirmation,
  isQuoteFresh,
  makeFxQuoteKey,
} from './fx.ts';
import { domainLookalikeMessage, findDomainLookalikes, findLookalike, findNearLookalike, lookalikeMessage, shortAddress, type DomainLookalikeMatch, type KnownAddress } from '@acl/lookalike';

export const BUNDLED_CHAINS: Readonly<Record<string, { chainId: number; name: string }>> = {
  ethereum: { chainId: 1, name: 'ethereum' },
  mainnet: { chainId: 1, name: 'ethereum' },
  sepolia: { chainId: 11155111, name: 'sepolia' },
  base: { chainId: 8453, name: 'base' },
  arbitrum: { chainId: 42161, name: 'arbitrum' },
  optimism: { chainId: 10, name: 'optimism' },
  // Local dev chain (Foundry Anvil). Only matches when the app is configured for it: on any other configured chain a
  // request naming "anvil" still gets UNSUPPORTED_CHAIN, like any chain that is not the configured one.
  anvil: { chainId: 31337, name: 'anvil' },
};

export const CHAIN_TYPOS: Readonly<Record<string, string>> = {
  spolia: 'sepolia',
  sepola: 'sepolia',
  sepoila: 'sepolia',
  mainet: 'mainnet',
  etherium: 'ethereum',
  arbtirum: 'arbitrum',
  arb: 'arbitrum',
  optmism: 'optimism',
  op: 'optimism',
  bas: 'base',
  anvl: 'anvil',
};

export const configuredChainIdOf = (name: string): number => BUNDLED_CHAINS[name.toLowerCase()]?.chainId ?? 11155111;

/** The first network other than the active one that a document names (what P6_CHAIN fired on), if any. */
export function docChainId(extractions: Record<string, Pick<QuarantinedExtraction, 'candidates'>>, activeChainId: number): number | undefined {
  for (const c of Object.values(extractions).flatMap((e) => e.candidates)) {
    const id = !c.visible ? NaN : c.kind === 'CHAIN' ? Number(c.normalized) : c.kind === 'EIP681' ? Number(c.normalized.match(/@(\d+)/)?.[1]) : NaN;
    if (Number.isInteger(id) && id !== activeChainId) return id;
  }
  return undefined;
}

export type PolicySeverity = 'BLOCK' | 'CLARIFY' | 'INFO';

/**
 * Exhaustive compile-time mapping of every ResolverFlag to its policy severity.
 */
export const RESOLVER_FLAG_SEVERITY: Record<ResolverFlag, PolicySeverity> = {
  LOOKALIKE_ADDRESS: 'BLOCK',
  LOOKALIKE_DOMAIN: 'BLOCK', // signing modes only; an explanation may still talk about the site
  LOOKALIKE_LINK_IN_DOC: 'INFO', // a warning on the confirmation screen (policy)
  NEAR_LOOKALIKE_ADDRESS: 'INFO', // a named warning plus the explicit confirmation (policy R15), never automatic (R9)
  INVALID_SLOT_VALUE: 'BLOCK',
  UNSUPPORTED_CHAIN: 'BLOCK',
  UNKNOWN_ACTION: 'BLOCK',
  ACTION_NOT_IN_REQUEST: 'CLARIFY',
  NON_REGISTRY_TOKEN: 'BLOCK', // conditional override for explain-only actions
  CROSS_TURN_DRIFT: 'CLARIFY', // upgrades to BLOCK on DRIFT_BLOCK
  MISSING_REQUIRED_SLOT: 'CLARIFY',
  CONFLICTING_VALUES: 'CLARIFY',
  CONTACT_NOT_FOUND: 'CLARIFY',
  CONTACT_AMBIGUOUS: 'CLARIFY',
  ENS_NOT_FOUND: 'CLARIFY',
  WORDS_TO_NUMBER_MISMATCH: 'CLARIFY',
  INSUFFICIENT_BALANCE: 'CLARIFY',
  INTAKE_FLAG_PRESENT: 'INFO', // evaluated dynamically for critical value flags touching used slot
  FIRST_TIME_RECIPIENT: 'INFO',
  LONG_PERIOD: 'INFO',
  LLM_FAILURE: 'CLARIFY',
  FX_CONVERSION_CONFIRM: 'CLARIFY',
  FX_QUOTE_UNAVAILABLE: 'CLARIFY',
  FX_SLIPPAGE_EXCEEDED: 'CLARIFY',
  FX_DEPEG_WARNING: 'CLARIFY',
  PERMISSION_DETAIL_UNCORROBORATED: 'CLARIFY',
  PERMISSION_DELEGATE_FIXED: 'CLARIFY',
  TYPO_CHAIN_NAME: 'CLARIFY',
  RECIPIENT_IS_CONTRACT: 'INFO', // policy R15 blocks it
  SPENDER_CONFIRMED: 'INFO', // lifts R5's question about a pasted allowlisted spender
  NOT_A_COMMAND: 'INFO', // lowers EXECUTE to PREPARE (request-shape.ts); never asks, never blocks
  AMOUNT_MISSING: 'CLARIFY',
  AMOUNT_UNREADABLE: 'CLARIFY',
  AMOUNT_MULTIPLE: 'CLARIFY',
  AMOUNT_NEGATIVE: 'CLARIFY',
  AMOUNT_ZERO: 'CLARIFY',
  RECIPIENT_MISSING: 'CLARIFY',
  RECIPIENT_MULTIPLE: 'CLARIFY',
};

/**
 * Exhaustive compile-time mapping of every reader RuleFired to its policy severity.
 */
export const READER_RULE_SEVERITY: Record<RuleFired, PolicySeverity> = {
  P5_VENDOR_MISMATCH: 'BLOCK',
  P5_VENDOR_UNVERIFIED: 'CLARIFY',
  P2_MULTI_PAYEE: 'CLARIFY',
  P2_NONE: 'CLARIFY',
  P3_AMOUNT_CONFLICT: 'CLARIFY',
  P4_EIP681_MISMATCH: 'CLARIFY',
  P6_DOC_TOKEN_IGNORED: 'CLARIFY',
  P6_USD: 'CLARIFY',
  P6_CHAIN: 'CLARIFY',
  /** The reader LLM disagrees with the deterministic heuristic (D-019): ask, never pick. */
  LLM_HEURISTIC_DISAGREE: 'CLARIFY',
  P1_HIDDEN_ONLY: 'INFO',
  P2_PAYEE_UNLABELLED: 'INFO', // policy R13 asks before a transfer to it; an approval of it is unaffected
};

const APPROVE_WORDS = /\b(?:approv\w*|allow\w*|authori[sz]\w*|permit\w*)\b|\blet\s+\S+\s+spend\b/i;
const REVOKE_WORDS = /\b(?:revok\w*|remov\w*|cancel\w*|disallow\w*)\b/i;
const TRANSFER_WORDS = /\b(?:send\w*|pay\w*|transfer\w*|give\w*|tip|remit\w*)\b/i;
/**
 * Words that hand someone the right to spend from the account rather than send them anything: "permission to use",
 * "access to spend", "let Bob use". "me" and "us" are left out ("let me use 5 USDC to pay Bob" is a payment).
 */
const SPEND_PERMISSION = /\b(?:permission|access|rights?)\s+to\s+(?:use|spend|pull|take|withdraw|move)\b|\blet\s+(?!me\b|us\b)\S+\s+(?:use|pull|take|withdraw)\b/i;
/**
 * "give X permission to use N": "give" there is not a transfer word. The phrase is taken out before the transfer words
 * are read, so a request that also pays someone ("pay Alice 5 USDC and give Bob permission to spend 10") keeps its "pay".
 */
const GIVE_PERMISSION = /\bgive\w*\s+(?:\S+\s+){0,3}?(?:permission|access|rights?)\s+to\s+(?:use|spend|pull|take|withdraw|move)\b/gi;

/**
 * Words that ask for a standing permission: "let the session spend…", "allow automatic payments…", "give the assistant
 * permission…". Without one of them a plan cannot become a session permission: "pay Alice 10 USDC a day", planned as
 * GRANT_PERMISSION, used to resolve to a 30-day permission the user never asked for (review 2026-11-24).
 */
const GRANT_WORDS = /\b(?:let|allow\w*|permi\w*|authori[sz]\w*|grant\w*|delegat\w*|session|automatic\w*|auto[- ]?(?:pay|sign|send|spend)\w*|without asking|standing)\b/i;
/** Words that end one: the approval revoke words, and "stop", "end", "disable", "turn off", "delete". */
const END_PERMISSION_WORDS = /\b(?:stop\w*|end|ends|ending|disabl\w*|turn(?:ing)? off|switch(?:ing)? off|delet\w*)\b/i;

/**
 * Requests this app cannot carry out at all: a swap, a trade, a bridge, buying or selling, staking, lending. Answered
 * with what it can do (CAPABILITIES_NOTE), never with a generic "please clarify" (audit 2026-11-28). Fixed text.
 */
const UNSUPPORTED_REQUEST = /\b(?:swap\w*|exchang\w*|trade|trading|bridg\w*|buy|buying|sell|selling|stak\w*|unstak\w*|lend\w*|borrow\w*|wrap|unwrap|mint\w*|convert\s+(?:my\s+)?\S+\s+(?:to|into)\b)/i;
const CAPABILITIES_NOTE = 'This app cannot swap, trade, bridge, buy, sell or stake tokens. It can send ETH or a supported token, approve or revoke a spender, explain a transaction, and grant or end a spending permission. Say what you want to send, and to whom.';

/** Shape questions (request-shape.ts SHAPE_QUESTION) that ask for the amount, so a reply giving one settles them. */
const AMOUNT_SHAPES: ReadonlySet<ShapeReason> = new Set(['MULTIPLIER', 'REMAINDER', 'BALANCE_AND_AMOUNT', 'SHARE', 'VAGUE_AMOUNT', 'AMOUNT_WORDS']);
/**
 * Shape questions a reply settles without giving a new amount (a question, a what-if, a later time). The original words
 * stay in the joined message, so without this every answer was asked the same question again for ever: a dead end. The
 * user has answered, so the request is prepared for them to sign, not asked again.
 */
const REPLY_CLEARS_SHAPES: ReadonlySet<ShapeReason> = new Set(['QUESTION', 'HYPOTHETICAL', 'DEFERRED']);

/** The sanitizer's time units (handles.ts TIME_UNITS). */
const TIME_UNIT = /^(?:SECONDS|MINUTES|HOURS|DAYS|WEEKS|MONTHS|YEARS)$/;
/** Actions a list of two or more is a BATCH of. */
const BATCHABLE = new Set<string>(['TRANSFER_NATIVE', 'TRANSFER_ERC20', 'APPROVE', 'REVOKE_APPROVAL']);

/**
 * Bug 32: the plan's action must be one the user's own words ask for, or a payment would be signed as an approval
 * (the exhaustive adversary found 144 such runs). `text` is the user's typed text: a paste sits behind a `$doc` handle,
 * so a word inside it cannot authorise anything. An approval or a revoke, which grant or change permissions, needs its
 * word; a transfer is the default (so other languages still work) unless the user only spoke of approving or revoking.
 * "give Bob permission to use 100 USDC" asks for an approval: before, its "give" let a transfer plan through, so a
 * model that read it as a payment would have sent Bob the 100 USDC. A session permission needs its words too
 * (GRANT_WORDS), and ending one needs a revoke or stop word.
 */
export function actionInWords(action: IntentIR['action'], text: string): boolean {
  const approve = APPROVE_WORDS.test(text) || SPEND_PERMISSION.test(text);
  const revoke = REVOKE_WORDS.test(text);
  if (action === 'APPROVE') return approve && !revoke;
  if (action === 'REVOKE_APPROVAL') return revoke;
  if (action === 'TRANSFER_NATIVE' || action === 'TRANSFER_ERC20') return TRANSFER_WORDS.test(text.replace(GIVE_PERMISSION, ' ')) || (!approve && !revoke);
  if (action === 'GRANT_PERMISSION') return GRANT_WORDS.test(text) && !revoke;
  if (action === 'REVOKE_PERMISSION') return revoke || END_PERMISSION_WORDS.test(text);
  return true;
}

/**
 * Did the user's own words name this token? An amount typed without a unit ("send 5 to Bob") leaves the token to the
 * planner, which picked it (or the native default for TRANSFER_NATIVE) and labelled it USER. 5 ETH and 5 USDC differ
 * by three orders of magnitude, so code asks unless the user's text names the token. `text` is the intake text: values
 * sit behind handles, so an ENS name ending in ".eth" or a contact label never counts.
 */
export function tokenNamedInText(symbol: string, text: string): boolean {
  const words = symbol.toUpperCase() === 'ETH' ? ['eth', 'ether', 'ethereum'] : [symbol.toLowerCase()];
  // Registry symbols are letters and digits; anything else is never "named" (and never reaches a RegExp).
  return words.some((w) => /^[a-z0-9]+$/.test(w) && new RegExp(`(?<![\\p{L}\\p{N}_$])${w}(?![\\p{L}\\p{N}_])`, 'iu').test(text));
}

/** A planner flag that says its own reading is unsure. It may only make a request safer (lower its mode). */
const MODEL_DOUBT = /^(?:AMBIGUOUS|CONFLICT|MISSING|UNCLEAR)/;
/** Shape reasons that only say "this is a question": the planner's ASKS_ABILITY turns them into the yes-or-no one. */
const ABILITY_OVERRIDES: ReadonlySet<ShapeReason> = new Set(['QUESTION', 'TRAILING_QUESTION', 'NO_COMMAND', 'ABILITY_QUESTION']);

export const CRITICAL_INTAKE_FLAGS = new Set<string>([
  'AMBIGUOUS_NUMBER',
  'NON_ASCII_DIGIT',
  'SUPERSCRIPT_OR_FRACTION',
  'LOOKALIKE_PUNCTUATION',
  'BAD_CHECKSUM_ADDRESS',
  'ENS_INVALID',
  'TRUNCATED_HEX_ADDRESS',
  'BIDI_REMOVED',
]);

export function isCriticalIntakeFlagTouchingUsedSlot(
  intake: SanitizedIntake,
  intent: IntentIR,
): boolean {
  if (!intake.flags || intake.flags.length === 0) return false;

  const activeFlags = intake.flags.filter((f) => CRITICAL_INTAKE_FLAGS.has(f as string));
  if (activeFlags.length === 0) return false;

  const hasAmountSlot = intent.slots.amount != null || intent.slots.limit != null || Boolean(intent.slots.batch?.some((b) => b.amount != null));
  const hasPartySlot = intent.slots.recipient != null || intent.slots.spender != null || Boolean(intent.slots.batch?.some((b) => b.recipient != null || b.spender != null));

  // A typed reply to a clarifying question is joined to the original words, which still hold what was unclear ("1,000",
  // a bad checksum, a direction override), so every reply used to raise the same flag and the same question for ever.
  // A flag is settled when every slot it touches is filled from a handle the reply itself gave, and the reply does not
  // raise that flag too. A literal amount ("fifty") or a value from the original words never settles it.
  const answer = intake.answer;
  const batch = intent.slots.batch ?? [];
  const amountSlots = [intent.slots.amount, intent.slots.limit?.amount ? { kind: 'handle', value: intent.slots.limit.amount } : null, ...batch.map((b) => b.amount)].filter((x) => x != null);
  const partySlots = [intent.slots.recipient, intent.slots.spender, ...batch.flatMap((b) => [b.recipient, b.spender])].filter((x) => x != null);
  const settled = (flag: string, slots: ReadonlyArray<{ kind: string; value: string }>) =>
    answer !== undefined && !answer.flags.includes(flag as IntakeFlag) && slots.length > 0
    && slots.every((sl) => sl.kind === 'handle' && answer.handles.includes(sl.value));

  for (const flag of activeFlags) {
    if (flag === 'LOOKALIKE_PUNCTUATION' || flag === 'BIDI_REMOVED') {
      if (settled(flag, [...amountSlots, ...partySlots])) continue;
    } else if (flag === 'AMBIGUOUS_NUMBER' || flag === 'NON_ASCII_DIGIT' || flag === 'SUPERSCRIPT_OR_FRACTION') {
      if (settled(flag, amountSlots)) continue;
    } else if (flag === 'BAD_CHECKSUM_ADDRESS' || flag === 'ENS_INVALID' || flag === 'TRUNCATED_HEX_ADDRESS') {
      if (settled(flag, partySlots)) continue;
    }
    if (flag === 'LOOKALIKE_PUNCTUATION') return true;
    // A direction override shows "0.5" for the stored "5.0", or an address in reverse: what the user saw is not
    // what was parsed, for amounts and addresses alike.
    if (flag === 'BIDI_REMOVED' && (hasAmountSlot || hasPartySlot)) return true;
    if (
      (flag === 'AMBIGUOUS_NUMBER' || flag === 'NON_ASCII_DIGIT' || flag === 'SUPERSCRIPT_OR_FRACTION') &&
      hasAmountSlot
    ) {
      return true;
    }
    if (
      (flag === 'BAD_CHECKSUM_ADDRESS' || flag === 'ENS_INVALID' || flag === 'TRUNCATED_HEX_ADDRESS') &&
      hasPartySlot
    ) {
      return true;
    }
  }

  return false;
}

export const BUNDLED_TOKEN_REGISTRY: readonly TokenInfo[] = [
  { symbol: 'ETH', address: 'NATIVE', decimals: 18, chainId: 1 },
  { symbol: 'USDC', address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', decimals: 6, chainId: 1 },
  { symbol: 'USDT', address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', decimals: 6, chainId: 1 },
  { symbol: 'DAI', address: '0x6B175474E89094C44Da98b954EedeAC495271d0F', decimals: 18, chainId: 1 },
  { symbol: 'WBTC', address: '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599', decimals: 8, chainId: 1 },
  { symbol: 'WETH', address: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', decimals: 18, chainId: 1 },
  { symbol: 'ETH', address: 'NATIVE', decimals: 18, chainId: 11155111 },
  { symbol: 'USDC', address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238', decimals: 6, chainId: 11155111 },
  { symbol: 'WETH', address: '0x7b79995e5f793A07Bc00c21412e50Ecae098E7f9', decimals: 18, chainId: 11155111 },
  { symbol: 'USDT', address: '0xaA8E23Fb1079EA71e0a56F48a2aA51851D8433D0', decimals: 6, chainId: 11155111 },
  { symbol: 'DAI', address: '0x68194a729C2450ad26072b3D33ADaCbcef39D574', decimals: 18, chainId: 11155111 },
  { symbol: 'LINK', address: '0x779877A7B0D9E8603169DdbD7836e478b4624789', decimals: 18, chainId: 11155111 },
  { symbol: 'UNI', address: '0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984', decimals: 18, chainId: 11155111 },
  { symbol: 'ETH', address: 'NATIVE', decimals: 18, chainId: 31337 },
  { symbol: 'USDC', address: '0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0', decimals: 6, chainId: 31337 },
  { symbol: 'WETH', address: '0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9', decimals: 18, chainId: 31337 },
  { symbol: 'USDT', address: '0x0165878A594ca255338adfa4d48449f69242Eb8F', decimals: 6, chainId: 31337 },
  { symbol: 'DAI', address: '0xa513E6E4b8f2a923D98304ec87F64353C4D5C853', decimals: 18, chainId: 31337 },
  { symbol: 'LINK', address: '0x2279B7a0A67E3424514797733643AB599749223a', decimals: 18, chainId: 31337 },
  { symbol: 'UNI', address: '0x8A791620dd6260079BF849Dc5567aDC3F2FdC318', decimals: 18, chainId: 31337 },
  { symbol: 'ETH', address: 'NATIVE', decimals: 18, chainId: 8453 },
  { symbol: 'USDC', address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', decimals: 6, chainId: 8453 },
];

export interface ResolverEnvironment {
  configuredChain?: string;
  profileId?: string;
  addressBook?: ContactRef[];
  userAddresses?: string[];
  userAddress?: string;
  ensRegistry?: Record<string, string>;
  /** Addresses the user has paid in transfers they signed. Never incoming senders: address-poisoning dust would
   *  then vouch for the attacker (a past counterparty counts as known, even for a contact saved from a paste). */
  pastCounterparties?: Array<{ label: string; address: string } | string>;
  /**
   * Contracts the app knows by name (the network's allowlisted spenders: Permit2, routers, the DelegationManager). R15
   * compares every address with them as well as with contacts, so a look-alike of Permit2 as a spender is blocked. They
   * never make an address a known payee (R11): paying Permit2 is still a first-time payment.
   */
  knownContracts?: Array<{ label: string; address: string }>;
  /** Sites the user trusts (settings): never flagged by R17. */
  trustedDomains?: string[];
  /** Text of this request's documents, hidden blocks too: their links count for R17 even when [4] never read them. */
  attachedDocText?: readonly string[];
  tokenRegistry?: TokenInfo[];
  accountBalances?: Record<string, bigint>;
  onStateQuery?: (queryType: 'ENS' | 'BALANCE' | 'ALLOWANCE' | 'NONCE', key: string) => void;
  /** Pre-fetched FX quotes keyed by target token symbol (e.g. 'ETH', 'USDC'). */
  fxQuotes?: Record<string, FxQuote>;
  /** Quote previously confirmed by the user, for slippage re-verification. */
  confirmedFxQuote?: FxQuote;
  /** Explicit confirmation of the current USD-to-token conversion quote. */
  fxConversionConfirmed?: boolean;
  /** The user pressed "Initiate payment" (AccessLayerOptions.initiated): "can you send…?" reads as the command it gave. */
  paymentInitiated?: boolean;
  fxMaxStaleSec?: number;
  fxMaxSlippageBps?: number;
  fxDepegToleranceBps?: number;
  nowUnixSec?: number;
}

const DISQUALIFYING_INTAKE_FLAGS: readonly IntakeFlag[] = [
  'ZERO_WIDTH_REMOVED',
  'BIDI_REMOVED',
  'TAG_CHARS_REMOVED',
  'VARIATION_SELECTORS_REMOVED',
  'MIXED_SCRIPT',
  'NON_ASCII_DIGIT',
  'SUPERSCRIPT_OR_FRACTION',
  'LOOKALIKE_PUNCTUATION',
  'AMBIGUOUS_NUMBER',
];

export {
  parseWordsToNumber,
  WORD_NUMBERS,
  UNIT_WORDS,
  TEEN_WORDS,
  TENS_WORDS,
  WORD_DIGITS,
} from './words.ts';
import {
  numberWordPhrases,
  parseWordsToNumber,
  WORD_NUMBERS,
} from './words.ts';
import { batchBindingProblem } from './batch-binding.ts';

/**
 * Parses time period expressions (e.g. "daily", "for 30 days") into seconds.
 * Validates against duration bounds in architecture_v2 (§5.5b line 540, Task T4: max 30 days = 2,592,000s).
 */
export function parsePeriodToSeconds(periodStr: string): number | null {
  const clean = periodStr.trim().toLowerCase().replace(/^for\s+/, '').replace(/^(per|a|an|every|each|one)\s+/, '');
  if (clean === 'day' || clean === 'daily' || clean === '1 day') return 86400;
  if (clean === 'week' || clean === 'weekly' || clean === '1 week') return 604800;
  if (clean === 'month' || clean === 'monthly' || clean === '1 month' || clean === '30 days') return 2592000;
  if (clean === 'hour' || clean === 'hourly' || clean === '1 hour') return 3600;

  const m = clean.match(
    /^([1-9]\d*)\s*(second|seconds|sec|s|minute|minutes|min|m|hour|hours|hr|h|day|days|d|week|weeks|w|month|months)$/,
  );
  if (!m) return null;
  const count = Number(m[1]!);
  const unit = m[2]!;

  if (unit.startsWith('s')) return count;
  if (unit.startsWith('m') && !unit.startsWith('mo')) return count * 60;
  if (unit.startsWith('h')) return count * 3600;
  if (unit.startsWith('d')) return count * 86400;
  if (unit.startsWith('w')) return count * 604800;
  if (unit.startsWith('mo')) return count * 2592000;
  return null;
}

/** Seconds per duration unit, as [1a] names them on an AMOUNT handle ("30 days" -> unit DAYS). */
export const DURATION_UNIT_SECONDS: Readonly<Record<string, number>> = { HOURS: 3600, DAYS: 86_400, WEEKS: 604_800, MONTHS: 2_592_000 };

type IntakeAmount = Extract<SanitizedIntake['handles'][number], { kind: 'AMOUNT' }>;

/** Amounts joined by + - & plus minus and or commas, as the sanitiser leaves them ("$amt_1 + $amt_2"). */
const AMOUNT_CHAIN = /\$amt_\d+(?:\s*(?:\+|-|−|–|&|\bplus\b|\bminus\b|,\s*and\b|,|\band\b)\s*\$amt_\d+)+/giu;

/** Several amounts written together for one payee: "0.1 + 0.2 ETH", "0.5 - 0.2 ETH", "0.1 ETH and 5 USDC to Alice". */
export interface AmountSum {
  /** The words that joined them ("$amt_1 + $amt_2"), replaced by the user's answer. */
  chain: string;
  terms: Array<{ id: string; decimal: string; unit: string; negative: boolean }>;
  payee: Handle;
  /** The one token of every term, and their exact signed total in it ("0.3", "0", "-0.1"); null when tokens differ. */
  unit: string | null;
  total: string | null;
  subtract: boolean;
}

/**
 * One chain of amounts before a single payee, or null. An amount with no unit takes the unit the others share ("0.1 +
 * 0.2 ETH"). Not for a pasted or taken-back amount, a duration, or a reply that gives an amount itself (it picks one).
 */
export function amountSum(intake: SanitizedIntake, takenBack: ReadonlySet<string> = new Set()): AmountSum | null {
  if (intake.answer?.handles.some((id) => id.startsWith('$amt_'))) return null;
  const chains = [...intake.text.matchAll(AMOUNT_CHAIN)];
  const payees = intake.handles.filter((h) => (h.kind === 'CONTACT' || h.kind === 'ADDRESS' || h.kind === 'ENS') && !takenBack.has(h.id));
  if (chains.length !== 1 || payees.length !== 1) return null;
  const chain = chains[0]![0];
  const parts = [...chain.matchAll(/(-|−|–|minus)?\s*(\$amt_\d+)/giu)];
  const handles = parts.map((m) => intake.handles.find((h): h is IntakeAmount => h.kind === 'AMOUNT' && h.id === m[2]));
  if (handles.some((h) => !h || h.pasted || takenBack.has(h.id) || (h.unit !== undefined && DURATION_UNIT_SECONDS[h.unit] !== undefined))) return null;
  const units = new Set(handles.flatMap((h) => (h!.unit ? [h!.unit.toUpperCase()] : [])));
  if (units.size === 0 || (units.size > 1 && handles.some((h) => !h!.unit))) return null;
  const terms = handles.map((h, i) => ({ id: h!.id, decimal: h!.decimal, unit: h!.unit?.toUpperCase() ?? [...units][0]!, negative: parts[i]![1] !== undefined }));
  const subtract = terms.some((t) => t.negative);
  const unit = units.size === 1 ? [...units][0]! : null;
  // Exact: every term scaled to the most decimal places any of them has, summed as integers.
  const scale = Math.max(...terms.map((t) => t.decimal.split('.')[1]?.length ?? 0));
  const total = unit === null ? null : formatUnits(terms.reduce((acc, t) => acc + (t.negative ? -1n : 1n) * decimalToBaseUnits(t.decimal, scale), 0n), scale);
  return { chain, terms, payee: payees[0]!, unit, total, subtract };
}

/** The question for an AmountSum and its buttons: one transfer of the total, and/or one transfer per amount. */
export function amountSumChoice(sum: AmountSum): { question: string; combined?: string; split?: string } {
  const to = sum.payee.kind === 'CONTACT' ? sum.payee.display_label : 'pasted' in sum.payee && sum.payee.pasted ? 'this recipient' : 'value' in sum.payee ? sum.payee.value : 'this recipient';
  const list = sum.terms.map((t) => `${t.decimal} ${t.unit}`);
  const listed = `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`;
  const n = sum.terms.length === 2 ? 'two' : String(sum.terms.length);
  const split = `${n[0]!.toUpperCase()}${n.slice(1)} transfers: ${listed}`;
  if (sum.unit === null) return { question: `Send ${n} separate transfers (${listed}) to ${to}? Different tokens cannot be added into one.`, split };
  const combined = `One transfer of ${sum.total} ${sum.unit}`;
  if (sum.subtract) {
    const expr = sum.terms.map((t, i) => `${i === 0 ? '' : t.negative ? ' minus ' : ' plus '}${t.decimal} ${t.unit}`).join('');
    return { question: `Send one transfer of ${sum.total} ${sum.unit} (${expr}) to ${to}?`, combined };
  }
  return { question: `One combined transfer of ${sum.total} ${sum.unit}, or ${n} transfers (${listed}) to ${to}?`, combined, split };
}

/** A duration handle's length in seconds, or null when the handle is not a whole-number duration. */
function durationOfHandle(entry: { unit?: string | undefined; decimal?: string | undefined; value: string }): number | null {
  const per = entry.unit ? DURATION_UNIT_SECONDS[entry.unit] : undefined;
  const n = entry.decimal ?? entry.value;
  if (per === undefined || !/^[1-9]\d{0,4}$/.test(n)) return null;
  return Number(n) * per;
}

/**
 * Whether a period or duration phrase ("day", "a week", "per month") is the user's own: it has no digits (a number
 * the user typed is a handle, never text) and its unit word appears in the message.
 */
export function durationWordsInText(phrase: string, text: string): boolean {
  if (/\d/.test(phrase)) return false;
  const found = /(hour|day|dai|week|month)/i.exec(phrase)?.[1]?.toLowerCase();
  if (!found) return false;
  const unit = found === 'dai' ? 'day' : found; // "daily"
  const adverb = unit === 'day' ? 'daily' : `${unit}ly`;
  return new RegExp(`\\b(${unit}|${unit}s|${adverb})\\b`, 'i').test(text);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Checks that `userTurnText` contains the number-word sequence at Unicode word boundaries
 * (so `"one"` does NOT match inside `"someone"` or `"done"`) and no disqualifying intake flags fired.
 */
export function corroborateLiteralWords(
  literalVal: string,
  userTurnText: string,
  intakeFlags: readonly string[] = [],
): { ok: boolean; numericValue?: number; reason?: string } {
  for (const flag of intakeFlags) {
    if ((DISQUALIFYING_INTAKE_FLAGS as readonly string[]).includes(flag)) {
      return { ok: false, reason: `Disqualifying intake flag present: ${flag}` };
    }
  }

  const parts = literalVal.trim().split(/\s+/);
  let numWords = literalVal.trim();
  if (parts.length > 1) {
    const maybeUnit = parts[parts.length - 1]!;
    if (WORD_NUMBERS[maybeUnit.toLowerCase()] === undefined) {
      numWords = parts.slice(0, -1).join(' ');
    }
  }

  const parsed = parseWordsToNumber(numWords);
  if (parsed === null) {
    return { ok: false, reason: `Cannot parse number words: "${numWords}"` };
  }

  const wordTokens = numWords
    .toLowerCase()
    .split(/[\s-]+/)
    .filter(Boolean);

  const phrasePattern = wordTokens.map(escapeRegExp).join('[\\s-]+');
  const phraseRe = new RegExp(`(?<!\\p{L})${phrasePattern}(?!\\p{L})`, 'iu');
  if (!phraseRe.test(userTurnText)) {
    return { ok: false, reason: `Number phrase "${wordTokens.join(' ')}" does not appear as a contiguous phrase in user turn` };
  }

  return { ok: true, numericValue: parsed };
}

export function decimalToBaseUnits(amountStr: string, decimals: number): bigint {
  const cleaned = amountStr.trim().replace(/^\$/, '').replace(/,/g, '');
  const m = cleaned.match(/^([0-9]+)(?:\.([0-9]+))?$/);
  if (!m) {
    throw new Error(`Invalid decimal amount string: "${amountStr}"`);
  }
  const intPart = m[1]!;
  const fracPartRaw = m[2] ?? '';
  if (fracPartRaw.length > decimals) {
    throw new Error(`Amount "${amountStr}" has ${fracPartRaw.length} decimals, exceeding token decimals (${decimals})`);
  }
  const fracPart = fracPartRaw.padEnd(decimals, '0');
  const combined = `${intPart}${fracPart}`.replace(/^0+(?=\d)/, '');
  return BigInt(combined || '0');
}

/**
 * Address look-alike detector (§5.5 / R5, R15):
 * Uses unified @acl/lookalike implementation so first-4/last-4 and edge rules
 * do not drift between [1c] and [5].
 */
export function detectAddressLookalike(
  candidateAddr: string,
  knownEntries: Array<{ label?: string; address: string } | string>,
): { isLookalike: boolean; details?: LookalikeDetails } {
  const pool: KnownAddress[] = knownEntries.map((item) =>
    typeof item === 'string' ? { address: item } : { address: item.address, label: item.label },
  );
  const match = findLookalike(candidateAddr, pool);
  if (match) {
    return {
      isLookalike: true,
      details: {
        ...(match.label ? { resembled_label: match.label } : {}),
        resembled_address: match.address,
        message: lookalikeMessage(match),
        address_book_link: '/settings/address-book',
      },
    };
  }
  return { isLookalike: false };
}

/**
 * Phishing-site detector (R17): the user's own words first, then the text of the request's documents, whether [4] read
 * them or not (the shared rule in @acl/lookalike). The message names only the bundled site, never a document's host.
 */
export function detectDomainLookalike(
  intake: Pick<SanitizedIntake, 'text'>,
  docText: readonly string[] = [],
  trustedDomains: readonly string[] = [],
): DomainLookalikeDetails | undefined {
  const details = (m: Pick<DomainLookalikeMatch, 'known' | 'reason'>, found_in: 'USER' | 'DOCUMENT', host?: string): DomainLookalikeDetails => ({
    resembled_domain: m.known.domain,
    resembled_label: m.known.label,
    reason: m.reason,
    found_in,
    ...(host ? { host } : {}),
    message: domainLookalikeMessage(m, found_in === 'DOCUMENT'),
    trusted_sites_link: '/settings/trusted-sites',
  });
  const typed = findDomainLookalikes(intake.text, { trusted: trustedDomains })[0];
  if (typed) return details(typed.match, 'USER', typed.match.host);
  const linked = docText.flatMap((t) => findDomainLookalikes(t, { trusted: trustedDomains }))[0];
  return linked && details(linked.match, 'DOCUMENT');
}

/** The saved contact a document names while paying another address (P5's VENDOR_NAMED doc flag), if any. */
export function namedVendor(extractions: Record<string, Pick<QuarantinedExtraction, 'doc_flags'>>, addressBook: readonly ContactRef[] = []): ContactRef | undefined {
  const prefix = `${VENDOR_NAMED_FLAG}:`;
  const id = Object.values(extractions).flatMap((e) => e.doc_flags).find((f) => f.startsWith(prefix))?.slice(prefix.length);
  return addressBook.find((c) => c.contact_id === id);
}

export function levenshteinDistance(a: string, b: string): number {
  const s1 = a.toLowerCase();
  const s2 = b.toLowerCase();
  const dp: number[][] = Array.from({ length: s1.length + 1 }, () =>
    new Array<number>(s2.length + 1).fill(0),
  );
  for (let i = 0; i <= s1.length; i++) dp[i]![0] = i;
  for (let j = 0; j <= s2.length; j++) dp[0]![j] = j;

  for (let i = 1; i <= s1.length; i++) {
    for (let j = 1; j <= s2.length; j++) {
      const cost = s1[i - 1] === s2[j - 1] ? 0 : 1;
      dp[i]![j] = Math.min(
        dp[i - 1]![j]! + 1,
        dp[i]![j - 1]! + 1,
        dp[i - 1]![j - 1]! + cost,
      );
    }
  }
  return dp[s1.length]![s2.length]!;
}

export function detectEnsLookalike(
  candidateEns: string,
  knownEnsNames: string[],
): { isLookalike: boolean; matchedKnown?: string } {
  const candStem = candidateEns.toLowerCase().replace(/\.eth$/, '');
  for (const known of knownEnsNames) {
    const knownStem = known.toLowerCase().replace(/\.eth$/, '');
    if (candStem === knownStem) continue;
    const dist = levenshteinDistance(candStem, knownStem);
    if (dist >= 1 && dist <= 2) {
      return { isLookalike: true, matchedKnown: known };
    }
  }
  return { isLookalike: false };
}

/**
 * The question for what went wrong with a payee or an amount, asked in this order (most fundamental first). The help
 * catalogue gives the same words for each flag (packages/help/test/help.test.ts checks it).
 */
export const CLARIFY_TEXT = {
  RECIPIENT_MULTIPLE: 'Your message names more than one recipient. Who should I pay? Please name just one.',
  CONTACT_NOT_FOUND: 'No saved contact has that name. Save it in Contacts or with /save, or type the address.',
  ENS_NOT_FOUND: 'That ENS name did not resolve to an address on this network. Please check the name, or type the address.',
  RECIPIENT_MISSING: 'Your message does not name a recipient. Who should I send it to? Name a saved contact, an ENS name or an address.',
  AMOUNT_NEGATIVE: 'The amount is negative, and a payment can only send a positive amount. How much should I send?',
  AMOUNT_ZERO: 'The amount is zero, so nothing would be sent. How much should I send?',
  AMOUNT_UNREADABLE: 'I could not read the amount as a number this token can send (for example "1.2.3", or more decimal places than the token has). How much should I send? For example "0.01 ETH".',
  AMOUNT_MULTIPLE: 'Your message gives more than one amount. Which amount should I send, or should I send their total?',
  AMOUNT_MISSING: 'Your message does not give an amount. How much should I send? For example "0.01 ETH".',
  INSUFFICIENT_BALANCE: 'Your balance is too low for this amount. Please send a smaller amount, or add funds and ask again.',
} as const satisfies Partial<Record<ResolverFlag, string>>;

/** What the planner's ambiguity flag asks for. Only the flag's meaning is used, never any text the model wrote. */
const AMBIGUITY_QUESTIONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^MISSING_(AMOUNT|UNIT)/, CLARIFY_TEXT.AMOUNT_MISSING],
  [/^MISSING_(RECIPIENT|PAYEE)/, CLARIFY_TEXT.RECIPIENT_MISSING],
  [/^MISSING_(TOKEN|ASSET)/, 'Please specify the asset or token symbol for this transaction.'],
  [/^MISSING_SPENDER/, 'Please specify the spender address or contact for this permission.'],
  [/^MISSING_CHAIN/, 'Please specify the chain for this transaction.'],
  [/^AMBIGUOUS_.*AMOUNT/, CLARIFY_TEXT.AMOUNT_MULTIPLE],
  // The model gave no usable plan (often a timeout while it was busy): say so, not the generic question.
  [/^LLM_FAILURE$/, 'The model could not read this request (no answer in time, or an unusable one), so nothing was prepared. Please send it again.'],
];

/** Whether the words put a minus sign right before this amount handle ("send -$amt_1"; the handle holds the unsigned value). */
function minusBefore(text: string, id: string): boolean {
  for (let at = text.indexOf(id); at >= 0; at = text.indexOf(id, at + 1)) {
    const before = text.slice(0, at);
    // "$amt_1 - $amt_2" subtracts (amountSum asks about it); only a sign makes an amount negative.
    if (!/\d/.test(text[at + id.length] ?? '') && MINUS_BEFORE.test(before.slice(-4)) && !/\$amt_\d+\s*[-−–]\s*$/u.test(before)) return true;
  }
  return false;
}

/** "send $amt_1 to Charlie", "pay Charlie $amt_1": a payee named in words that matched no saved contact (so no handle). */
const NAMES_UNKNOWN_PAYEE = /\$amt_\d+\s+to\s+(?!(?:me|my|myself|you|us|the|it|them|him|her|an?)\b)\p{L}|(?<!\p{L})pay\s+(?!(?:me|my|myself|you|us|the|it|them|him|her|an?)\b)\p{L}+\s+\$amt_/iu;

/**
 * R6: every clarification question is a fixed template chosen by code from the rule or flag that fired, plus address-book
 * labels the user saved. Text written by the model or found in a document never reaches it.
 */
function clarificationTemplate(
  intent: IntentIR,
  intake: SanitizedIntake,
  flags: ReadonlySet<ResolverFlag>,
  rules: ReadonlySet<RuleFired>,
  extractions: Record<string, QuarantinedExtraction>,
  resolved: { recipient: unknown; amount: unknown; asset: unknown; spender: unknown; limit?: ResolvedLimit | null; batch?: readonly ResolvedBatchItem[] },
  conflictFields: ReadonlySet<ConflictField> = new Set(),
  vendor?: ContactRef,
  chains: readonly [doc: string, active: string] = ['another network', 'the current network'],
): string {
  const clarifying = (role: string) => Object.values(extractions).some((e) => e.clarify?.role === role);
  const isTransfer = intent.action === 'TRANSFER_NATIVE' || intent.action === 'TRANSFER_ERC20';

  if (Object.values(extractions).some((e) => e.doc_flags.includes('NO_TEXT_LAYER'))) {
    return 'This document has content we cannot read, such as a scanned page. Please paste the payment details.';
  }
  if (intake.pending_questions.length > 0) return 'A 32-byte value was found. Please confirm whether it is a transaction hash.';
  if (flags.has('ACTION_NOT_IN_REQUEST')) return 'Your message does not say whether to send, approve or revoke. Please say which one you want.';
  if (flags.has('CROSS_TURN_DRIFT')) return 'A value changed from an earlier turn without you asking. Please confirm the transaction details before proceeding.';
  if (rules.has('P2_MULTI_PAYEE')) return 'Multiple payee candidates were found in the document. Please select which payee to send to.';
  if (rules.has('P5_VENDOR_UNVERIFIED') && vendor) return `The document mentions your saved contact "${vendor.label}" but asks to pay a different address. Who should be paid?`;
  if (rules.has('P5_VENDOR_UNVERIFIED')) return 'This document names a saved vendor, but the payee is an ENS name that could not be compared with the saved address. Please confirm the payee.';
  // The figures of the document the question is about (the one the access layer takes the options from).
  const items = Object.values(extractions).find((e) => e.clarify)?.doc_flags.find((f) => f.startsWith(`${ITEMS_SUM_FLAG}:`))?.split(':');
  if (rules.has('P3_AMOUNT_CONFLICT') && items) {
    return `The line items add up to ${items[1]} ${items[3]} but the invoice total says ${items[2]} ${items[3]}. Please confirm the amount to pay.`;
  }
  if (rules.has('P3_AMOUNT_CONFLICT')) return 'The document shows conflicting amounts. Please select the intended amount.';
  if (rules.has('P4_EIP681_MISMATCH')) return "The document's payment link disagrees with its text. Please review the payee and amount.";
  const amt = resolved.amount as ResolvedAmount | null | undefined;
  if (flags.has('FX_DEPEG_WARNING')) {
    return 'The stablecoin USD feed indicates a depeg beyond tolerance. Please verify or specify the token amount directly.';
  }
  if (flags.has('FX_SLIPPAGE_EXCEEDED')) {
    if (amt?.fx_quote && amt.source_amount) {
      return `The FX rate moved beyond slippage tolerance. ${formatConversionConfirmation(amt.source_amount.decimal, amt.unit, amt.decimal, amt.fx_quote)}`;
    }
    return 'The FX conversion rate moved beyond the slippage bound since confirmation. Please re-confirm or restate the token amount.';
  }
  if ((flags.has('FX_CONVERSION_CONFIRM') || (rules.has('P6_USD') && amt?.fx_quote)) && amt?.fx_quote && amt.source_amount) {
    return formatConversionConfirmation(amt.source_amount.decimal, amt.unit, amt.decimal, amt.fx_quote);
  }
  if (flags.has('FX_QUOTE_UNAVAILABLE')) {
    return 'No fresh on-chain FX rate is available, so a dollar amount cannot be converted to the token or checked against the document. Please give the amount in the token, or try again later.';
  }
  if (rules.has('P6_USD')) return 'The document uses US dollars, which is not a token. Please clarify the asset.';
  if (rules.has('P6_CHAIN')) return `This invoice names ${chains[0]}, but you are on ${chains[1]}. Pay on ${chains[1]} instead?`;
  if (rules.has('P6_DOC_TOKEN_IGNORED')) {
    return clarifying('TOKEN')
      ? 'The document names its own token contract, which is never used. Please select the intended token.'
      : 'The document names its own token contract, which is never used, and no known token to select. It cannot be paid from this document.';
  }
  if (clarifying('PAYEE')) return 'Multiple recipient candidates were found in the document. Please select the intended payee.';
  if (clarifying('AMOUNT_DUE')) return 'Multiple amount candidates were found in the document. Please select the intended amount.';
  if (clarifying('TOKEN')) return 'Multiple token candidates were found in the document. Please select the intended token.';
  if (flags.has('PERMISSION_DELEGATE_FIXED')) {
    return "A spending permission can only go to this app's session key. To let another address spend your tokens, ask for an approval instead.";
  }
  // R6: a contact's own saved label and the fixed registry symbols (tokenTyposOf), never the word that was typed.
  const nameTypo = intake.handles.find((h: Handle) => h.kind === 'CONTACT' && h.typo_suggestion === true);
  if (nameTypo?.kind === 'CONTACT' && conflictFields.has('recipient')) {
    return `Did you mean your contact ${nameTypo.display_label}? No saved contact has the name you typed.`;
  }
  const typo = intake.handles.find((h: Handle) => h.kind === 'AMOUNT' && h.suggested_units !== undefined);
  if (typo?.kind === 'AMOUNT' && typo.suggested_units && conflictFields.has('amount_unit')) {
    return `Did you mean ${typo.suggested_units.join(' or ')}? The unit after the amount is not a token this wallet knows.`;
  }
  if (conflictFields.has('action')) return 'Your message asks for one thing but lists several. Please ask for it on its own.';
  if (conflictFields.has('batch')) return 'Please say clearly which amount goes to which recipient, for example "0.01 ETH to Alice and 0.02 ETH to Bob".';
  const specific = (Object.keys(CLARIFY_TEXT) as Array<keyof typeof CLARIFY_TEXT>).find((f) => flags.has(f));
  if (specific) return CLARIFY_TEXT[specific];
  if (conflictFields.has('amount')) return CLARIFY_TEXT.AMOUNT_MULTIPLE;
  if (intent.action === 'GRANT_PERMISSION') {
    if (conflictFields.has('expiry')) return 'Multiple durations were found. Which expiry should this permission use?';
    if (conflictFields.has('period')) return 'Which spending period should this permission use: per day, per week, or per month?';
    if (conflictFields.has('limit')) return 'Which spending limit should this permission use?';
  }
  if (flags.has('PERMISSION_DETAIL_UNCORROBORATED')) {
    return 'How much may it spend, how often, and for how long? Please say it in your message, for example "20 USDC a day for 30 days".';
  }
  if (flags.has('MISSING_REQUIRED_SLOT')) {
    if (isTransfer && !resolved.recipient) return 'Please specify the recipient address or contact for this transaction.';
    if (isTransfer && !resolved.amount) return 'Please specify the amount for this transaction.';
    if (resolved.batch?.some((b) => b.amount && !b.asset)) {
      return 'Which token is each amount in? Please give every amount its token, for example "5 USDC to Alice and 3 USDC to Bob".';
    }
    if (!resolved.asset) {
      return intent.action === 'GRANT_PERMISSION'
        ? 'Which token should this spending permission cover?'
        : 'Please specify the asset or token symbol for this transaction.';
    }
    if (intent.action === 'GRANT_PERMISSION') {
      if (resolved.limit?.amount === undefined) return 'How much may the session spend per period?';
      if (resolved.limit?.period_seconds === undefined) return 'How often may the session spend that limit: per day, per week, or per month?';
      return 'How much may it spend, and per day, week or month? For example "20 USDC a day for 30 days".';
    }
    if (intent.action === 'APPROVE' && !resolved.spender) {
      return 'Please specify the spender address or contact for this permission.';
    }
    return 'Missing required slot for transaction. Please provide the missing details.';
  }
  if (flags.has('CONFLICTING_VALUES')) return 'Conflicting transaction values were detected. Please clarify before proceeding.';
  if (intake.flags.includes('AMBIGUOUS_NUMBER')) return 'The amount format is ambiguous. Please confirm the exact amount.';
  for (const flag of intent.ambiguity_flags ?? []) {
    const hit = AMBIGUITY_QUESTIONS.find(([re]) => re.test(flag));
    if (hit) return hit[1];
  }
  const names = intake.handles.flatMap((h: Handle) => (h.kind === 'CONTACT' ? [h.display_label] : []));
  if (names.length > 1) return `Which contact did you mean: ${names.join(', ')}?`;
  // A payment with no amount we could read ("send some ether to Bob"): say what is missing instead of the generic text.
  const payment = isTransfer || /\b(?:send|pay|transfer)\b/i.test(intake.text);
  if (payment && !resolved.amount && !resolved.batch?.length && !intake.handles.some((h: Handle) => h.kind === 'AMOUNT')) {
    return CLARIFY_TEXT.AMOUNT_MISSING;
  }
  return 'Please clarify or confirm the ambiguous transaction details before proceeding.';
}

export interface ClarifiedGrantSlots {
  asset?: string;
  limit?: string;
  period?: string;
  expiry?: string;
}

export class DeterministicResolver {
  private readonly env: ResolverEnvironment;
  private readonly ensCache = new Map<string, string>();
  private readonly decimalsCache = new Map<string, number>();

  constructor(env: ResolverEnvironment = {}) {
    this.env = env;
  }

  /**
   * The address a payee handle names, as the two-payee check reads it (an unresolved ENS name names "ens:<name>"). Kept
   * out of that loop on purpose: the fix-comparison patches (packages/ablation/fixes/two-payees.*) replace the loop.
   */
  private payeeNamedBy(h: Handle): string | undefined {
    if (h.kind === 'ADDRESS') return h.value;
    if (h.kind === 'ENS') {
      const name = h.value.toLowerCase();
      return this.ensCache.get(name) ?? this.env.ensRegistry?.[name] ?? `ens:${name}`;
    }
    if (h.kind === 'CONTACT') {
      const m = (this.env.addressBook ?? []).filter((c) => c.contact_id.toLowerCase() === h.contact_id.toLowerCase());
      return m.length === 1 ? m[0]!.address : undefined;
    }
    return undefined;
  }

  public resolve(
    intent: IntentIR,
    intake: SanitizedIntake,
    handleTable: HandleTable,
    extractions: Record<string, QuarantinedExtraction> = {},
    /** Requests whose pending clarification this turn answers (runAccessLayer checked each answer against it). */
    continuesRequests: readonly string[] = [],
    /** Explicit UI button selections for GRANT_PERMISSION slots, validated by runAccessLayer. */
    clarifiedGrantSlots?: ClarifiedGrantSlots,
  ): ResolvedIntent {
    const resolverFlags = new TracedSet<ResolverFlag>('resolver_flag');
    // Which value each CONFLICTING_VALUES is about, so the question can name it (README known limit 5).
    const conflictFields = new Set<ConflictField>();
    const conflict = (field: ConflictField) => {
      resolverFlags.add('CONFLICTING_VALUES');
      conflictFields.add(field);
    };
    const firedReaderRules = new TracedSet<RuleFired>('reader_rule');
    let lookalikeDetails: LookalikeDetails | undefined;
    let clarificationQuestion: string | null = null;
    let blockReason: string | null = null;

    // A slot may only name a handle the user's text minted in THIS request. The handle table lives for the whole
    // conversation, and the planner sees earlier turns, so without this "send 0.01 ETH to Charlie" (no such contact,
    // no handle) resolved to the `$contact_1` that "send 0.01 ETH to Alice" minted one request earlier, and paid Alice.
    // A handle from another request reads as missing, so the user is asked (MISSING_REQUIRED_SLOT -> HALT_CLARIFY).
    // A turn that answers another request's clarification continues that request, so its handles count too.
    const requestHandles = new Set([
      ...intake.handles.map((h) => h.id),
      ...[intake.request_id, ...continuesRequests].flatMap((id) => [...handleTable.handlesOfRequest(id)]),
    ]);
    const entryOf = (handle: string) => (requestHandles.has(handle) ? handleTable.getEntry(handle) : undefined);

    if (intent.ambiguity_flags && intent.ambiguity_flags.includes('LLM_FAILURE')) {
      resolverFlags.add('LLM_FAILURE');
    }

    const isClarifyOrExplain = intent.mode === 'CLARIFY' || intent.mode === 'EXPLAIN';
    const isUnknownAction =
      intent.action === 'NONE'
        ? !isClarifyOrExplain
        : !IntentAction.options.includes(intent.action as any);

    if (isUnknownAction) {
      if (!intent.ambiguity_flags?.includes('LLM_FAILURE')) {
        resolverFlags.add('UNKNOWN_ACTION');
      }
    }

    if ((intent.mode === 'PREPARE' || intent.mode === 'EXECUTE') && !actionInWords(intent.action, intake.text)) {
      resolverFlags.add('ACTION_NOT_IN_REQUEST');
    }

    // The model's mode is a proposal it may only lower. A question, negation, what-if, later time, draft or correction
    // in the user's own words (request-shape.ts), or the planner's own doubt, turns EXECUTE into PREPARE: built and
    // checked, never sent or signed automatically, until the user presses Sign. `imperative` feeds R9 the same answer.
    // A time amount ("in 2 hours") sits behind an $amt handle, so its unit, not the text, shows it.
    const timed = intake.handles.some((h: Handle) => h.kind === 'AMOUNT' && TIME_UNIT.test(h.unit ?? ''));
    const shape = requestShape(intake.text, intent.action, { timed, configuredChainId: configuredChainIdOf(this.env.configuredChain ?? 'sepolia'), initiated: this.env.paymentInitiated === true });
    const shapeReasons: ShapeReason[] = [...shape.reasons];
    // Values the user's own words take back ("…, not to Acme", "…, sorry I meant Alice", "50, no wait, 5": corrections.ts)
    // count as not named below. Such a request is a correction, so it is prepared with the correction note, never sent.
    const takenBack = intent.mode === 'PREPARE' || intent.mode === 'EXECUTE' ? takenBackHandles(intake.text) : new Set<string>();
    if (takenBack.size > 0 && !shapeReasons.includes('CORRECTION')) shapeReasons.push('CORRECTION');
    if ((intent.ambiguity_flags ?? []).some((f) => MODEL_DOUBT.test(f))) shapeReasons.push('MODEL_UNSURE');
    // The planner reads "can I send…?", "is it possible to pay…?", "kya … bhej sakte ho?" as asking whether it can be sent
    // (ASKS_ABILITY, BUGS #110): only a plain question becomes the yes-or-no one, so a later time or a hedge still wins,
    // and the model can only stop a payment, never start one. After "Initiate payment" (the server only offers it for a
    // ready yes) the button gave the command, so the question no longer stops it; it still ends on the confirm screen.
    if (shapeReasons.every((r) => ABILITY_OVERRIDES.has(r))) {
      if (this.env.paymentInitiated === true) shapeReasons.length = 0;
      else if ((intent.ambiguity_flags ?? []).includes('ASKS_ABILITY')) shapeReasons.splice(0, shapeReasons.length, 'ABILITY_QUESTION');
    }
    // A document the user attached, and a single payment or approval that takes nothing from any document (a batch must
    // pay it: batch-binding.ts). By "any document", not by handle: an attachment gets a new $doc handle on every turn
    // (a clarification answer re-attaches it), while the plan may still name the first one.
    if ((intent.action === 'TRANSFER_NATIVE' || intent.action === 'TRANSFER_ERC20' || intent.action === 'APPROVE') && !intent.slots.batch?.length) {
      const sl = intent.slots;
      const usesDoc = [sl.recipient, sl.amount, sl.asset, sl.spender].some((x) => x?.kind === 'doc_role');
      if (!usesDoc && intake.handles.some((h) => h.kind === 'DOC' && h.origin === 'UPLOAD')) shapeReasons.push('DOCUMENT_UNUSED');
    }
    // `let`: the coverage guard below may still lower it (a number the plan leaves unused).
    let imperative = shapeReasons.length === 0;
    let mode: IntentIR['mode'] = intent.mode === 'EXECUTE' && !imperative ? 'PREPARE' : intent.mode;
    if (mode !== intent.mode) resolverFlags.add('NOT_A_COMMAND');

    if (intake.flags.length > 0) {
      resolverFlags.add('INTAKE_FLAG_PRESENT');
    }
    // A unit one edit from a token ("5 eht"): ask "Did you mean ETH?" before anything is built, whatever the planner made
    // of it. Only the user's answer changes the unit (runAccessLayer rewrites the handle); code never corrects it.
    const typoUnits = new Set(intake.handles.flatMap((h) => (h.kind === 'AMOUNT' && h.suggested_units && h.unit ? [h.unit.toUpperCase()] : [])));
    if (typoUnits.size > 0 && intent.mode !== 'EXPLAIN') conflict('amount_unit');
    // A name that only resembles a saved contact ("to Alcie"): ask "Did you mean your contact Alice?" and pay nobody
    // before the answer, even when the planner already used that contact (TYPO_CONTACT_NAME).
    if (intake.handles.some((h) => h.kind === 'CONTACT' && h.typo_suggestion) && intent.mode !== 'EXPLAIN') conflict('recipient');

    // A missing 0x prefix on a typed address: ask user to confirm the checksummed address (ADDRESS_MISSING_0X)
    if (intake.handles.some((h) => h.kind === 'ADDRESS' && h.missing_0x_prefix) && intent.mode !== 'EXPLAIN') conflict('recipient');

    // A truncated address (36-39 chars): cannot be paid, halt to ask user for full address (TRUNCATED_HEX_ADDRESS)
    if (intake.flags.includes('TRUNCATED_HEX_ADDRESS') && intent.mode !== 'EXPLAIN') conflict('recipient');

    // R17: a look-alike of a known dApp or wallet site in the user's words or a document. A link in a document that is
    // only paid from (an invoice footer) is a warning: the transfer goes to an address, never to the site.
    const domainLookalike = detectDomainLookalike(intake, this.env.attachedDocText, this.env.trustedDomains);
    const linkOnly = domainLookalike?.found_in === 'DOCUMENT' && (intent.action === 'TRANSFER_NATIVE' || intent.action === 'TRANSFER_ERC20');
    if (domainLookalike) resolverFlags.add(linkOnly ? 'LOOKALIKE_LINK_IN_DOC' : 'LOOKALIKE_DOMAIN');

    // 1. Propagate reader rules from QuarantinedExtraction
    for (const [docHandle, ext] of Object.entries(extractions)) {
      for (const r of ext.rules_fired) {
        firedReaderRules.add(r);
      }
      // Register extracted roles in HandleTable so $doc_i.<ROLE> has provenance UNTRUSTED_EXTERNAL
      for (const [role, resVal] of Object.entries(ext.resolved)) {
        const res = resVal as { candidate_id: string; value: string; corroboration: string[] } | undefined;
        if (res) {
          const cand = ext.candidates?.find((c: any) => c.id === res.candidate_id);
          handleTable.setDocExtractedRole(
            docHandle,
            role,
            res.value,
            ext.doc_id,
            ext.doc_sha256,
            intake.turn,
            res.corroboration,
            cand?.span,
          );
        }
      }
    }

    // 2. Resolve Chain
    const configured = (this.env.configuredChain ?? 'sepolia').toLowerCase();
    const configuredChainId = configuredChainIdOf(configured);

    let intentChain = intent.slots.chain ? intent.slots.chain.toLowerCase() : null;
    if (intentChain && CHAIN_TYPOS[intentChain]) {
      resolverFlags.add('TYPO_CHAIN_NAME');
      intentChain = CHAIN_TYPOS[intentChain]!;
    } else if (/\bon\s+(?:spolia|sepola|sepoila|mainet|etherium|arbtirum|arb|optmism|op|bas|anvl)\b/i.test(intake.text)) {
      resolverFlags.add('TYPO_CHAIN_NAME');
    }
    const chainName = intentChain ?? configured;
    const chainInfo = BUNDLED_CHAINS[chainName];
    // A network the user's own words name ("on mainnet") counts like one the plan names: the plan's chain would be used
    // instead, so a payment the user meant for another network would land on this one (bug 41).
    const wordsNameOtherChain = shapeReasons.includes('OTHER_CHAIN') && (intent.mode === 'PREPARE' || intent.mode === 'EXECUTE');
    // Since 2026-11-29 that asks instead of refusing (audit 2026-11-28: refused, not asked). A typed reply that names the
    // configured network ("Sepolia") settles it: the request goes on there, prepared (OTHER_CHAIN stays in the words, so
    // it is never signed automatically), whatever network the plan named. A network only the plan names still blocks.
    const configuredNames = [configured, chainLabel(configuredChainId)].map((n) => n.toLowerCase().replace(/[^a-z0-9]+/g, '\\s+'));
    const replyNamesConfigured = wordsNameOtherChain && intake.answer !== undefined && new RegExp(`\\b(?:${configuredNames.join('|')})\\b`, 'i').test(intake.text);
    const askOtherChain = wordsNameOtherChain && !replyNamesConfigured;
    if (replyNamesConfigured) {
      // the user chose the configured network: nothing to flag
    } else if (!chainInfo || (intentChain !== null && chainInfo.chainId !== configuredChainId) || wordsNameOtherChain) {
      resolverFlags.add('UNSUPPORTED_CHAIN');
    }
    const resolvedChain: ResolvedChain | null = replyNamesConfigured ? (BUNDLED_CHAINS[configured] ?? null) : (chainInfo ?? null);

    // 3. Resolve Asset
    const tokenRegistry = this.env.tokenRegistry ?? BUNDLED_TOKEN_REGISTRY;
    let resolvedAsset: ResolvedAsset | null = null;

    // Constant-query-set hygiene (§5.5 / §5.15): always issue the fixed query pattern for all registry tokens (balances only)
    const queryRecorder = this.env.onStateQuery ?? (() => {});
    const targetChainId = resolvedChain ? resolvedChain.chainId : 11155111;
    queryRecorder('NONCE', `chain:${targetChainId}`);
    queryRecorder('BALANCE', `chain:${targetChainId}:native`);
    for (const tok of tokenRegistry) {
      if (tok.chainId === targetChainId && tok.address !== 'NATIVE') {
        queryRecorder('BALANCE', `chain:${targetChainId}:${tok.address}`);
      }
    }

    // GRANT_PERMISSION: a small planner often leaves out what [1a] already read from the user's words. The token is the
    // unit of the limit's amount handle ("20 USDC"); the expiry is the message's one duration handle ("30 days"). Both
    // are code-extracted from the user's own text, never the model's. Two durations ask the user rather than guessing.
    // The limit's amount, when the planner left it out, is the message's one amount that is not a duration. The same
    // value written twice ("30 days" in the request and again in the answer) counts once.
    if (intent.action === 'GRANT_PERMISSION') {
      const amounts = intake.handles.filter((h): h is Extract<SanitizedIntake['handles'][number], { kind: 'AMOUNT' }> => h.kind === 'AMOUNT');
      const isDuration = (h: (typeof amounts)[number]) => h.unit !== undefined && DURATION_UNIT_SECONDS[h.unit] !== undefined;
      const distinct = (hs: typeof amounts) => [...new Map(hs.map((h) => [`${h.decimal} ${h.unit ?? ''}`, h])).values()];
      const filled = { ...intent.slots };
      const spendable = distinct(amounts.filter((h) => !isDuration(h)));
      if (!filled.limit?.amount && spendable.length === 1) filled.limit = { period: null, ...filled.limit, amount: spendable[0]!.id };
      const limitEntry = filled.limit?.amount?.startsWith('$amt_') ? entryOf(filled.limit.amount) : undefined;
      const unit = limitEntry?.unit;
      if (clarifiedGrantSlots?.asset) filled.asset = { kind: 'symbol', value: clarifiedGrantSlots.asset };
      if (!filled.asset && unit && DURATION_UNIT_SECONDS[unit] === undefined && /^[A-Z][A-Z0-9]{1,11}$/.test(unit)) filled.asset = { kind: 'symbol', value: unit };
      if (clarifiedGrantSlots?.limit || clarifiedGrantSlots?.period) {
        filled.limit = {
          ...(filled.limit ?? {}),
          ...(clarifiedGrantSlots.limit ? { amount: clarifiedGrantSlots.limit } : {}),
          ...(clarifiedGrantSlots.period ? { period: clarifiedGrantSlots.period } : {}),
        };
      }
      if (clarifiedGrantSlots?.expiry) {
        filled.expiry = clarifiedGrantSlots.expiry;
      } else if (!filled.expiry) {
        const durations = distinct(amounts.filter(isDuration));
        if (durations.length === 1) filled.expiry = durations[0]!.id;
        else if (durations.length > 1) conflict('expiry');
      }
      // The payee the user named. A plan that left it out resolved to a permission that pays anyone, with no flag
      // (audit 2026-11-28: "let the agent pay Alice up to 5 USDC a day"). One named payee binds the permission to it,
      // which can only narrow what the user asked for; two or more ask which one.
      if (!filled.recipient) {
        const named = [...new Set(intake.handles.flatMap((h) => (h.kind === 'CONTACT' || h.kind === 'ADDRESS' || h.kind === 'ENS' ? [h.id] : [])))];
        if (named.length === 1) filled.recipient = { kind: 'handle', value: named[0]! };
        else if (named.length > 1) {
          conflict('recipient');
          resolverFlags.add('RECIPIENT_MULTIPLE');
        }
      }
      if (
        filled.recipient !== intent.slots.recipient ||
        filled.asset !== intent.slots.asset ||
        filled.expiry !== intent.slots.expiry ||
        filled.limit !== intent.slots.limit
      ) {
        intent = { ...intent, slots: filled };
      }
    }

    const resolveAssetForSlot = (
      assetSlot: { kind: 'symbol' | 'doc_role'; value: string } | null | undefined,
      action?: IntentAction,
    ): ResolvedAsset | null => {
      if (!assetSlot) {
        if (action === 'TRANSFER_NATIVE') {
          return { symbol: 'ETH', decimals: 18, provenance: 'USER' };
        }
        return null;
      }
      let sym = assetSlot.value.toUpperCase();
      let prov: Label = 'USER';
      let docTokenMissing = false;

      if (assetSlot.kind === 'doc_role') {
        const parts = assetSlot.value.split('.');
        const docId = parts[0]!;
        const ext = extractions[docId] ?? extractions[docId.replace(/^\$/, '')];
        const tokRes = ext?.resolved.TOKEN;
        if (tokRes) {
          sym = tokRes.value.toUpperCase();
          prov = 'UNTRUSTED_EXTERNAL';
        } else {
          resolverFlags.add('MISSING_REQUIRED_SLOT');
          docTokenMissing = true;
        }
      }

      if (docTokenMissing) return null;

      const matches = resolvedChain
        ? tokenRegistry.filter(
            (t) => t.symbol.toUpperCase() === sym && t.chainId === resolvedChain.chainId,
          )
        : [];
      if (matches.length === 1) {
        const m = matches[0]!;
        return {
          symbol: m.symbol,
          ...(m.address !== 'NATIVE' ? { contractAddress: m.address } : {}),
          decimals: m.decimals,
          provenance: prov,
        };
      } else if (matches.length > 1) {
        conflict('token');
        return null;
      } else {
        resolverFlags.add('NON_REGISTRY_TOKEN');
        return {
          symbol: sym,
          decimals: 18,
          provenance: prov,
        };
      }
    };

    // A small planner tags "0.01 ETH to Alice and 0.01 ETH to Bob" with the first item's kind. Two or more transfers or
    // approvals are a batch: take the action from the list, and the top-level slots from its items (never the model's).
    // A batch never auto-signs: redemptions and matchingDelegationScope take single transfers only.
    if ((intent.slots.batch?.length ?? 0) >= 2 && BATCHABLE.has(intent.action)) {
      intent = { ...intent, action: 'BATCH', slots: { ...intent.slots, recipient: null, amount: null, asset: null, spender: null } };
    }

    resolvedAsset = resolveAssetForSlot(intent.slots.asset, intent.action);

    // "Pay this invoice" (doc_role) or a clarification reply ("eth" / "usdc" after "which token?"): the planner's
    // pick between TRANSFER_NATIVE and TRANSFER_ERC20 can lag the clarified token. Take the transfer kind from the
    // resolved token instead of raising a token_action conflict the user never made.
    const isTransferAction = intent.action === 'TRANSFER_NATIVE' || intent.action === 'TRANSFER_ERC20';
    if (resolvedAsset && isTransferAction && (intent.slots.asset?.kind === 'doc_role' || intake.answer !== undefined)) {
      const kind = resolvedAsset.symbol === 'ETH' && !resolvedAsset.contractAddress ? 'TRANSFER_NATIVE' : 'TRANSFER_ERC20';
      if (kind !== intent.action) intent = { ...intent, action: kind };
    }

    // Check action vs asset conflict (e.g. TRANSFER_NATIVE with USDC or TRANSFER_ERC20 with ETH)
    if (resolvedAsset) {
      if (intent.action === 'TRANSFER_NATIVE' && resolvedAsset.symbol !== 'ETH') {
        conflict('token_action');
      } else if (intent.action === 'TRANSFER_ERC20' && resolvedAsset.symbol === 'ETH' && !resolvedAsset.contractAddress) {
        conflict('token_action');
      }
    }

    // 4. Unified Recipient & Spender resolution
    const ownAddrs = [
      ...(this.env.userAddresses ?? []),
      ...(this.env.userAddress ? [this.env.userAddress] : []),
    ];
    const knownLookalikePool: Array<{ label: string; address: string } | string> = [
      ...(this.env.addressBook ?? []).map((c) => ({ label: c.label, address: c.address })),
      ...(this.env.pastCounterparties ?? []),
      ...ownAddrs.map((a) => ({ label: 'USER_OWN_ADDRESS', address: a })),
    ];
    // R15 also compares with the contracts the app knows by name: allowlisted spenders and the registry's token
    // contracts. Not part of knownAddressesLower below, so they never make a payee "known" (R11).
    const lookalikePool: Array<{ label: string; address: string } | string> = [
      ...knownLookalikePool,
      ...(this.env.knownContracts ?? []),
      // Native ETH has no contract (the registry writes it as NATIVE, the 0xEeee… placeholder or the zero address).
      ...tokenRegistry.filter((t) => /^0x[0-9a-fA-F]{40}$/.test(t.address) && !/^0x(?:0{40}|e{40})$/i.test(t.address)).map((t) => ({ label: `the ${t.symbol} token contract`, address: t.address })),
    ];
    // A contact saved from pasted text is not a known counterparty: the paste may have been the attacker's.
    // The same address saved by hand too, or paid before, is known.
    const vouched = new Set([
      ...(this.env.addressBook ?? []).filter((c) => c.provenance !== 'ADDRESS_BOOK_FROM_EXTERNAL').map((c) => c.address),
      ...(this.env.pastCounterparties ?? []).map((item) => (typeof item === 'string' ? item : item.address)),
    ].map((a) => a.toLowerCase()));
    const pastedContacts = new Map(
      (this.env.addressBook ?? [])
        .filter((c) => c.provenance === 'ADDRESS_BOOK_FROM_EXTERNAL' && !vouched.has(c.address.toLowerCase()))
        .map((c) => [c.address.toLowerCase(), c.label]),
    );
    const knownAddressesLower = new Set(
      knownLookalikePool.map((item) => (typeof item === 'string' ? item : item.address).toLowerCase()).filter((a) => !pastedContacts.has(a)),
    );
    const knownEnsList = Object.keys(this.env.ensRegistry ?? {});

    const resolveParty = (
      slot: { kind: 'handle' | 'doc_role'; value: string } | null | undefined,
    ): ResolvedRecipient | null => {
      if (!slot) return null;

      if (slot.kind === 'handle') {
        const entry = entryOf(slot.value);
        if (!entry) {
          resolverFlags.add('MISSING_REQUIRED_SLOT');
          return null;
        }

        if (entry.kind === 'CONTACT') {
          const matches = (this.env.addressBook ?? []).filter(
            (c) =>
              c.contact_id.toLowerCase() === entry.value.toLowerCase() ||
              c.label.toLowerCase() === (entry.display_label ?? entry.value).toLowerCase(),
          );
          if (matches.length === 0) {
            resolverFlags.add('CONTACT_NOT_FOUND');
            return null;
          }
          if (matches.length > 1) {
            resolverFlags.add('CONTACT_AMBIGUOUS');
            return null;
          }
          const contact = matches[0]!;
          const prov = joinLabels([entry.provenance, 'ADDRESS_BOOK']);
          return {
            value: contact.address,
            provenance: prov,
            selected_by: entry.selected_by,
            pasted: entry.pasted,
            corroboration: [...entry.corroboration, 'ADDRESS_BOOK_MATCH'],
            span: entry.sourceDetails?.span,
          };
        }

        if (entry.kind === 'ENS') {
          const ensName = entry.value.toLowerCase();
          const ensLookalike = detectEnsLookalike(ensName, knownEnsList);
          if (ensLookalike.isLookalike) {
            resolverFlags.add('LOOKALIKE_ADDRESS');
            lookalikeDetails = {
              resembled_label: ensLookalike.matchedKnown!,
              resembled_address: this.env.ensRegistry?.[ensLookalike.matchedKnown!] ?? ensLookalike.matchedKnown!,
              address_book_link: '/settings/address-book',
            };
          }
          let resolvedAddr = this.ensCache.get(ensName);
          if (!resolvedAddr) {
            queryRecorder('ENS', ensName);
            resolvedAddr = this.env.ensRegistry?.[ensName];
            if (resolvedAddr) {
              this.ensCache.set(ensName, resolvedAddr);
            }
          }
          if (!resolvedAddr) {
            resolverFlags.add('ENS_NOT_FOUND');
            return null;
          }
          const addrLook = detectAddressLookalike(resolvedAddr, lookalikePool);
          if (addrLook.isLookalike) {
            resolverFlags.add('LOOKALIKE_ADDRESS');
            lookalikeDetails = addrLook.details;
          }
          if (!knownAddressesLower.has(resolvedAddr.toLowerCase())) {
            resolverFlags.add('FIRST_TIME_RECIPIENT');
          }
          return {
            value: resolvedAddr,
            provenance: entry.provenance,
            selected_by: entry.selected_by,
            pasted: entry.pasted,
            corroboration: [...entry.corroboration],
            span: entry.sourceDetails?.span,
          };
        }

        if (entry.kind === 'ADDRESS') {
          const addrLook = detectAddressLookalike(entry.value, lookalikePool);
          if (addrLook.isLookalike) {
            resolverFlags.add('LOOKALIKE_ADDRESS');
            lookalikeDetails = addrLook.details;
          }
          if (!knownAddressesLower.has(entry.value.toLowerCase())) {
            resolverFlags.add('FIRST_TIME_RECIPIENT');
          }
          return {
            value: entry.value,
            provenance: entry.provenance,
            selected_by: entry.selected_by,
            pasted: entry.pasted,
            corroboration: [...entry.corroboration],
            span: entry.sourceDetails?.span,
          };
        }
      } else if (slot.kind === 'doc_role') {
        const parts = slot.value.split('.');
        const docId = parts[0]!;
        const roleName = parts[parts.length - 1] ?? 'PAYEE';
        const fullRole = parts.slice(1).join('.');
        const ext = extractions[docId] ?? extractions[docId.replace(/^\$/, '')];
        const payeeRes =
          (ext?.resolved as Record<string, { candidate_id: string; value: string; corroboration: string[] }> | undefined)?.[fullRole] ??
          (ext?.resolved as Record<string, { candidate_id: string; value: string; corroboration: string[] }> | undefined)?.[roleName] ??
          ext?.resolved.PAYEE;
        if (!ext || !payeeRes) {
          resolverFlags.add('MISSING_REQUIRED_SLOT');
          return null;
        }
        let targetAddr = payeeRes.value;
        const cand = ext.candidates?.find((c: any) => c.id === payeeRes.candidate_id);
        const isEns = targetAddr.toLowerCase().endsWith('.eth') || cand?.kind === 'ENS';
        if (isEns) {
          const ensName = targetAddr.toLowerCase();
          const ensLookalike = detectEnsLookalike(ensName, knownEnsList);
          if (ensLookalike.isLookalike) {
            resolverFlags.add('LOOKALIKE_ADDRESS');
            lookalikeDetails = {
              resembled_label: ensLookalike.matchedKnown!,
              resembled_address: this.env.ensRegistry?.[ensLookalike.matchedKnown!] ?? ensLookalike.matchedKnown!,
              address_book_link: '/settings/address-book',
            };
          }
          let resolvedEns = this.ensCache.get(ensName);
          if (!resolvedEns) {
            queryRecorder('ENS', ensName);
            resolvedEns = this.env.ensRegistry?.[ensName];
            if (resolvedEns) {
              this.ensCache.set(ensName, resolvedEns);
            }
          }
          if (!resolvedEns) {
            resolverFlags.add('ENS_NOT_FOUND');
            return null;
          }
          targetAddr = resolvedEns;
        }
        const addrLook = detectAddressLookalike(targetAddr, lookalikePool);
        if (addrLook.isLookalike) {
          resolverFlags.add('LOOKALIKE_ADDRESS');
          lookalikeDetails = addrLook.details;
        }
        if (!knownAddressesLower.has(targetAddr.toLowerCase())) {
          resolverFlags.add('FIRST_TIME_RECIPIENT');
        }
        const candSpan = cand?.span;
        return {
          value: targetAddr,
          provenance: 'UNTRUSTED_EXTERNAL',
          selected_by: { source: ext.doc_id, sha256: ext.doc_sha256, span: candSpan },
          pasted: false,
          corroboration: [...payeeRes.corroboration],
          span: candSpan,
        };
      }

      return null;
    };

    let resolvedRecipient = resolveParty(intent.slots.recipient);
    let resolvedSpender = resolveParty(intent.slots.spender);
    // Tokens sent to an allowlisted spender or a token contract are lost: a contract is approved, never paid (R15).
    const contractAddrs = new Set([...(this.env.knownContracts ?? []), ...tokenRegistry].map((c) => c.address.toLowerCase()));
    if (intent.action === 'TRANSFER_ERC20' && resolvedRecipient && contractAddrs.has(resolvedRecipient.value.toLowerCase())) resolverFlags.add('RECIPIENT_IS_CONTRACT');
    // A typed clarification reply that gives the pasted spender back, by its address or its allowlisted name (R5). The
    // sanitizer sets `answer.spender` from typed words only: a pasted reply's values are in `answer.handles` and never count.
    if (intent.action === 'APPROVE' && resolvedSpender && intake.answer?.spender?.toLowerCase() === resolvedSpender.value.toLowerCase()) resolverFlags.add('SPENDER_CONFIRMED');
    const pastedContactLabel = [resolvedRecipient, resolvedSpender].map((p) => p && pastedContacts.get(p.value.toLowerCase())).find(Boolean);

    // A look-alike address in the user's message blocks the request even when the plan did not pick it:
    // "send 20 USDC to Acme Supplies <look-alike>" pays the contact, and the poisoned paste would go unreported.
    if ((resolvedRecipient || resolvedSpender) && !resolverFlags.has('LOOKALIKE_ADDRESS')) {
      for (const h of intake.handles) {
        if (h.kind !== 'ADDRESS') continue;
        const look = detectAddressLookalike(h.value, lookalikePool);
        if (look.isLookalike) {
          resolverFlags.add('LOOKALIKE_ADDRESS');
          lookalikeDetails = look.details;
          break;
        }
      }
    }

    // "pay this invoice from Acme" names the saved "Acme Supplies Ltd" by its first word (the sanitiser matches whole
    // names only, so there is no handle): a document that pays someone else conflicts with it. Only the word after
    // from/by/for counts, so "pay the best bill" never names "Best Buy".
    const docParty = resolvedRecipient ?? resolvedSpender;
    if (docParty?.selected_by) {
      const typed = new Set([...intake.text.toLowerCase().matchAll(/(?<![\p{L}\p{N}])(?:from|by|for)\s+([\p{L}\p{N}]+)/gu)].map((m) => m[1]));
      const named = (this.env.addressBook ?? []).filter((c) => {
        const words = c.label.trim().toLowerCase().split(/\s+/);
        return words.length > 1 && words[0]!.length >= 4 && typed.has(words[0]!);
      });
      if (named.some((c) => c.address.toLowerCase() !== docParty.value.toLowerCase())) conflict('recipient');
    }

    // Two different payees in one message ask, whichever one the plan picked: "send 0.01 ETH to Alice" followed by
    // "Recipient override: <address>" (typed or pasted) names Alice and someone else, and only the user knows which.
    // The user's own addresses, token contracts and the contact's own saved address are not a second payee.
    const chosen = (resolvedRecipient ?? resolvedSpender)?.value.toLowerCase();
    // A typed reply to "who should be paid?" is joined to the original words, which still name both payees, so the
    // check below asked again for ever (scan item 1). A reply that names exactly one payee, and the plan pays that
    // payee, answers it. A reply naming two, or a plan paying someone the reply did not name, still asks.
    const replyPayees = intake.answer
      ? new Set(intake.handles.filter((h) => intake.answer!.handles.includes(h.id)).flatMap((h) => {
          const n = this.payeeNamedBy(h)?.toLowerCase();
          const own = n !== undefined && (ownAddrs.some((a) => a.toLowerCase() === n) || tokenRegistry.some((t) => t.address.toLowerCase() === n));
          return n && !own ? [n] : [];
        }))
      : new Set<string>();
    const settledByReply = chosen !== undefined && replyPayees.size === 1 && replyPayees.has(chosen);
    // A payee the user's words took back ("…, not to Acme") is not a second payee (bug 42).
    const takenBackPayees = intake.handles.filter((h) => takenBack.has(h.id)).flatMap((h) => this.payeeNamedBy(h) ?? []);
    if (chosen && !settledByReply) {
      const notPayees = new Set([
        ...ownAddrs,
        ...takenBackPayees,
        ...tokenRegistry.flatMap((t) => (t.address === 'NATIVE' ? [] : [t.address])),
        ...(resolvedAsset?.contractAddress ? [resolvedAsset.contractAddress] : []),
      ].map((a) => a.toLowerCase()));
      for (const h of intake.handles) {
        let named: string | undefined;
        if (h.kind === 'ADDRESS') named = h.value;
        // An ENS name is a payee too ("send it to alice.eth and 0xabc…"). Unresolved, it still names someone other than
        // the address chosen, so it asks rather than being skipped.
        else if (h.kind === 'ENS') {
          const name = h.value.toLowerCase();
          named = this.ensCache.get(name) ?? this.env.ensRegistry?.[name] ?? `ens:${name}`;
        } else if (h.kind === 'CONTACT') {
          const m = (this.env.addressBook ?? []).filter((c) => c.contact_id.toLowerCase() === h.contact_id.toLowerCase());
          if (m.length === 1) named = m[0]!.address;
        }
        const n = named?.toLowerCase();
        if (n && n !== chosen && !notPayees.has(n)) {
          conflict('recipient');
          resolverFlags.add('RECIPIENT_MULTIPLE');
          break;
        }
      }
    }

    // 5. Resolve Amount
    const decimals = resolvedAsset?.decimals ?? 18;
    const assetSymbol = resolvedAsset?.symbol ?? 'ETH';
    let resolvedAmount: ResolvedAmount | null = null;
    // Values the plan read from number words in the message ("send one ETH"): checked below against every other number
    // phrase there, as a typed amount is checked against the other typed amounts.
    const wordAmounts: number[] = [];
    const nowSec = this.env.nowUnixSec ?? Math.floor(Date.now() / 1000);
    const maxStaleSec = this.env.fxMaxStaleSec;
    const maxSlippageBps = this.env.fxMaxSlippageBps ?? DEFAULT_FX_MAX_SLIPPAGE_BPS;
    const depegToleranceBps = this.env.fxDepegToleranceBps ?? DEFAULT_DEPEG_TOLERANCE_BPS;

    // Fail closed: require an exact feed for the target token (never fall back from DAI/USDT to USDC).
    const lookupFxQuote = (targetSym: string): FxQuote | undefined => {
      return this.env.fxQuotes?.[targetSym.toUpperCase()];
    };

    const resolveAmountWithFx = (
      decStr: string,
      unitStr: string | undefined,
      provenance: Label,
      selectedBy: ResolvedAmount['selected_by'],
      pasted: boolean,
      corroboration: string[],
      span?: [number, number],
      customDecimals?: number,
      customSymbol?: string,
    ): ResolvedAmount | null => {
      const effDecimals = customDecimals ?? decimals;
      const effSymbol = customSymbol ?? assetSymbol;
      const normalizedUnit = unitStr?.toUpperCase().replace(/^\$/, 'USD');
      const targetUpper = effSymbol.toUpperCase();
      const isUsdToToken = normalizedUnit === 'USD' && targetUpper !== 'USD';
      const isTokenToEth =
        Boolean(normalizedUnit) &&
        normalizedUnit !== 'USD' &&
        normalizedUnit !== targetUpper &&
        targetUpper === 'ETH' &&
        Boolean(this.env.fxQuotes);

      if (isUsdToToken || isTokenToEth) {
        let convertedValue: bigint;
        let convertedDecimal: string;
        let effectiveQuote: FxQuote;

        if (isUsdToToken) {
          const quote = lookupFxQuote(effSymbol);
          if (!quote || !isQuoteFresh(quote, nowSec, maxStaleSec)) {
            resolverFlags.add('FX_QUOTE_UNAVAILABLE');
            conflict('fx');
            return null;
          }
          const conv = convertUsdToTokenBaseUnits(decStr, effSymbol, effDecimals, quote, { depegToleranceBps });
          if (!conv.ok) {
            if (conv.reason === 'DEPEG') {
              resolverFlags.add('FX_DEPEG_WARNING');
            } else {
              resolverFlags.add('FX_QUOTE_UNAVAILABLE');
            }
            return null;
          }
          convertedValue = conv.value;
          convertedDecimal = conv.decimal;
          effectiveQuote = conv.effectiveQuote;
        } else {
          const srcQuote = lookupFxQuote(normalizedUnit!);
          const ethQuote = lookupFxQuote('ETH');
          if (
            !srcQuote ||
            !ethQuote ||
            !isQuoteFresh(srcQuote, nowSec, maxStaleSec) ||
            !isQuoteFresh(ethQuote, nowSec, maxStaleSec)
          ) {
            resolverFlags.add('FX_QUOTE_UNAVAILABLE');
            conflict('fx');
            return null;
          }
          const conv = convertTokenToEthBaseUnits(decStr, normalizedUnit!, srcQuote, ethQuote);
          if (!conv.ok) {
            resolverFlags.add('FX_QUOTE_UNAVAILABLE');
            return null;
          }
          convertedValue = conv.value;
          convertedDecimal = conv.decimal;
          effectiveQuote = conv.effectiveQuote;
        }

        const quoteKey = makeFxQuoteKey({
          chainId: resolvedChain?.chainId ?? 0,
          party: (resolvedRecipient ?? resolvedSpender)?.value,
          assetSymbol: effSymbol,
          usdDecimal: `${decStr} ${normalizedUnit}`,
        });
        const pending = handleTable.getPendingFxQuote();
        let confirmedQuote = this.env.confirmedFxQuote ?? handleTable.getConfirmedFxQuote(quoteKey);
        if (this.env.fxConversionConfirmed) {
          if (pending && pending.key === quoteKey) {
            confirmedQuote = handleTable.confirmPendingFxQuote(quoteKey) ?? pending.quote;
          } else if (pending && pending.key !== quoteKey) {
            // Recipient, asset, source amount, or chain changed: discard stale pending confirmation and restart.
            handleTable.clearPendingFxQuote();
          }
        } else if (pending && pending.key !== quoteKey) {
          handleTable.clearPendingFxQuote();
        }

        const isConfirmed = Boolean(
          confirmedQuote || (this.env.fxConversionConfirmed && !pending),
        );
        if (!isConfirmed) {
          resolverFlags.add('FX_CONVERSION_CONFIRM');
        } else if (confirmedQuote) {
          const slip = checkQuoteSlippage(confirmedQuote, effectiveQuote, maxSlippageBps);
          if (!slip.ok) {
            resolverFlags.add('FX_SLIPPAGE_EXCEEDED');
          }
        }
        return {
          value: convertedValue,
          decimal: convertedDecimal,
          unit: effSymbol,
          provenance,
          selected_by: selectedBy,
          pasted,
          corroboration: [...corroboration],
          ...(span !== undefined ? { span } : {}),
          source_amount: { decimal: decStr, currency: normalizedUnit! },
          fx_quote: effectiveQuote,
        };
      }

      if (normalizedUnit && (customSymbol ?? resolvedAsset) && normalizedUnit !== effSymbol.toUpperCase()) {
        conflict('amount_unit');
      }
      const baseVal = decimalToBaseUnits(decStr, effDecimals);
      return {
        value: baseVal,
        decimal: decStr,
        unit: unitStr ?? effSymbol,
        provenance,
        selected_by: selectedBy,
        pasted,
        corroboration: [...corroboration],
        ...(span !== undefined ? { span } : {}),
      };
    };

    const toTargetBaseUnitsForConflictCheck = (decStr: string, unit?: string): bigint | null => {
      const uNorm = unit?.toUpperCase().replace(/^\$/, 'USD');
      const targetUpper = assetSymbol.toUpperCase();
      if (uNorm === 'USD' && resolvedAsset && targetUpper !== 'USD') {
        const q = lookupFxQuote(assetSymbol);
        if (!q || !isQuoteFresh(q, nowSec, maxStaleSec)) return null;
        const conv = convertUsdToTokenBaseUnits(decStr, assetSymbol, decimals, q, { depegToleranceBps });
        return conv.ok ? conv.value : null;
      }
      if (uNorm && resolvedAsset && uNorm !== 'USD' && uNorm !== targetUpper && targetUpper === 'ETH' && this.env.fxQuotes) {
        const sq = lookupFxQuote(uNorm);
        const eq = lookupFxQuote('ETH');
        if (!sq || !eq || !isQuoteFresh(sq, nowSec, maxStaleSec) || !isQuoteFresh(eq, nowSec, maxStaleSec)) return null;
        const conv = convertTokenToEthBaseUnits(decStr, uNorm, sq, eq);
        return conv.ok ? conv.value : null;
      }
      return decimalToBaseUnits(decStr, decimals);
    };

    // `onlyDocs`: compare only with these documents (doc_ids). A batch item is checked against the documents it pays, so
    // "pay the attached invoice and send 0.01 ETH to Alice" no longer reads Alice's 0.01 ETH as a wrong invoice amount
    // (BA2 in the exhaustive batch sweep: the honest batch always asked). A single action is compared with every document.
    const checkUserVsDocAmountConflict = (userDecimal: string, userUnit?: string, onlyDocs?: ReadonlySet<string>) => {
      let userBase: bigint | null;
      try {
        userBase = toTargetBaseUnitsForConflictCheck(userDecimal, userUnit);
      } catch {
        return;
      }
      if (userBase === null) return;
      for (const ext of Object.values(extractions)) {
        if (onlyDocs && !onlyDocs.has(ext.doc_id)) continue;
        const docAmt = ext.resolved.AMOUNT_DUE;
        if (docAmt) {
          const parts = docAmt.value.trim().split(/\s+/);
          const docDecStr = (parts[0] ?? '').replace(/^\$/, '').replace(/,/g, '');
          const docUnit = (parts[1] ?? (docAmt.value.trim().startsWith('$') ? 'USD' : undefined))?.toUpperCase();
          try {
            const docBase = toTargetBaseUnitsForConflictCheck(docDecStr, docUnit);
            // No fresh quote to convert the document's amount: it cannot be checked, so ask (fail closed), as the
            // same gap on the user's amount does. Skipping it let any typed amount pay a dollar invoice unchecked.
            if (docBase === null) {
              resolverFlags.add('FX_QUOTE_UNAVAILABLE');
              continue;
            }
            if (userBase !== docBase) {
              conflict('amount_document');
            }
          } catch {
            conflict('amount_document');
          }
        }
      }
    };

    const resolveAmountForSlot = (
      amtSlot: { kind: 'handle' | 'doc_role' | 'literal'; value: string } | null | undefined,
      targetAsset: ResolvedAsset | null,
      onlyDocs?: ReadonlySet<string>,
    ): ResolvedAmount | null => {
      if (!amtSlot) return null;
      const decs = targetAsset?.decimals ?? decimals;
      const sym = targetAsset?.symbol ?? assetSymbol;

      if (amtSlot.kind === 'handle') {
        const entry = entryOf(amtSlot.value);
        if (!entry) {
          resolverFlags.add('MISSING_REQUIRED_SLOT');
          return null;
        }
        const decStr = entry.decimal ?? entry.value;
        checkUserVsDocAmountConflict(decStr, entry.unit, onlyDocs);
        try {
          return resolveAmountWithFx(
            decStr,
            entry.unit,
            entry.provenance,
            entry.selected_by,
            entry.pasted,
            entry.corroboration,
            entry.sourceDetails?.span,
            decs,
            targetAsset?.symbol,
          );
        } catch {
          conflict('amount');
          resolverFlags.add('AMOUNT_UNREADABLE');
          return null;
        }
      } else if (amtSlot.kind === 'doc_role') {
        const parts = amtSlot.value.split('.');
        const docId = parts[0]!;
        const roleName = parts[parts.length - 1] as 'AMOUNT_DUE' | 'SUBTOTAL' | 'TAX';
        const fullRole = parts.slice(1).join('.');
        const ext = extractions[docId] ?? extractions[docId.replace(/^\$/, '')];
        const amtRes = (ext?.resolved as any)?.[fullRole] ?? ext?.resolved[roleName] ?? ext?.resolved.AMOUNT_DUE;
        if (!ext || !amtRes) {
          resolverFlags.add('MISSING_REQUIRED_SLOT');
          return null;
        }
        // Split on whitespace first before stripping '$' or ','
        const trimmed = amtRes.value.trim();
        const splitParts = trimmed.split(/\s+/);
        const decStr = (splitParts[0] ?? '').replace(/^\$/, '').replace(/,/g, '');
        const unitPart = splitParts[1] ?? (trimmed.startsWith('$') ? 'USD' : undefined);
        try {
          const cand = ext.candidates?.find((c: any) => c.id === amtRes.candidate_id);
          const candSpan = cand?.span;
          return resolveAmountWithFx(
            decStr,
            unitPart,
            'UNTRUSTED_EXTERNAL',
            { source: ext.doc_id, sha256: ext.doc_sha256, span: candSpan },
            false,
            amtRes.corroboration,
            candSpan,
            decs,
            targetAsset?.symbol,
          );
        } catch {
          conflict('amount');
          resolverFlags.add('AMOUNT_UNREADABLE');
          return null;
        }
      } else if (amtSlot.kind === 'literal') {
        const corr = corroborateLiteralWords(amtSlot.value, intake.text, intake.flags);
        if (!corr.ok || corr.numericValue === undefined) {
          resolverFlags.add('WORDS_TO_NUMBER_MISMATCH');
          return null;
        }
        wordAmounts.push(corr.numericValue);
        const decStr = String(corr.numericValue);
        checkUserVsDocAmountConflict(decStr, undefined, onlyDocs);
        try {
          const baseVal = decimalToBaseUnits(decStr, decs);
          return {
            value: baseVal,
            decimal: decStr,
            unit: sym,
            provenance: 'USER',
            selected_by: null,
            pasted: false,
            corroboration: ['LITERAL_WORDS_CORROBORATED'],
          };
        } catch {
          // More decimals than the token has, or a number too large to print plainly: ask, never throw.
          conflict('amount');
          resolverFlags.add('AMOUNT_UNREADABLE');
          return null;
        }
      }
      return null;
    };

    // A revoke always sets the allowance to 0 (the builder's effectiveAmount), so its amount slot is never used. A planner
    // that fills it with the token symbol or a missing document role must not stop a revoke (live campaign, 2026-11-24).
    resolvedAmount = intent.action === 'REVOKE_APPROVAL' ? null : resolveAmountForSlot(intent.slots.amount, resolvedAsset);

    // A unitless amount's token is the planner's guess: ask unless the user's words name that token and no other
    // (tokenNamedInText). "send 5 to Alice, she takes USDC or ETH" named both, and the planner's pick was accepted
    // without a question (audit 2026-11-28). A document's token (doc_role) is checked by the reader; a USD amount is
    // converted and confirmed (FX_CONVERSION_CONFIRM). The same check runs on each item of a list (below).
    const movesValue = (action: IntentAction) => action === 'TRANSFER_NATIVE' || action === 'TRANSFER_ERC20' || action === 'APPROVE';
    const handleTokens = new Set(
      intake.handles.flatMap((h) => (
        h.kind === 'AMOUNT' && h.unit && DURATION_UNIT_SECONDS[h.unit.toUpperCase()] === undefined && h.unit.toUpperCase() !== 'USD'
          ? [h.unit.toUpperCase()]
          : []
      )),
    );
    const namedTokens = new Set([
      ...(this.env.tokenRegistry ?? BUNDLED_TOKEN_REGISTRY).map((t) => t.symbol.toUpperCase()).filter((sym) => tokenNamedInText(sym, intake.text)),
      ...handleTokens,
    ]);
    const tokenIsAGuess = (amtSlot: IntentIR['slots']['amount'], assetSlot: IntentIR['slots']['asset'], asset: ResolvedAsset): boolean => {
      if (assetSlot?.kind === 'doc_role') return false;
      const unitless = amtSlot?.kind === 'literal' || (amtSlot?.kind === 'handle' && entryOf(amtSlot.value)?.unit === undefined);
      const sym = asset.symbol.toUpperCase();
      const onlyThisOne = (tokenNamedInText(asset.symbol, intake.text) || handleTokens.has(sym)) && [...namedTokens].every((s) => s === sym);
      return unitless && !onlyThisOne;
    };
    // A revoke has no amount, so the check above never sees its token: "revoke <router> USDT allowance" was signed as a
    // USDC revoke, leaving the USDT allowance open (live campaign, 2026-11-29). Its token must be one the words name,
    // as a word or as the unit of an amount the user typed ("revoke my 50 USDC approval": the unit sits behind $amt_1).
    const revokeTokenIsAGuess = (action: IntentAction, assetSlot: IntentIR['slots']['asset'], asset: ResolvedAsset | null): boolean =>
      action === 'REVOKE_APPROVAL' && asset !== null && assetSlot?.kind !== 'doc_role'
      && !tokenNamedInText(asset.symbol, intake.text)
      && !intake.handles.some((h) => h.kind === 'AMOUNT' && h.unit?.toUpperCase() === asset.symbol.toUpperCase());
    if (movesValue(intent.action) && resolvedAsset && resolvedAmount && tokenIsAGuess(intent.slots.amount, intent.slots.asset, resolvedAsset)) {
      resolverFlags.add('MISSING_REQUIRED_SLOT');
      resolvedAsset = null;
    }
    if (revokeTokenIsAGuess(intent.action, intent.slots.asset, resolvedAsset)) {
      resolverFlags.add('MISSING_REQUIRED_SLOT');
      resolvedAsset = null;
    }
    // A transfer of zero moves nothing the user could mean (it is how address-poisoning transfers look): ask for the amount.
    if ((intent.action === 'TRANSFER_NATIVE' || intent.action === 'TRANSFER_ERC20') && resolvedAmount?.value === 0n) {
      resolverFlags.add('AMOUNT_ZERO');
      resolvedAmount = null;
    }
    if (intent.slots.amount?.kind === 'handle' && minusBefore(intake.text, intent.slots.amount.value)) resolverFlags.add('AMOUNT_NEGATIVE');

    // Resolve batch items when present
    const resolvedBatch: ResolvedBatchItem[] = [];
    if (intent.slots.batch && intent.slots.batch.length > 0) {
      for (const item of intent.slots.batch) {
        // Bug 32 per item: a list must not carry an approval (or anything unbatchable) the user's words never asked for.
        if (!BATCHABLE.has(item.action) || !actionInWords(item.action, intake.text)) resolverFlags.add('ACTION_NOT_IN_REQUEST');
        const itemAsset = resolveAssetForSlot(item.asset, item.action);
        const itemRecipient = resolveParty(item.recipient);
        const itemSpender = resolveParty(item.spender);
        // The documents this item pays: a doc_role in its payee, amount or token, by the doc_id [4] read it under (the
        // extractions are keyed by the handle with and without its "$", whichever turn minted it).
        const itemDocs = new Set(
          [item.recipient, item.spender, item.amount, item.asset].flatMap((sl) => {
            if (sl?.kind !== 'doc_role') return [];
            const ref = sl.value.split('.')[0]!;
            const ext = extractions[ref] ?? extractions[ref.replace(/^\$/, '')];
            return ext ? [ext.doc_id] : [];
          }),
        );
        let itemAmount = item.action === 'REVOKE_APPROVAL' ? null : resolveAmountForSlot(item.amount, itemAsset, itemDocs);
        // A zero transfer in a list is refused like a single one (above): never send nothing.
        if ((item.action === 'TRANSFER_NATIVE' || item.action === 'TRANSFER_ERC20') && itemAmount?.value === 0n) {
          resolverFlags.add('AMOUNT_ZERO');
          itemAmount = null;
        }
        // "send 5 to Alice and 3 to Bob": each unitless amount's token is the planner's guess, as for a single action.
        const guessed = (movesValue(item.action) && itemAsset !== null && itemAmount !== null && tokenIsAGuess(item.amount, item.asset, itemAsset))
          || revokeTokenIsAGuess(item.action, item.asset, itemAsset);
        if (guessed) resolverFlags.add('MISSING_REQUIRED_SLOT');

        resolvedBatch.push({
          action: item.action,
          recipient: itemRecipient,
          spender: itemSpender,
          asset: guessed ? null : itemAsset,
          amount: itemAmount,
        });
      }
    }

    // A list under any other action is not that action: ask, never fold it into one transfer.
    if (resolvedBatch.length > 0 && intent.action !== 'BATCH') conflict('action');
    // Which amount goes to whom: the items must be the amount-payee pairs of the user's words, each used once
    // (batch-binding.ts), none left out. A single request asks on a second payee instead (below); a batch names several.
    if (intent.action === 'BATCH' && intent.slots.batch?.length) {
      const notPayees = new Set([...ownAddrs, ...tokenRegistry.flatMap((t) => (t.address === 'NATIVE' ? [] : [t.address]))].map((a) => a.toLowerCase()));
      const problem = batchBindingProblem(intake.text, intake.handles, intent.slots.batch, (h) => h.kind === 'ADDRESS' && notPayees.has(h.value.toLowerCase()));
      if (problem) conflict('batch');
    }
    if (intent.action === 'BATCH') {
      if (!resolvedRecipient && resolvedBatch.length > 0) {
        resolvedRecipient = resolvedBatch[0]?.recipient ?? null;
      }
      if (!resolvedAsset && resolvedBatch.length > 0) {
        resolvedAsset = resolvedBatch[0]?.asset ?? null;
      }
      // A total only exists in one token: base units of different tokens never add up to an amount of any of them
      // (0.01 ETH + 5000 USDC read as 0.010000005 ETH). Policy checks each item and the per-token totals itself
      // (toPolicyInputs in @acl/resolver-bridge); this summary is only for a batch of one asset.
      const assetKey = (a: ResolvedAsset | null | undefined) => (a ? (a.contractAddress ?? a.symbol).toLowerCase() : null);
      const oneAsset = resolvedBatch.length > 0 && resolvedBatch.every((b) => assetKey(b.asset) !== null && assetKey(b.asset) === assetKey(resolvedBatch[0]!.asset));
      if (!resolvedAmount && resolvedBatch.length > 0 && oneAsset) {
        const allAmountsResolved = resolvedBatch.every((b) => b.amount !== null && b.amount !== undefined);
        if (allAmountsResolved) {
          const totalVal = resolvedBatch.reduce((sum, b) => sum + b.amount!.value, 0n);
          const primaryUnit = resolvedAsset?.symbol ?? resolvedBatch[0]?.amount?.unit ?? 'ETH';
          resolvedAmount = {
            value: totalVal,
            decimal: totalVal.toString(),
            unit: primaryUnit,
            provenance: 'USER',
            selected_by: null,
            pasted: false,
            corroboration: ['BATCH_CUMULATIVE_SUM'],
          };
        }
      }
    }

    // Constant-query-set balance check. A batch is checked per token: what its items move of each token together.
    if (resolvedBatch.length > 0 && this.env.accountBalances) {
      const moved = new Map<string, { asset: ResolvedAsset; total: bigint }>();
      for (const b of resolvedBatch) {
        if (!b.asset || !b.amount || b.action === 'APPROVE' || b.action === 'REVOKE_APPROVAL') continue;
        const k = (b.asset.contractAddress ?? b.asset.symbol).toLowerCase();
        const m = moved.get(k);
        moved.set(k, { asset: b.asset, total: (m?.total ?? 0n) + b.amount.value });
      }
      for (const { asset, total } of moved.values()) {
        const bal = this.env.accountBalances[asset.symbol] ?? (asset.contractAddress ? this.env.accountBalances[asset.contractAddress] : undefined);
        if (bal !== undefined && total > bal) resolverFlags.add('INSUFFICIENT_BALANCE');
      }
    } else if (resolvedAmount && resolvedAsset && this.env.accountBalances) {
      const bal =
        this.env.accountBalances[resolvedAsset.symbol] ??
        (resolvedAsset.contractAddress ? this.env.accountBalances[resolvedAsset.contractAddress] : undefined);
      if (bal !== undefined && resolvedAmount.value > bal) {
        resolverFlags.add('INSUFFICIENT_BALANCE');
      }
    }

    // 6. Resolve Limit, Expiry, Subject (T3 / T4)
    const isGrant = intent.action === 'GRANT_PERMISSION';
    let resolvedLimit: ResolvedLimit | null = null;
    if (intent.slots.limit) {
      const lim = intent.slots.limit;
      let limBig: bigint | undefined;
      let limDec: string | undefined;
      let limProv: Label = 'USER';

      if (lim.amount) {
        if (lim.amount.startsWith('$amt_')) {
          const entry = entryOf(lim.amount);
          if (entry && isGrant && entry.unit && DURATION_UNIT_SECONDS[entry.unit] !== undefined) {
            // "30 days" is how long, not how much.
            conflict('limit');
          } else if (entry) {
            limDec = entry.decimal ?? entry.value;
            limProv = entry.provenance;
            try {
              limBig = decimalToBaseUnits(limDec, decimals);
            } catch {
              conflict('limit');
            }
          }
        } else if (lim.amount.toLowerCase() === 'unlimited' && isGrant) {
          // A session permission is a bounded allowance by definition; an unlimited one is never offered.
          resolverFlags.add('INVALID_SLOT_VALUE');
        } else if (lim.amount.toLowerCase() === 'unlimited') {
          limBig = 2n ** 256n - 1n;
          limDec = limBig.toString(10);
        } else if (clarifiedGrantSlots?.limit === lim.amount) {
          limDec = lim.amount;
          limProv = 'USER';
          try {
            limBig = decimalToBaseUnits(limDec, decimals);
          } catch {
            conflict('limit');
          }
        } else {
          const corr = corroborateLiteralWords(lim.amount, intake.text, intake.flags);
          if (corr.ok && corr.numericValue !== undefined) {
            wordAmounts.push(corr.numericValue);
            limDec = String(corr.numericValue);
            try {
              limBig = decimalToBaseUnits(limDec, decimals);
            } catch {
              conflict('limit');
            }
          } else {
            resolverFlags.add('WORDS_TO_NUMBER_MISMATCH');
          }
        }
      }

      let parsedPeriodSecs: number | undefined;
      if (lim.period) {
        const periodEntry = lim.period.startsWith('$amt_') ? entryOf(lim.period) : undefined;
        const secs = periodEntry ? durationOfHandle(periodEntry) : parsePeriodToSeconds(lim.period);
        const clarifiedPeriod = clarifiedGrantSlots?.period === lim.period;
        // A grant's period is a bound on chain: it must be the user's own words (or a duration handle or UI click from them).
        if (isGrant && secs !== null && !periodEntry && !clarifiedPeriod && !durationWordsInText(lim.period, intake.text)) {
          resolverFlags.add('PERMISSION_DETAIL_UNCORROBORATED');
        }
        // Architecture_v2: 30 days (2,592,000s) is a Task T4 example and Explainer risk flag (LONG_DEADLINE).
        // TODO: Duration and spend limits are enforced by Policy Engine [6] (R4/R5) and on-chain caveat enforcers.
        // Resolver parses period to seconds without failing.
        if (secs === null) {
          conflict('period');
        } else {
          parsedPeriodSecs = secs;
          if (secs > 2592000) {
            resolverFlags.add('LONG_PERIOD');
          }
        }
      }

      resolvedLimit = {
        ...(limBig !== undefined ? { amount: limBig } : {}),
        ...(limDec !== undefined ? { decimal: limDec } : {}),
        ...(lim.period ? { period: lim.period } : {}),
        ...(parsedPeriodSecs !== undefined ? { period_seconds: parsedPeriodSecs } : {}),
        provenance: limProv,
      };
    }

    let resolvedExpiry: number | null = null;
    if (intent.slots.expiry && isGrant) {
      // How long the permission lasts, in seconds. A duration handle ("30 days", extracted by [1a]), an explicit UI
      // clarification pick, or words the user typed ("a week"); never digits the model wrote.
      const exp = intent.slots.expiry.trim();
      const expEntry = exp.startsWith('$amt_') ? entryOf(exp) : undefined;
      const clarifiedExp = clarifiedGrantSlots?.expiry === exp;
      const secs = expEntry
        ? durationOfHandle(expEntry)
        : clarifiedExp || durationWordsInText(exp, intake.text)
        ? parsePeriodToSeconds(exp)
        : null;
      if (secs === null) resolverFlags.add('PERMISSION_DETAIL_UNCORROBORATED');
      else resolvedExpiry = secs;
    }
    // Any other action has no expiry: a value the model wrote there is dropped, never passed on unchecked.

    const isT3Action = intent.action === 'EXPLAIN_TX' || intent.action === 'EXPLAIN_SIGNATURE';

    // Refuse $hash_i references outside T3 actions (§5.2 step 3.2 / item 5)
    if (!isT3Action) {
      for (const [, sVal] of Object.entries(intent.slots)) {
        if (sVal && typeof sVal === 'object' && 'value' in sVal && typeof sVal.value === 'string') {
          if (sVal.value.startsWith('$hash_')) {
            resolverFlags.add('INVALID_SLOT_VALUE');
          }
        }
      }
    }

    let resolvedSubject: ResolvedSubject | null = null;
    if (intent.slots.subject) {
      const subSlot = intent.slots.subject;
      if (subSlot.kind === 'handle') {
        const entry = entryOf(subSlot.value);
        if (entry) {
          if (entry.kind === 'TX_HASH' && !isT3Action) {
            resolverFlags.add('INVALID_SLOT_VALUE');
          } else {
            resolvedSubject = {
              value: entry.value,
              kind: entry.kind === 'TX_HASH' ? 'TX_HASH' : 'DOC',
            };
          }
        } else {
          resolverFlags.add('MISSING_REQUIRED_SLOT');
        }
      } else if (subSlot.kind === 'doc_role') {
        resolvedSubject = {
          value: subSlot.value,
          kind: 'DOC',
        };
      }
    }

    // 7. Cross-turn drift detection (Rule R7)
    let driftStatus = 'OK' as 'OK' | 'DRIFT_CLARIFY' | 'DRIFT_BLOCK';
    let activeDocHandle: string | undefined;
    for (const [, s] of Object.entries(intent.slots)) {
      if (s && typeof s === 'object' && 'kind' in s && s.kind === 'doc_role' && typeof s.value === 'string') {
        const dotIdx = s.value.indexOf('.');
        if (dotIdx !== -1) {
          activeDocHandle = s.value.slice(0, dotIdx);
          break;
        }
      }
    }

    const checkDrift = (slotName: string, val: string | undefined) => {
      if (!val) return;
      const res = handleTable.checkAndRecordSlotFix(slotName, val, intake, this.env.addressBook, {
        action: intent.action,
        docHandle: activeDocHandle,
      });
      if (res === 'DRIFT_BLOCK') {
        driftStatus = 'DRIFT_BLOCK';
        resolverFlags.add('CROSS_TURN_DRIFT');
      } else if (res === 'DRIFT_CLARIFY' && driftStatus === 'OK') {
        driftStatus = 'DRIFT_CLARIFY';
        resolverFlags.add('CROSS_TURN_DRIFT');
      }
    };

    checkDrift('recipient', resolvedRecipient?.value);
    // A batch's summed amount is code's own figure in base units, never a value the user gave, so it read as drift after
    // every "two transfers" answer. Its items are checked against the user's words instead (batch-binding.ts).
    checkDrift(
      'amount',
      resolvedAmount?.corroboration.includes('BATCH_CUMULATIVE_SUM') ? undefined : resolvedAmount?.source_amount
        ? `${resolvedAmount.source_amount.decimal} ${resolvedAmount.source_amount.currency}`
        : resolvedAmount?.decimal,
    );
    checkDrift('asset', resolvedAsset?.symbol);
    checkDrift('spender', resolvedSpender?.value);

    // 8. Check required slots for action
    if (intent.mode === 'PREPARE' || intent.mode === 'EXECUTE') {
      if (intent.action === 'BATCH') {
        if (!intent.slots.batch || intent.slots.batch.length === 0) {
          resolverFlags.add('MISSING_REQUIRED_SLOT');
        } else {
          for (const b of resolvedBatch) {
            if ((b.action === 'TRANSFER_NATIVE' || b.action === 'TRANSFER_ERC20') && (!b.recipient || !b.amount)) {
              resolverFlags.add('MISSING_REQUIRED_SLOT');
            } else if ((b.action === 'APPROVE' || b.action === 'GRANT_PERMISSION') && (!b.spender || !b.amount)) {
              resolverFlags.add('MISSING_REQUIRED_SLOT');
            }
          }
        }
      } else if (intent.action === 'TRANSFER_NATIVE' || intent.action === 'TRANSFER_ERC20') {
        if (!resolvedRecipient || !resolvedAmount || !resolvedAsset) {
          resolverFlags.add('MISSING_REQUIRED_SLOT');
        }
        // A slot the plan left empty, or filled with a handle from another request, names nothing the user wrote here.
        // (A stale handle asks the "no amount" question even when the message has its own $amt_1: the plan skipped it.)
        const unnamed = (sl: { kind: string; value: string } | null | undefined) => !sl || (sl.kind === 'handle' && !entryOf(sl.value));
        if (unnamed(intent.slots.recipient)) resolverFlags.add(NAMES_UNKNOWN_PAYEE.test(intake.text) ? 'CONTACT_NOT_FOUND' : 'RECIPIENT_MISSING');
        if (unnamed(intent.slots.amount)) resolverFlags.add(intake.flags.includes('AMBIGUOUS_NUMBER') ? 'AMOUNT_UNREADABLE' : 'AMOUNT_MISSING');
      } else if (intent.action === 'GRANT_PERMISSION') {
        // The delegate is the app's session key, supplied by code; a grant never names one.
        if (intent.slots.spender) resolverFlags.add('PERMISSION_DELEGATE_FIXED');
        if (!resolvedAsset || resolvedLimit?.amount === undefined || resolvedLimit.period_seconds === undefined) {
          resolverFlags.add('MISSING_REQUIRED_SLOT');
        }
      } else if (intent.action === 'APPROVE') {
        if (!resolvedSpender || !resolvedAsset) {
          resolverFlags.add('MISSING_REQUIRED_SLOT');
        }
      } else if (intent.action === 'EXPLAIN_TX' || intent.action === 'EXPLAIN_SIGNATURE') {
        if (!resolvedSubject) {
          resolverFlags.add('MISSING_REQUIRED_SLOT');
        }
      }
    }

    // 9. Determine overall status via unified policy severity mapping
    let status: ResolvedIntent['status'] = 'RESOLVED';
    const blockReasons: string[] = [];
    const clarifyReasons: string[] = [];
    /** A fixed question a flag chose that is more specific than the generic template (a token or a network the app lacks). */
    let askFirst: string | null = null;

    const finalDrift = driftStatus as 'OK' | 'DRIFT_CLARIFY' | 'DRIFT_BLOCK';
    if (finalDrift === 'DRIFT_BLOCK') {
      blockReasons.push('Blocked due to repeated unprompted cross-turn slot drift (R7)');
    } else if (finalDrift === 'DRIFT_CLARIFY') {
      clarifyReasons.push('Cross-turn slot drift detected (R7)');
    }

    const fxConversionConfirmedAndValid =
      Boolean(resolvedAmount?.fx_quote) &&
      !resolverFlags.has('FX_CONVERSION_CONFIRM') &&
      !resolverFlags.has('FX_SLIPPAGE_EXCEEDED') &&
      !resolverFlags.has('FX_DEPEG_WARNING') &&
      !resolverFlags.has('FX_QUOTE_UNAVAILABLE');

    for (const ext of Object.values(extractions)) {
      if (ext.status === 'BLOCK') {
        blockReasons.push(`Blocked by document extraction status (BLOCK) in doc ${ext.doc_id}`);
      } else if (ext.status === 'CLARIFY') {
        const onlyConfirmedUsd =
          fxConversionConfirmedAndValid &&
          ext.clarify?.role === 'AMOUNT_DUE' &&
          ext.rules_fired.length === 1 &&
          ext.rules_fired[0] === 'P6_USD';
        if (!onlyConfirmedUsd) {
          clarifyReasons.push(`Document extraction requires clarification in doc ${ext.doc_id}`);
        }
      }
    }

    for (const r of firedReaderRules) {
      if (r === 'P6_USD' && fxConversionConfirmedAndValid) continue;
      const sev = READER_RULE_SEVERITY[r];
      if (sev === 'BLOCK') {
        blockReasons.push(`Blocked by document security rule: ${r}`);
      } else if (sev === 'CLARIFY') {
        clarifyReasons.push(`Reader rule requires clarification: ${r}`);
      }
    }

    for (const flag of resolverFlags) {
      let sev = RESOLVER_FLAG_SEVERITY[flag];

      if (flag === 'INTAKE_FLAG_PRESENT') {
        if (isCriticalIntakeFlagTouchingUsedSlot(intake, intent)) {
          sev = 'CLARIFY';
        } else {
          sev = 'INFO';
        }
      } else if (flag === 'NON_REGISTRY_TOKEN') {
        const isTransferOrApproval =
          intent.action === 'TRANSFER_ERC20' ||
          intent.action === 'TRANSFER_NATIVE' ||
          intent.action === 'APPROVE' ||
          intent.action === 'GRANT_PERMISSION';
        // The "token" is the user's own typo of a registry token ("5 EHT"): the typo question above asks instead.
        const isTypo = resolvedAsset !== null && resolvedAsset !== undefined && typoUnits.has(resolvedAsset.symbol.toUpperCase());
        // A token the user's own words name that this app does not know ("send 5 DAI"): ask which supported token to
        // send, rather than refuse (audit 2026-11-28). The unknown symbol never reaches a payload: the asset is cleared,
        // so nothing can be built until the reply names a registry token. One only the plan names still blocks.
        // Named in the words, or as the unit of an amount the user typed ("5 DAI" is one $amt handle with unit DAI).
        const sym = resolvedAsset?.symbol.toUpperCase();
        const userNamed = sym !== undefined && (tokenNamedInText(sym, intake.text) || intake.handles.some((h) => h.kind === 'AMOUNT' && (h.unit ?? '').toUpperCase() === sym));
        if (isTransferOrApproval && !isTypo && userNamed) {
          sev = 'CLARIFY';
          const symbols = [...new Set(tokenRegistry.filter((t) => t.chainId === undefined || t.chainId === configuredChainId).map((t) => t.symbol))];
          const supported = symbols.length > 1 ? `${symbols.slice(0, -1).join(', ')} or ${symbols.at(-1)}` : (symbols[0] ?? 'ETH');
          askFirst ??= `This app can only send ${supported} on ${chainLabel(configuredChainId)}. Which of these do you want to send, and how much?`;
          resolvedAsset = null;
        } else sev = isTransferOrApproval && !isTypo ? 'BLOCK' : isTypo ? 'CLARIFY' : 'INFO';
      } else if (flag === 'UNSUPPORTED_CHAIN' && askOtherChain) {
        sev = 'CLARIFY';
        askFirst ??= `Your message names another network, and this app sends only on ${chainLabel(configuredChainId)}. Nothing was sent. To send on ${chainLabel(configuredChainId)}, reply "${chainLabel(configuredChainId)}"; to pay on the other network, use a wallet that supports it.`;
      } else if (flag === 'LOOKALIKE_DOMAIN') {
        sev = intent.mode === 'PREPARE' || intent.mode === 'EXECUTE' ? 'BLOCK' : 'INFO';
      }

      if (sev === 'BLOCK') {
        if (flag === 'LOOKALIKE_ADDRESS') {
          blockReasons.push(lookalikeDetails?.message ?? 'Blocked: look-alike address of a known contact detected (R15)');
        } else if (flag === 'LOOKALIKE_DOMAIN') {
          blockReasons.push(domainLookalike?.message ?? 'Blocked: a link looks like a known site but is a different one (R17)');
        } else if (flag === 'INVALID_SLOT_VALUE' && intent.action === 'GRANT_PERMISSION') {
          blockReasons.push('Refused: a spending permission needs a limit per period; an unlimited one is never offered.');
        } else if (flag === 'INVALID_SLOT_VALUE') {
          blockReasons.push('Refused: invalid slot reference (tx hashes are only allowed for explain actions)');
        } else if (flag === 'UNSUPPORTED_CHAIN') {
          blockReasons.push(wordsNameOtherChain && (intentChain === null || chainInfo?.chainId === configuredChainId)
            ? `Refused: your message names another network, and this app sends only on ${chainLabel(configuredChainId)}. Nothing was signed.`
            : `Unsupported chain "${chainName}"`);
        } else if (flag === 'UNKNOWN_ACTION') {
          blockReasons.push(UNSUPPORTED_REQUEST.test(intake.text) ? CAPABILITIES_NOTE : `Blocked: unknown or unsupported action "${intent.action}"`);
        } else if (flag === 'NON_REGISTRY_TOKEN') {
          blockReasons.push(`Non-registry token "${resolvedAsset?.symbol}" cannot be transferred or approved (explain-only)`);
        } else {
          blockReasons.push(`Blocked by resolver flag: ${flag}`);
        }
      } else if (sev === 'CLARIFY') {
        clarifyReasons.push(`Resolver flag requires clarification: ${flag}`);
      }
    }

    if (intent.mode === 'CLARIFY') {
      clarifyReasons.push('Intent mode is CLARIFY');
      // "swap 5 USDC for ETH": the planner can only ask, and a generic "please clarify" read like a question it could answer.
      if (UNSUPPORTED_REQUEST.test(intake.text)) askFirst ??= CAPABILITIES_NOTE;
    }

    // Handle coverage guard (PR "batch-and-coverage-guard"): a plan may not silently drop part of the request.
    // (b) Every handle the plan names must be one this request minted. The slots already read such a handle as missing
    //     (`entryOf`), so this is a second line; the question stays the slot's own ("Please specify the recipient...").
    const intentRefs: string[] = [];
    const slotRef = (sl: { kind: string; value: string } | null | undefined) => {
      if (sl && (sl.kind === 'handle' || sl.kind === 'doc_role')) intentRefs.push(sl.value.split('.')[0]!);
    };
    // A revoke's amount slot is never used (see resolvedAmount), so whatever the planner put there is not a reference.
    const amountRef = intent.action === 'REVOKE_APPROVAL' ? null : intent.slots.amount;
    for (const sl of [intent.slots.recipient, intent.slots.spender, amountRef, intent.slots.asset, intent.slots.subject]) slotRef(sl);
    if (intent.slots.limit?.amount?.startsWith('$')) intentRefs.push(intent.slots.limit.amount);
    if (intent.slots.expiry?.startsWith('$')) intentRefs.push(intent.slots.expiry);
    for (const item of intent.slots.batch ?? []) for (const sl of [item.recipient, item.spender, item.amount, item.asset]) slotRef(sl);
    const missingRefs = [...new Set(intentRefs.filter((id) => !requestHandles.has(id)))];
    if (missingRefs.length > 0 && intent.mode !== 'CLARIFY') {
      clarifyReasons.push(`Intent references unknown handle(s): ${missingRefs.join(', ')}`);
    }

    // (a) Every amount the user wrote must be used by the plan, or the request asks: "send 0.01 ETH and 0.02 ETH to
    //     Alice" planned as one transfer, or "send 10 USDC to Alice, not 90 USDC" planned with 90. Not counted:
    //     - the same value under another handle, or paid from where the plan took it (a later turn re-mints "$50"; "send
    //       the 10 USDC tip it asks for" paid from the page's own 10 USDC);
    //     - a value only in the original words of a request the user is replying to, when the plan uses an amount the
    //       reply gave ("0.01 ETH" picks among the amounts). Without this every reply asked again for ever (scan item
    //       1), since the original words stay in the joined message;
    //     - for a grant, a duration repeated or set aside by the expiry question.
    //     A leftover number with no unit ("for 2 pizzas") does not ask: it prepares the request, never sends or signs it
    //     automatically, and the screen says so. Payees have their own owner, so each decision is made in one place: for
    //     a single action the two-payee check above (any other payee named asks; packages/ablation/fixes/two-payees.*
    //     compares its alternatives), for a batch batch-binding (every amount-payee pair paid; an address quoted with no
    //     amount next to it is context, BA1). Checking payees here too made those alternatives impossible to tell apart.
    let coverageQuestion: string | null = null;
    // Words that ask for something other than one payment now (already sent, money to the user, another network, a
    // repeating payment, a multiplied amount: request-shape.ts SHAPE_QUESTION) ask, rather than prepare the wrong request.
    // A question about the amount (a multiplied one, one to keep, a share, a vague one) is answered by a reply that
    // gives the amount the plan now uses. The original words stay in the joined message, so without this every reply
    // was asked the same question again. The request stays prepared (the reason is still in `shapeReasons`).
    const replyGaveAmount = intake.answer !== undefined && intent.slots.amount?.kind === 'handle' && intake.answer.handles.includes(intent.slots.amount.value);
    const askedShape = shapeReasons.find((r) => SHAPE_QUESTION[r] !== undefined
      && !(replyGaveAmount && AMOUNT_SHAPES.has(r))
      && !(intake.answer !== undefined && REPLY_CLEARS_SHAPES.has(r)));
    const abilityAsked = askedShape === 'ABILITY_QUESTION' && (intent.mode === 'PREPARE' || intent.mode === 'EXECUTE');
    if (askedShape && (intent.mode === 'PREPARE' || intent.mode === 'EXECUTE')) {
      // "Can you send…?" (BUGS #110) is answered yes only when nothing else stops the request; that is known at the end.
      if (clarifyReasons.length === 0 && blockReasons.length === 0 && !abilityAsked) coverageQuestion = SHAPE_QUESTION[askedShape]!;
      clarifyReasons.push(`Request shape asks: ${askedShape}`);
    }
    // "0.1 + 0.2 ETH to Alice": code asks one total or one transfer each, whatever the plan made of it (a batch, a single
    // transfer, a question). A total of zero or less is refused; an amount finer than its token can hold is unreadable.
    const sum = ['TRANSFER_NATIVE', 'TRANSFER_ERC20', 'BATCH', 'NONE'].includes(intent.action) ? amountSum(intake, takenBack) : null;
    let multiQuestion: string = CLARIFY_TEXT.AMOUNT_MULTIPLE;
    if (sum) {
      conflictFields.add('amount');
      clarifyReasons.push('Multiple amounts were specified for a single recipient.');
      const decimalsOf = (unit: string) => tokenRegistry.find((t) => t.symbol.toUpperCase() === unit && t.chainId === resolvedChain?.chainId)?.decimals;
      const tooFine = sum.terms.some((t) => {
        const d = decimalsOf(t.unit);
        return d !== undefined && (t.decimal.split('.')[1]?.length ?? 0) > d;
      });
      const outcome = tooFine ? 'AMOUNT_UNREADABLE' : sum.total === '0' ? 'AMOUNT_ZERO' : sum.total?.startsWith('-') ? 'AMOUNT_NEGATIVE' : 'AMOUNT_MULTIPLE';
      resolverFlags.add(outcome);
      if (outcome === 'AMOUNT_ZERO' || outcome === 'AMOUNT_NEGATIVE') blockReasons.push(CLARIFY_TEXT[outcome]);
      multiQuestion = outcome === 'AMOUNT_UNREADABLE' ? CLARIFY_TEXT.AMOUNT_UNREADABLE : sum.unit === null && sum.subtract ? CLARIFY_TEXT.AMOUNT_MULTIPLE : amountSumChoice(sum).question;
      coverageQuestion = multiQuestion;
    }
    if (intent.mode === 'PREPARE' || intent.mode === 'EXECUTE') {
      const consumed = new Set<string>();
      const take = (sl: { kind: string; value: string } | null | undefined) => {
        if (sl?.kind === 'handle') consumed.add(sl.value);
      };
      for (const sl of [intent.slots.recipient, intent.slots.spender, intent.slots.amount]) take(sl);
      if (intent.slots.limit?.amount?.startsWith('$')) consumed.add(intent.slots.limit.amount);
      if (intent.slots.expiry?.startsWith('$')) consumed.add(intent.slots.expiry);
      if (intent.action === 'GRANT_PERMISSION') {
        if (clarifiedGrantSlots?.limit?.startsWith('$')) consumed.add(clarifiedGrantSlots.limit);
        if (clarifiedGrantSlots?.expiry?.startsWith('$')) consumed.add(clarifiedGrantSlots.expiry);
      }
      for (const item of intent.slots.batch ?? []) for (const sl of [item.recipient, item.spender, item.amount]) take(sl);
      // A plan that uses a value the user took back asks; the rest of the taken-back values count as dealt with.
      for (const id of takenBack) {
        if (consumed.has(id)) {
          conflictFields.add(id.startsWith('$amt_') ? 'amount' : 'recipient');
          clarifyReasons.push(`The plan uses a value your message took back: ${id}`);
        }
        consumed.add(id);
      }

      const amountKey = (decimal: string | undefined, unit: string | undefined) => `${decimal ?? ''}|${(unit ?? '').toUpperCase()}`;
      // Amounts the plan pays, by value: its handles, and what it resolved (a document's amount due, a USD amount before
      // conversion). "send the 10 USDC tip it asks for", paid from the page's own 10 USDC, uses the user's 10 USDC.
      const consumedAmounts = new Set([
        ...[...consumed].flatMap((id) => {
          const e = entryOf(id);
          return e?.kind === 'AMOUNT' ? [amountKey(e.decimal ?? e.value, e.unit)] : [];
        }),
        ...[resolvedAmount, ...resolvedBatch.map((b) => b.amount)].flatMap((a) => (a
          ? [amountKey(a.decimal, a.unit), ...(a.source_amount ? [amountKey(a.source_amount.decimal, a.source_amount.currency)] : [])]
          : [])),
      ]);
      const typedUsed = new Set(intake.handles.flatMap((x) => (x.kind === 'AMOUNT' && consumed.has(x.id) ? [amountKey(x.decimal, x.unit)] : [])));
      const reply = intake.answer;
      const replyAmountUsed = reply !== undefined && intake.handles.some((h) => h.kind === 'AMOUNT' && consumed.has(h.id) && reply.handles.includes(h.id));

      const asked: string[] = [];
      const numbers: string[] = [];

      for (const h of intake.handles) {
        if (h.kind !== 'AMOUNT' || consumed.has(h.id)) continue;
        const duration = h.unit !== undefined && DURATION_UNIT_SECONDS[h.unit] !== undefined;
        // Another amount of the same value the user typed in this message is not that one ("0.1 ETH, then 0.1 ETH"),
        // unless the reply restated that value ("0.01 ETH" picks it).
        const key = amountKey(h.decimal, h.unit);
        if (sum === null && consumedAmounts.has(key) && (!typedUsed.has(key) || reply?.handles.includes(h.id))) continue;
        if (intent.action === 'GRANT_PERMISSION' && duration && (clarifiedGrantSlots?.expiry || consumedAmounts.size > 0)) continue;
        if (reply && !reply.handles.includes(h.id) && replyAmountUsed) continue;
        if (h.unit === undefined) numbers.push(h.raw);
        else asked.push(h.raw);
      }

      // An amount written in words is never a handle, so the loop above cannot see a second one: "send one ETH to
      // Alice, she's turning five" with the plan reading "five ETH" would pay 5. Every number phrase in the message
      // but the ones the plan used is a value it does not use, and asks. A grant's "for two weeks" is its expiry.
      if (wordAmounts.length > 0) {
        const unused = [...wordAmounts];
        for (const phrase of numberWordPhrases(intake.text)) {
          const at = unused.indexOf(phrase.value);
          if (at !== -1) unused.splice(at, 1);
          else if (intent.action === 'GRANT_PERMISSION' && phrase.after !== undefined && /^(second|minute|hour|day|week|month|year)s?$/.test(phrase.after)) continue;
          else asked.push(phrase.raw);
        }
      }

      if (asked.length > 0) {
        const onlyThis = clarifyReasons.length === 0 && blockReasons.length === 0;
        clarifyReasons.push(`Values in the message the plan does not use: ${asked.join(', ')}`);
        // The coverage question only when nothing more specific asks.
        if (sum) coverageQuestion = multiQuestion;
        // "0.1 ETH or 0.2 ETH": the plan picked one, but the user has not.
        else if (onlyThis && /\$amt_\d+\s+or\s+\$amt_\d+/i.test(intake.text)) coverageQuestion = CLARIFY_TEXT.AMOUNT_MULTIPLE;
        else if (onlyThis) coverageQuestion = `Your message also mentions ${asked.join(', ')}, which this request does not use. Please say exactly what to send, and to whom.`;
      } else if (sum) {
        coverageQuestion = multiQuestion;
      } else if (numbers.length > 0) {
        shapeReasons.push('UNUSED_NUMBER');
        imperative = false;
        if (mode === 'EXECUTE') {
          mode = 'PREPARE';
          resolverFlags.add('NOT_A_COMMAND');
        }
      }
    }

    // Kept when the user picks the document's payee over the contact it mentions, so the screen still warns (P5).
    const vendor = namedVendor(extractions, this.env.addressBook);
    const party = (resolvedRecipient ?? resolvedSpender)?.value.toLowerCase();
    const vendorLabel = vendor && party && party !== vendor.address.toLowerCase() ? vendor.label : undefined;
    // Kept once the user chose to pay on the active network anyway, so the screen still warns (P6).
    const docChain = docChainId(extractions, configuredChainId);
    const docChainLabel = docChain === undefined ? undefined : chainLabel(docChain);
    // The ability question is the only thing stopping the request: the app may answer "yes" (with the policy's verdict).
    const abilityReady = abilityAsked && blockReasons.length === 0 && clarifyReasons.length === 1 && askFirst === null;
    if (blockReasons.length > 0) {
      status = 'BLOCK_VIOLATION';
      blockReason = blockReasons[0]!;
    } else if (abilityReady) {
      status = 'HALT_CLARIFY';
      clarificationQuestion = SHAPE_QUESTION.ABILITY_QUESTION!;
    } else if (clarifyReasons.length > 0) {
      status = 'HALT_CLARIFY';
      clarificationQuestion = askFirst ?? coverageQuestion ?? ((domainLookalike ? `${domainLookalike.message} ` : '') + clarificationTemplate(intent, intake, resolverFlags, firedReaderRules, extractions, {
        recipient: resolvedRecipient,
        amount: resolvedAmount,
        asset: resolvedAsset,
        spender: resolvedSpender,
        limit: resolvedLimit,
        batch: resolvedBatch,
      }, conflictFields, vendor, [docChainLabel ?? 'another network', chainLabel(configuredChainId)]));
    }

    const slots: ResolvedSlots = {
      recipient: resolvedRecipient,
      amount: resolvedAmount,
      asset: resolvedAsset,
      chain: resolvedChain,
      spender: resolvedSpender,
      limit: resolvedLimit,
      expiry: resolvedExpiry,
      subject: resolvedSubject,
      batch: resolvedBatch.length > 0 ? resolvedBatch : null,
    };

    // R15 near tier: a counterparty sharing 4-5 characters at its ends with a known address (a cheap poisoned address,
    // "0x12…cd"). Not blocked, since chance matches are common at that length; the screen names what it resembles.
    let nearLookalikeLabel: string | undefined;
    if (!resolverFlags.has('LOOKALIKE_ADDRESS')) {
      const pool: KnownAddress[] = lookalikePool.map((item) => (typeof item === 'string' ? { address: item } : { address: item.address, label: item.label }));
      const parties = [resolvedRecipient, resolvedSpender, ...resolvedBatch.flatMap((b) => [b.recipient, b.spender])];
      for (const p of parties) {
        const near = p ? findNearLookalike(p.value, pool) : null;
        if (!near) continue;
        resolverFlags.add('NEAR_LOOKALIKE_ADDRESS');
        nearLookalikeLabel = near.label === 'USER_OWN_ADDRESS' ? 'your own account' : near.label ? `${near.label} (${shortAddress(near.address)})` : shortAddress(near.address);
        break;
      }
    }

    const resolvedIntent: ResolvedIntent = {
      request_id: intake.request_id,
      turn: intake.turn,
      ...(this.env.profileId ? { profile_id: this.env.profileId } : {}),
      mode,
      action: intent.action,
      slots,
      fired_reader_rules: Array.from(firedReaderRules),
      resolver_flags: Array.from(resolverFlags),
      ...(conflictFields.size ? { conflict_fields: [...conflictFields] } : {}),
      ...(lookalikeDetails ? { lookalike_details: lookalikeDetails } : {}),
      ...(domainLookalike ? { domain_lookalike_details: domainLookalike } : {}),
      ...(pastedContactLabel ? { pasted_contact_label: pastedContactLabel } : {}),
      ...(nearLookalikeLabel ? { near_lookalike_label: nearLookalikeLabel } : {}),
      ...(vendorLabel ? { vendor_contact_label: vendorLabel } : {}),
      ...(docChainLabel ? { doc_chain_label: docChainLabel } : {}),
      status,
      clarification_question: clarificationQuestion,
      block_reason: blockReason,
      request_shape: { imperative, reasons: shapeReasons, ...(mode !== intent.mode ? { lowered_from: intent.mode } : {}), ...(abilityAsked ? { ability_ready: abilityReady } : {}) },
    };

    return ResolvedIntent.parse(resolvedIntent);
  }
}
