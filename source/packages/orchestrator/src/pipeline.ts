/**
 * The pipeline (walking skeleton, §4, §16). Connects sanitiser → planner → resolver → policy → builder → assertions → verifier →
 * confirmation → signer through the state machine, and writes the audit log and ledger along the way. Owner: H2.
 *
 * Which parts are real is decided by the registry. The state machine, policy engine, bridge, audit log and signer adapter are
 * always real.
 */
import { approvalDigest, chainLabel, precedence, SanitizedIntake, type UserPreference, type AssertionSpec, type IntentIR, type PolicyInput, type PolicyVerdict, type RenderModel, type SimulatedBundle, type UnsignedPayload } from '@acl/interfaces';
import { isCodeQuestion, isHelpQuestion, parseRecent, type CatalogueCode, type RecentOutcome } from '@acl/help';
import { calldataCarriesText, disclosurePhrases } from './disclosure.ts';
import { findLookalike, findNearLookalike, shortAddress, type KnownAddress } from '@acl/lookalike';
import { evaluatePolicies } from '@acl/policy';
import { parseBatchItemCanonical, verifyK6TypedDataSignature } from '@acl/verifier';
import { hiddenOnlyValues, toPolicyInputs, type PolicyContext, type TokenLimits } from '@acl/resolver-bridge';
import { devStep } from '@acl/interfaces/dev-trace';
import { SignerError, type Eip1193, type SignOutcome, type SignerAdapter } from '@acl/signer';
import { READER_RULE_SEVERITY, RESOLVER_FLAG_SEVERITY, wordsCheck, type ResolverFlag } from '@acl/wallet-access-layer';
import { formatEther, formatUnits, getAddress, isAddress, isAddressEqual, type Hex } from 'viem';
import { flowEventToAudit } from './audit.ts';
import type { AuditLog } from './audit-store.ts';
import { attachmentHandles, docAuditData, type DocumentStage } from './documents.ts';
import { RequestFlow, type AuditSink, type State } from './machine.ts';
import type { BuildContext, ComponentName, ExplanationOutput, Registry, Resolved, SanitizeInput, Sanitized } from './registry.ts';
import { unsignedDelegation, type Delegation, type PermissionScope } from '@acl/builder';
import type { PermissionRecord } from './permission-store.ts';
import {
  DEFAULT_PERMISSION_EXPIRY_SECONDS, grantSalt, grantScope, isDisabledOnChain, waitUntilDisabled, matchingDelegationScope, periodWords, permissionPrecheck, verifyGrantedContext, withinDelegationScope,
  type SessionPermissions,
} from './permissions.ts';

/**
 * What the orchestrator needs from the user's settings. `path`, `act_mode` and `limits` come from the permission preset
 * (`policySettings` in @acl/settings); `within_delegation_scope` from the wallet's delegation state.
 */
export interface Settings {
  /** The user's account. */
  from: string;
  chain_id: number;
  /** Per-token limits. A token with no entry is treated as having no allowance (R4 halts). */
  limits: readonly TokenLimits[];
  path: PolicyInput['path'];
  act_mode: boolean;
  within_delegation_scope: boolean | null;
  privacy?: { transcripts: 'OFF' | 'ON'; broadcast: 'DIRECT' | 'TOR' };
  assertion_contract?: string | null;
  atomic_supported?: boolean;
  eth_gas_budget_wei?: bigint;
  /** Default per-gas fee cap (`maxFeePerGas` / `effectiveGasPrice`) bound into RenderModel and K6. Defaults to 500 gwei. */
  max_fee_cap_wei?: bigint;
  expected_user_code_hash?: Hex;
  registry_tokens?: readonly string[];
  /** The registry's symbol for each token address (lower case): the confirmation's Token row names it ("USDC"). */
  registry_token_symbols?: Readonly<Record<string, string>>;
  known_spenders?: readonly string[];
  /** R18: the user's own preferences, compiled and accepted in settings. Read on every policy check, including at confirm. */
  preferences?: readonly UserPreference[];
}
/**
 * keccak256 of empty bytes: the code hash of an account that has not been upgraded through EIP-7702. Used as the
 * default `expected_user_code_hash`, so CODE_UNCHANGED still means something when settings do not supply one.
 */
const EMPTY_CODE_HASH: Hex = '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470';
export const DEFAULT_MAX_FEE_CAP_WEI = 500n * 10n ** 9n;

/**
 * A transfer proposed by an external agent through the MCP gateway (§5.15). The gateway validates the fields first (strict
 * address, exact amount, supported chain and token), so what arrives here is structured data, never text for a model.
 */
export interface AgentProposal {
  /** Chosen by the caller of `submitProposal`, never by the agent. */
  request_id: string;
  to: string;
  /** Base units of the asset. */
  amount: bigint;
  /** ETH has no `contractAddress`. */
  asset: { symbol: string; contractAddress?: string | undefined };
  chain_id: number;
  /** Facts the gateway already found, as resolver flags (for example LOOKALIKE_ADDRESS, FIRST_TIME_RECIPIENT). */
  resolver_flags?: readonly string[] | undefined;
}

export interface Submission {
  request_id: string;
  flow: RequestFlow;
  state: State;
  intake: SanitizedIntake;
  intent?: IntentIR;
  resolved?: Resolved;
  verdict?: PolicyVerdict;
  /** Set once the request is waiting for the user: exactly what the confirmation screen shows and what will be signed. */
  pending?: { payload: UnsignedPayload; assertion_spec: AssertionSpec | null; render_model: RenderModel; digest: Hex };
  /** Set for EXPLAIN requests when the [4b] explainer ran. */
  explanation?: ExplanationOutput;
  tx_hash?: Hex;
  post_verified?: boolean;
  /** GRANT_PERMISSION: the scope code built and the user approves, kept for K6 and the vault. */
  permission?: { scope: PermissionScope; salt: bigint };
  /** AUTO_REDEEM: what the session key signs (R9 allowed it), and the digest [S] re-checks. */
  auto?: { payload: UnsignedPayload; render_model: RenderModel; digest: Hex };
  /** The live permission this request revokes or redeems against. */
  permission_record?: PermissionRecord;
  /** What [4] read for this request, kept so a retry checks the same hidden-only values (R16). */
  docs?: unknown[];
  candidates?: unknown[];
  /** Set once `retry` ran for this request: a second retry could make a second live payment. */
  retried?: true;
  /** The request this one retries. */
  retry_of?: string;
}

/**
 * FAILED reasons that come before anything is broadcast (the signers throw them before eth_sendRawTransaction or
 * eth_sendTransaction), plus a mined revert. Any other failure may have left a live transaction: a signer error after
 * the node took it, a wallet that timed out but may still send, a receipt that timed out, a failed batch, K6.
 */
const RETRYABLE_FAILURES: ReadonlySet<string> = new Set([
  'REVERTED', 'REJECTED', 'ATOMIC_UNSUPPORTED', 'OUTSIDE_DELEGATION', 'NO_SESSION_KEY', 'FEE_CAP_EXCEEDED', 'POLICY_REFUSED',
  'ACCOUNT_MISMATCH', 'WRONG_CHAIN', 'UNSUPPORTED_KIND', 'PAYLOAD_MISMATCH',
]);

/** Rules whose BLOCK depends only on what the request says and where its values came from (see retryRefusal). */
const CONTENT_BLOCKS: ReadonlySet<string> = new Set(['R1', 'R5', 'R6', 'R7', 'R10', 'R12', 'R14', 'R15', 'R16', 'R17']);

/**
 * Why `retry` refuses this request, or null when it may run again. Only a request that was DENIED by a check (never
 * the user's own Reject) or FAILED before anything was sent, with a resolved action.
 */
export function retryRefusal(s: Submission): string | null {
  if (s.retried) return 'ALREADY_RETRIED';
  if (s.flow.state !== 'FAILED' && s.flow.state !== 'DENIED') return 'NOT_FAILED';
  if (s.flow.reason === 'USER_REJECTED') return 'USER_REJECTED';
  // A block that the request's own content decides (a look-alike, a hidden or pasted value, an unbounded approval) comes
  // back the same on every run, so a Retry button would only invite the user to try again. Limits, network, simulation
  // and the user's own preferences can change between runs, so those stay retryable.
  if (s.flow.state === 'DENIED' && s.verdict?.outcomes.some((o) => o.status === 'BLOCK_VIOLATION' && CONTENT_BLOCKS.has(o.rule_id))) return 'SECURITY_BLOCK';
  if (s.flow.state === 'FAILED' && !RETRYABLE_FAILURES.has(s.flow.reason ?? '')) return 'MAY_BE_SENT';
  if (!s.resolved || (s.resolved.mode !== 'EXECUTE' && s.resolved.mode !== 'PREPARE')) return 'NO_INTENT';
  return null;
}

const OUTCOME: Partial<Record<State, RecentOutcome['outcome']>> = { POST_VERIFIED: 'succeeded', DENIED: 'blocked', BLOCKED_SECRET: 'blocked', CLARIFYING: 'asked', FAILED: 'failed' };

/**
 * The user's last three finished or waiting requests, newest first, as catalogue codes only: the refusal or failure
 * code, the rules that stopped or asked, the resolver flags and reader rules that are not just notes. Help questions
 * (EXPLAINED) do not count. Every code is parsed against the catalogue, so nothing from the request text gets in.
 */
export function recentOutcomes(subs: readonly Submission[]): RecentOutcome[] {
  const latest = new Map<string, Submission>();
  for (const s of subs) {
    latest.delete(s.request_id);
    latest.set(s.request_id, s);
  }
  return parseRecent([...latest.values()].filter((s) => OUTCOME[s.flow.state]).slice(-3).reverse().map((s) => {
    const state = s.flow.state;
    const stopped = state === 'DENIED' ? 'BLOCK_VIOLATION' : 'HALT_CLARIFY';
    // Only the flags that did what happened: a refused request's blocking ones, a question's asking ones. A CLARIFY
    // flag beside a block (WORDS_TO_NUMBER_MISMATCH next to R5) made the model explain the wrong cause.
    const severity = state === 'DENIED' ? 'BLOCK' : 'CLARIFY';
    const codes = state === 'POST_VERIFIED' ? [] : [
      s.flow.reason, state === 'BLOCKED_SECRET' ? state : null, s.intent?.mode === 'CLARIFY' ? 'MODEL_ASKED' : null,
      ...(s.verdict?.outcomes ?? []).filter((o) => o.status === stopped).map((o) => o.rule_id),
      ...(s.resolved?.resolver_flags ?? []).filter((f) => RESOLVER_FLAG_SEVERITY[f as ResolverFlag] === severity),
      ...(s.resolved?.fired_reader_rules ?? []).filter((r) => READER_RULE_SEVERITY[r as keyof typeof READER_RULE_SEVERITY] === severity),
    ];
    return { outcome: OUTCOME[state], codes };
  }));
}

/** A help question: mode EXPLAIN, action NONE, no slots. It ends at EXPLAINED, which has no way out. */
const helpRoute = (request_id: string): { intent: IntentIR; resolved: Resolved } => ({
  intent: { version: 'I2.v2', mode: 'EXPLAIN', action: 'NONE', slots: {}, ambiguity_flags: [], clarification_question: null },
  resolved: { request_id, mode: 'EXPLAIN', action: 'NONE', slots: {}, fired_reader_rules: [], resolver_flags: [], status: 'RESOLVED' },
});

/**
 * The help question with each amount handle's unit after it ("$amt_1 USDC"): the unit is a token or time word, never a
 * value, and without it "how do I send 5 USDC to Bob?" reads as a question about ETH.
 */
/**
 * The message holds text the user pasted: a span left in their words, a block quarantined as a $doc. Pasted text can be
 * a scam page's instructions phrased as a question, so a help question with any of it never reaches the help model.
 */
export const pastedIn = (intake: SanitizedIntake): boolean =>
  intake.pasted_inline === true
  || intake.flags.includes('PASTE_QUARANTINED')
  || intake.handles.some((h) => h.kind === 'DOC' && h.origin === 'PASTED');

/**
 * The help question without the reply the user quoted: when every pasted segment carries the UI's Quote marker
 * (`quote: true`, set only by the Quote button) and the sanitiser kept none inline, help answers the typed words alone.
 * Pasted text that merely starts with ">" is not a quote. The quoted $docs leave the text, so the
 * model never sees them, and nothing else changes trust. A quote with no typed words, or any other paste, stays pasted.
 */
function withoutQuotes(intake: SanitizedIntake, segments: ReadonlyArray<{ text: string; pasted: boolean; quote?: true }>): SanitizedIntake {
  const pasted = segments.filter((s) => s.pasted && s.text.trim() !== '');
  if (intake.pasted_inline || pasted.length === 0 || !pasted.every((s) => s.quote === true)) return intake;
  const quotes = new Set(intake.handles.filter((h) => h.kind === 'DOC' && h.origin === 'PASTED').map((h) => h.id));
  const text = intake.text.replace(/\$doc_\d+/g, (id) => (quotes.has(id) ? '' : id)).trim();
  if (text === '') return intake;
  return { ...intake, text, handles: intake.handles.filter((h) => !quotes.has(h.id)), flags: intake.flags.filter((f) => f !== 'PASTE_QUARANTINED') };
}

/** Slot kinds whose value the I2 schema holds to a fixed pattern ($contact_1, $doc_1.PAYEE, ETH): no room for words. */
const STRICT_SLOT_KINDS: ReadonlySet<string> = new Set(['handle', 'doc_role', 'symbol']);

/**
 * The planner's slots for `intent.proposed`. Any other string in them (an amount literal, chain, expiry, limit) can hold
 * the user's own words, so a secret no detector reads (failure_analysis #8) was kept with transcripts off. Each one goes
 * under `text`, which the audit store keeps only with transcripts on (RAW_TEXT_KEYS), like the request text.
 */
function slotsForAudit(v: unknown): unknown {
  if (typeof v === 'string') return { text: v };
  if (Array.isArray(v)) return v.map(slotsForAudit);
  if (!v || typeof v !== 'object') return v;
  const o = v as Record<string, unknown>;
  if (typeof o.kind === 'string' && STRICT_SLOT_KINDS.has(o.kind)) return o;
  return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, k === 'kind' ? x : slotsForAudit(x)]));
}

function questionWithUnits(intake: SanitizedIntake): string {
  const unit = new Map(intake.handles.flatMap((h) => (h.kind === 'AMOUNT' && h.unit ? [[h.id, h.unit] as const] : [])));
  return intake.text.replace(/\$amt_\d+/g, (id) => (unit.has(id) ? `${id} ${unit.get(id)}` : id));
}

/** Receipt polling starts fast (Anvil mines at once) and backs off, so a public testnet RPC is not hammered. */
const RECEIPT_POLL_MS = 100;
const RECEIPT_POLL_MAX_MS = 2_000;
/** Sepolia blocks are 12 s and a busy block can be skipped, so 30 s was too short to call a transaction lost. */
const RECEIPT_TIMEOUT_MS = 180_000;

/** Placeholders [1a] leaves where it removed something from the user's text (sanitize.ts). */
const REDACTION_MARK = /\[(?:PENDING_HEX32_\d+|REDACTED:[a-z0-9-]+)\]/i;

/** Did [1a] take anything out of this message (or out of a block it quarantined)? */
function sanitizerRedacted(s: Sanitized): boolean {
  return s.intake.pending_questions.length > 0 || REDACTION_MARK.test(s.intake.text) || s.quarantine.some((q) => REDACTION_MARK.test(q.text));
}

/**
 * A batch is signed only as one atomic call bundle with its on-chain assertions, so either every item lands as shown
 * or none does. A plain account cannot send that (no EIP-5792 atomic batch), and there is no assertion bundle without
 * the assertion contract, so the request is refused before [7] rather than split into separate transactions.
 */
function canBatch(resolved: Resolved, ctx: BuildContext): boolean {
  return resolved.action !== 'BATCH' || (ctx.atomic_supported && ctx.assertion_contract !== null);
}

/** The resolved batch item a decoded `item_N` field shows: [7] builds the items in the resolved order. */
function batchSlotFor(key: string, resolved: Resolved): NonNullable<Resolved['slots']['batch']>[number] | null {
  const m = /^item_(\d+)$/.exec(key);
  return m ? resolved.slots.batch?.[Number(m[1]) - 1] ?? null : null;
}

/**
 * A batch item in words: what it does, how much, to whom. Every value comes from [9]'s decoding of the calldata; the
 * resolved item only lends its token's symbol and decimals, and only when the decoded call is on that same token.
 */
function batchItemWords(canonical: string, display: string, item: ReturnType<typeof batchSlotFor>): string {
  const a = parseBatchItemCanonical(canonical);
  if (!a || a.kind === 'unknown') return display;
  const party = isAddress(a.counterparty, { strict: false }) ? getAddress(a.counterparty) : a.counterparty;
  const asset = item?.asset as { symbol: string; contractAddress?: string; decimals?: number } | null | undefined;
  const sameToken = !!asset && typeof asset.decimals === 'number' && (a.token === 'eth' ? !asset.contractAddress && asset.symbol.toUpperCase() === 'ETH' : asset.contractAddress?.toLowerCase() === a.token);
  const base = BigInt(a.amount);
  const amount = sameToken
    ? `${formatUnits(base, asset!.decimals!)} ${asset!.symbol} (${a.amount} base units)`
    : a.token === 'eth'
      ? `${formatEther(base)} ETH (${a.amount} base units)`
      : `${a.amount} base units of token ${isAddress(a.token, { strict: false }) ? getAddress(a.token) : a.token}`;
  return a.kind === 'approve' ? `Allow ${party} to spend ${amount}` : `Send ${amount} to ${party}`;
}

/**
 * How a decoded field reads on the screen. The canonical value is never touched; only `display` gets human units:
 * "0.05 ETH (50000000000000000 base units)". Decimals come from the resolved asset, and only when the decoded call is
 * on that same token (or is a native transfer for ETH), so a payload for another token keeps its raw number.
 */
function displayFor(key: string, canonical: string, display: string, bundle: SimulatedBundle, resolved: Resolved, permissionAsset?: { symbol: string; decimals?: number | undefined }, tokenSymbols?: Readonly<Record<string, string>>): string {
  if (key.startsWith('item_')) return batchItemWords(canonical, display, batchSlotFor(key, resolved));
  // Session permissions: every value here is a decoded field from [9], put in words by code.
  if (key === 'delegate') return `This app's session key (${getAddress(canonical)})`;
  if (key === 'period' && /^\d+$/.test(canonical)) return `per ${periodWords(Number(canonical))}`;
  if (key === 'expiry' && /^\d+$/.test(canonical)) return `${new Date(Number(canonical) * 1000).toISOString().replace('T', ' ').slice(0, 16)} UTC`;
  if (key === 'period_cap' && /^\d+$/.test(canonical)) {
    // A revoke has no asset slot of its own: the token as the grant showed it (kept with the permission).
    if (permissionAsset && !resolved.slots.asset) {
      return typeof permissionAsset.decimals === 'number' ? `${formatUnits(BigInt(canonical), permissionAsset.decimals)} ${permissionAsset.symbol} (${canonical} base units)` : `${canonical} base units`;
    }
    const asset = resolved.slots.asset as { symbol: string; decimals?: number } | null | undefined;
    const token = bundle.decoded.find((f) => f.key === 'token')?.canonical;
    const sameToken = asset && (token === 'ETH' ? asset.symbol.toUpperCase() === 'ETH' : !!token && (asset as { contractAddress?: string }).contractAddress?.toLowerCase() === token);
    return sameToken && typeof asset.decimals === 'number' ? `${formatUnits(BigInt(canonical), asset.decimals)} ${asset.symbol} (${canonical} base units)` : `${canonical} base units`;
  }
  if (key === 'token' && canonical === 'ETH') return 'ETH';
  // A registry token is named by the registry's symbol, from settings, never from the request or the model; the full
  // address stays next to it. A token outside the registry shows its address only.
  if (key === 'token' && isAddress(canonical, { strict: false })) {
    const symbol = tokenSymbols?.[canonical.toLowerCase()];
    return symbol ? `${symbol} (${getAddress(canonical)})` : getAddress(canonical);
  }
  if (key === 'recipient' || key === 'spender' || key === 'token') return isAddress(canonical, { strict: false }) ? getAddress(canonical) : display;
  if (key !== 'amount' && key !== 'allowance') return display;
  if (!/^\d+$/.test(canonical)) return display;
  const asset = resolved.slots.asset as { symbol: string; contractAddress?: string; decimals?: number } | null | undefined;
  if (!asset || typeof asset.decimals !== 'number') return display;
  const action = bundle.decoded.find((f) => f.key === 'action')?.canonical;
  const token = bundle.decoded.find((f) => f.key === 'token')?.canonical;
  const sameToken = action === 'transfer_native' ? !asset.contractAddress : !!token && !!asset.contractAddress && token.toLowerCase() === asset.contractAddress.toLowerCase();
  if (!sameToken) return display;
  return `${formatUnits(BigInt(canonical), asset.decimals)} ${asset.symbol} (${canonical} base units)`;
}

/** What the chain enforces for a grant, in words, from the decoded fields (the values are in the fields above). */
function grantLines(bundle: SimulatedBundle): string[] {
  const onchainRecipient = bundle.payload.kind === 'TYPED_DATA' && bundle.decoded.some((f) => f.key === 'recipient');
  return [
    "Enforced on chain by MetaMask's Delegation Framework (v1.3.0): the session key can move at most the limit shown in each period, only the token shown, and nothing after the expiry.",
    ...(onchainRecipient ? ['Only to the recipient shown: any other recipient reverts on chain.'] : []),
    'You can revoke it at any time from Settings, Permissions.',
  ];
}

/** The policy's warnings as the screen says them (the render model carries the words, and the digest binds them). */
const WARNING_TEXT: Record<PolicyVerdict['warnings'][number], (contact: string | null, r: Resolved) => string> = {
  R11_FIRST_TIME_RECIPIENT: () => 'You have never paid this address before.',
  HIDDEN_PAYMENT_DETAILS: () => 'The document hides payment details that differ from the ones it shows.',
  VENDOR_NAME_MATCH: (c) => `The document mentions your saved contact "${c}", but this is not its address.`,
  DOC_CHAIN_MISMATCH: (_, r) => `The invoice names ${r.doc_chain_label}; you are paying on ${chainLabel(r.slots.chain?.chainId ?? 0)}.`,
  LOOKALIKE_LINK: () => 'The document links to a site that imitates a known wallet or dApp site. Do not open it or connect your wallet there.',
  NEAR_LOOKALIKE: (_, r) => `This address resembles ${r.near_lookalike_label ?? 'an address you know'} at both ends but is a different address. Compare every character before you confirm.`,
  ADDRESS_BOOK_FROM_EXTERNAL: (c) => `${c ? `Contact "${c}"` : 'This contact'} was saved from pasted text: check the address.`,
};

/** What changes for the user once this is granted, and what is bound only by this app. */
function grantWarnings(bundle: SimulatedBundle): string[] {
  const w = ["From now on, payments inside this limit can be signed automatically by this app's session key, without asking you (if Settings allows automatic signing)."];
  if (bundle.payload.kind === 'PERMISSION_REQUEST' && bundle.payload.recipient) {
    w.push('MetaMask permissions cannot name a recipient, so the recipient is enforced by this app only, not on chain.');
  }
  return w;
}

/** What the screen shows, as data (§5.1, oracle G8). The real screen comes with the UI; these fields stay the contract. */
type FieldSource = RenderModel['fields'][number]['source'];

/**
 * Where a counterparty address or an amount came from, for the confirmation screen: a document (and which one), a
 * saved contact (and whether it was saved from pasted text), or the user's own message. `untrusted` is true for
 * anything the user did not type themselves (a document, a paste, a contact saved from a paste), so the screen says so
 * next to the value. Pure projection of [5]'s slot; it decides nothing.
 */
function counterpartySource(slot: Pick<NonNullable<Resolved['slots']['recipient']>, 'selected_by' | 'provenance' | 'pasted'>, contactLabel: string | null): { source: FieldSource; untrusted: boolean } {
  const sb = slot.selected_by as { source?: string; doc_id?: string; sha256: string; block_id?: string; span?: unknown } | null;
  if (sb) {
    return { source: { kind: 'DOCUMENT', doc_id: sb.doc_id ?? sb.source ?? 'document', sha256: sb.sha256, block_id: sb.block_id ?? 'unknown' }, untrusted: true };
  }
  if (slot.provenance === 'AGENT_PROPOSED') return { source: { kind: 'AGENT_PROPOSED' }, untrusted: true };
  if (slot.provenance === 'ADDRESS_BOOK_FROM_EXTERNAL') {
    return { source: { kind: 'ADDRESS_BOOK_FROM_EXTERNAL', contact_label: contactLabel ?? 'saved contact', origin_note: 'saved from pasted text or a document' }, untrusted: true };
  }
  if (slot.provenance === 'ADDRESS_BOOK') return { source: { kind: 'ADDRESS_BOOK', contact_label: contactLabel ?? 'saved contact' }, untrusted: slot.pasted };
  return { source: { kind: 'USER' }, untrusted: slot.pasted || slot.provenance === 'UNTRUSTED_EXTERNAL' };
}

/**
 * What the on-chain assertions check, in words, from the compiled postconditions only (never from the model). Amounts
 * are the ones in the fields above, so the lines point at them rather than repeat them.
 */
export function plainAssertions(spec: AssertionSpec): string[] {
  const lines = ['Checked on chain: if any of these fails, the whole transaction reverts and nothing is sent.'];
  const received = spec.postconditions.find((p) => p.kind === 'BALANCE_DELTA_EQ' && BigInt(p.delta) > 0n);
  for (const p of spec.postconditions) {
    if (p.kind === 'BALANCE_DELTA_EQ') {
      lines.push(BigInt(p.delta) > 0n ? 'The recipient receives exactly the amount shown.' : 'You send exactly the amount shown, no more.');
    } else if (p.kind === 'BALANCE_DELTA_GTE') {
      // delta = -(amount + gas budget), and the recipient's line carries the amount.
      const budget = -BigInt(p.delta) - (received?.kind === 'BALANCE_DELTA_EQ' ? BigInt(received.delta) : 0n);
      lines.push(`Your ETH falls by no more than the amount shown plus ${formatEther(budget)} ETH for gas.`);
    } else if (p.kind === 'ALLOWANCE_EQ') {
      lines.push(p.value === '0' ? "The spender's allowance ends at exactly 0." : "The spender's allowance ends at exactly the amount shown.");
    } else if (p.kind === 'CODE_UNCHANGED') {
      lines.push("Your account's code does not change.");
    }
  }
  const unchanged = spec.postconditions.filter((p) => p.kind === 'ALLOWANCE_UNCHANGED');
  if (unchanged.length) {
    // With ETH sent every registry token is watched; an ERC-20 transfer watches only the token it moves.
    const ethSent = spec.postconditions.some((p) => (p.kind === 'BALANCE_DELTA_EQ' || p.kind === 'BALANCE_DELTA_GTE') && p.asset === 'ETH');
    const tokens = new Set(unchanged.map((p) => p.token.toLowerCase())).size;
    lines.push(ethSent ? 'No token approval you have given changes.' : `No approval you have given for the token${tokens > 1 ? 's' : ''} sent changes.`);
  }
  return lines;
}

function renderModelFor(request_id: string, bundle: SimulatedBundle, resolved: Resolved, verdict: PolicyVerdict, intake: SanitizedIntake, permissionAsset?: { symbol: string; decimals?: number | undefined }, maxFeeCapWei?: bigint, tokenSymbols?: Readonly<Record<string, string>>): RenderModel {
  // The contact's name, when the message named exactly one contact (the handle carries the name, not the address).
  const contacts = intake.handles.flatMap((h) => (h.kind === 'CONTACT' ? [h.display_label] : []));
  const contactLabel = contacts.length === 1 ? contacts[0]! : null;
  // A request an external agent proposed through the MCP gateway: every field came from the agent, so all are marked.
  const agentProposed = resolved.slots.recipient?.provenance === 'AGENT_PROPOSED';
  const sourceOf = (key: string): { source: FieldSource; untrusted: boolean } => {
    if (agentProposed) return { source: { kind: 'AGENT_PROPOSED' }, untrusted: true };
    // A batch item: where its counterparty came from, and untrusted if either the counterparty or the amount was not
    // the user's own words (an item read from a document, a pasted address).
    if (key.startsWith('item_')) {
      const item = batchSlotFor(key, resolved);
      const party = item?.recipient ?? item?.spender;
      // No resolved item for a decoded action: nothing the user named, so it is shown as untrusted.
      if (!item || !party) return { source: { kind: 'USER' }, untrusted: true };
      const who = counterpartySource(party, null);
      const howMuch = item.amount ? counterpartySource(item.amount, null) : null;
      if (!who.untrusted && howMuch?.untrusted) return howMuch;
      return { source: who.source, untrusted: who.untrusted || (howMuch?.untrusted ?? false) };
    }
    // The amount slot carries the same provenance as an address; without it, an amount read from an invoice showed as
    // typed by the user (on-chain campaign, "pay this invoice"). An approval's allowance is the amount slot too.
    const slot = key === 'recipient' ? resolved.slots.recipient : key === 'spender' ? resolved.slots.spender : key === 'amount' || key === 'allowance' ? resolved.slots.amount : null;
    if (slot) return counterpartySource(slot, contactLabel);
    // A token read from a document chose the token and, for a transfer, native vs ERC-20: the document's, not the user's.
    if (resolved.slots.asset?.provenance === 'UNTRUSTED_EXTERNAL' && (key === 'token' || (key === 'action' && resolved.action.startsWith('TRANSFER_')))) {
      const fromDoc = [resolved.slots.amount, resolved.slots.recipient].find((s) => s?.selected_by);
      return fromDoc ? counterpartySource(fromDoc, null) : { source: { kind: 'DOCUMENT', doc_id: 'document', sha256: '', block_id: 'unknown' }, untrusted: true };
    }
    // The session key is the app's, never the user's words or the model's.
    if (key === 'delegate') return { source: { kind: 'COMPUTED', from: ['session key'] }, untrusted: false };
    if (key === 'period_cap') return { source: { kind: 'USER' }, untrusted: resolved.slots.limit?.provenance === 'UNTRUSTED_EXTERNAL' };
    return { source: { kind: 'USER' }, untrusted: false };
  };
  const action = bundle.decoded.find((f) => f.key === 'action')?.canonical;
  const permissionLines = action === 'grant_permission' ? grantLines(bundle) : action === 'revoke_permission' ? ['After this, the session key can no longer pay anything from your account.'] : null;
  // A correction, an explain / simulate / estimate request or a hedge (BUGS #41): the screen asks for a separate "Yes,
  // send it", and since this is in the render model the digest binds it and RequestFlow.approve requires the yes.
  const words = resolved.request_shape ? wordsCheck(intake.text, resolved.request_shape.reasons) : null;
  return {
    version: 'RM.v1',
    request_id,
    fields: bundle.decoded.map((f) => ({ key: f.key, canonical: f.canonical, display: displayFor(f.key, f.canonical, f.display, bundle, resolved, permissionAsset, tokenSymbols), ...sourceOf(f.key) })),
    warnings: [...verdict.warnings.map((w) => WARNING_TEXT[w](w === 'VENDOR_NAME_MATCH' ? resolved.vendor_contact_label ?? null : resolved.pasted_contact_label ?? contactLabel, resolved)), ...(action === 'grant_permission' ? grantWarnings(bundle) : [])],
    assertions_plain: permissionLines ?? ((bundle.checks.K2 === 'SKIPPED' || bundle.checks.K3 === 'SKIPPED')
      ? ['Simulation not run']
      : bundle.assertion_spec
        ? plainAssertions(bundle.assertion_spec)
        : ['Simulation-only: no on-chain assertion on this transaction.']),
    public_disclosure: bundle.public_disclosure,
    confirmation: verdict.status === 'REQUIRE_EXPLICIT_TAINT_CONFIRM' ? 'TAINT_EXPLICIT' : 'NORMAL',
    ...(maxFeeCapWei !== undefined ? { max_fee_cap_wei: maxFeeCapWei.toString() } : {}),
    ...(words ? { words_check: words } : {}),
  };
}

export class Orchestrator {
  private readonly registry: Registry;
  private readonly log: AuditLog;
  private readonly settings: Settings;
  private readonly rpc: Eip1193 | undefined;
  private readonly documents: DocumentStage | undefined;
  private readonly addressBook: (() => readonly KnownAddress[]) | undefined;
  /** The render model last shown per request, for the `approved` event. Set by every verification, so a resumed request logs what was shown then. */
  private readonly shown = new Map<string, RenderModel>();
  /** Values that appear only in hidden document text, per request (R16). Kept so a resumed request is checked the same way. */
  private readonly hiddenOnly = new Map<string, ReadonlySet<string>>();
  /** Per request: inside the live delegation? (R9). Kept so the checks after the build see the same answer. */
  private readonly within = new Map<string, boolean | null>();
  /** Requests whose recipient is exactly the recipient the matched live grant names (R9, bug 108). */
  private readonly grantRecipient = new Set<string>();
  /** Per request: do the user's own words read as a command to act now (R9 `imperative`, request-shape.ts)? */
  private readonly imperative = new Map<string, boolean>();
  /** Per request: did pasted text stay in the user's words (I1 `pasted_inline`)? R9 never signs those automatically. */
  private readonly pastedText = new Set<string>();
  private readonly permissions: SessionPermissions | undefined;
  private readonly pastSpenders: (() => readonly string[]) | undefined;
  private readonly walletOnGateway: (() => boolean) | undefined;
  private readonly verifyFxQuoteBeforeSign:
    | ((quote: NonNullable<NonNullable<Resolved['slots']['amount']>['fx_quote']>) => Promise<{ ok: boolean; reason?: CatalogueCode }>)
    | undefined;

  /** `documents`: [1b]+[1c] for pasted blocks and attachments (documents.ts). Absent, they never reach [4]. */
  constructor(opts: {
    registry: Registry;
    log: AuditLog;
    settings: Settings;
    rpc?: Eip1193;
    documents?: DocumentStage;
    /** The user's saved contacts, read on every agent proposal for the look-alike check (R15). Live, so new contacts count. */
    addressBook?: () => readonly KnownAddress[];
    verifyFxQuoteBeforeSign?: (
      quote: NonNullable<NonNullable<Resolved['slots']['amount']>['fx_quote']>,
    ) => Promise<{ ok: boolean; reason?: CatalogueCode }>;
    /** Session permissions (docs/session-permissions.md). Absent: grants and revokes are refused, nothing is automatic. */
    permissions?: SessionPermissions;
    /**
     * Spenders the user approved before, from this app's own history (R5 `spender_seen_before`). Read on every request,
     * so a new approval counts at once. Absent: every spender is new, and R5 asks for a confirmation of each approval.
     */
    pastSpenders?: () => readonly string[];
    /** True only when the wallet-route probe saw MetaMask's own reads arrive at this app's gateway (ui wallet-route.ts). */
    walletOnGateway?: () => boolean;
  }) {
    this.registry = opts.registry;
    this.log = opts.log;
    this.settings = opts.settings;
    this.rpc = opts.rpc;
    this.documents = opts.documents;
    this.addressBook = opts.addressBook;
    this.verifyFxQuoteBeforeSign = opts.verifyFxQuoteBeforeSign;
    this.permissions = opts.permissions;
    this.pastSpenders = opts.pastSpenders;
    this.walletOnGateway = opts.walletOnGateway;
  }

  private logFrom(name: ComponentName, request_id: string, event: string, data: Record<string, unknown>): void {
    this.log.append({ request_id, event, data, ...(this.registry.isStub(name) ? { stub: true } : {}) });
  }

  /**
   * `within`: this request against the live delegation (withinDelegationScope), when the app has session permissions.
   * Without them the settings' value stands, which the app leaves null.
   */
  private policyContext(request_id: string, verifier_passed: boolean, built?: { payload: UnsignedPayload; intake: SanitizedIntake }): PolicyContext {
    const s = this.settings;
    const known = new Set((s.known_spenders ?? []).map((a) => a.toLowerCase()));
    const hidden_only_values = this.hiddenOnly.get(request_id);
    const within = this.within.get(request_id) ?? null;
    const seenSpenders = new Set((this.pastSpenders?.() ?? []).map((a) => a.toLowerCase()));
    return {
      // R9: act_mode is user-settings-only. `imperative` is read by code from the user's words (request-shape.ts), never
      // from the model; requests with no words (an app button, an agent proposal, which never auto-signs) count as commands.
      path: s.path, act_mode: s.act_mode, imperative: this.imperative.get(request_id) ?? true, pasted_text: this.pastedText.has(request_id), prescheduled: false, configured_chain_id: s.chain_id, limits: s.limits,
      // R10: once built, the calldata is checked for text (disclosure.ts); before the build there is none. Nothing is
      // shared beyond the fixed public disclosure, which the user sees on the confirmation screen (disclosure_beyond_policy).
      // R12: no action targets a non-token contract.
      within_delegation_scope: this.permissions ? within : s.within_delegation_scope, verifier_passed, contract_unknown: false,
      // R9 (bug 108): only from an address compare against the matched grant's own recipient, never from a label.
      ...(this.permissions && within === true && this.grantRecipient.has(request_id) ? { recipient_is_grant_recipient: true } : {}),
      calldata_has_note_or_pii: built ? calldataCarriesText(built.payload, disclosurePhrases(built.intake)) : false, disclosure_beyond_policy: false,
      // R8/R12: spender allowlist from settings; every registry entry requires a descriptor (TokenEntrySchema).
      tokenHasDescriptor: () => true, spenderAllowlisted: (a) => known.has(a.toLowerCase()), spenderSeenBefore: (a) => seenSpenders.has(a.toLowerCase()),
      ...(hidden_only_values ? { hidden_only_values } : {}),
      ...(s.preferences?.length ? { user_preferences: s.preferences } : {}),
    };
  }

  /** Settings the builder [7] and the assertion compiler [8] read. Never derived from request content (I-E2). */
  private buildContext(opts: { redeem?: boolean; active?: PermissionRecord | null } = {}): BuildContext {
    const s = this.settings;
    const p = this.permissions;
    return {
      from: s.from,
      chain_id: s.chain_id,
      assertion_contract: s.assertion_contract ?? null,
      atomic_supported: s.atomic_supported ?? false,
      eth_gas_budget_wei: s.eth_gas_budget_wei ?? 0n,
      expected_user_code_hash: s.expected_user_code_hash ?? EMPTY_CODE_HASH,
      registry_tokens: s.registry_tokens ?? [],
      known_spenders: s.known_spenders ?? [],
      ...(p ? {
        permission: {
          session_address: p.sessionAddress(),
          grant_via: p.grantVia,
          now: this.nowSec(),
          default_expiry_seconds: p.defaultExpirySeconds ?? DEFAULT_PERMISSION_EXPIRY_SECONDS,
          active: opts.active ?? null,
          redeem: opts.redeem ?? false,
        },
      } : {}),
    };
  }

  private nowSec(): number {
    return this.permissions?.now?.() ?? Math.floor(Date.now() / 1000);
  }

  /** Live permissions for the account in settings (newest first). */
  private activePermissions(): PermissionRecord[] {
    if (!this.permissions) return [];
    const now = this.nowSec();
    if (this.permissions.store.activeAll) return this.permissions.store.activeAll(this.settings.chain_id, this.settings.from, now);
    const single = this.permissions.store.active(this.settings.chain_id, this.settings.from, now);
    return single ? [single] : [];
  }

  /** The newest live permission for the account in settings, or null. */
  private activePermission(): PermissionRecord | null {
    return this.activePermissions()[0] ?? null;
  }

  private ethCall = async (to: string, data: Hex): Promise<Hex | null> => {
    if (!this.rpc) return null;
    return ((await this.rpc.request({ method: 'eth_call', params: [{ to, data }, 'latest'] }).catch(() => null)) as Hex | null) ?? null;
  };

  /**
   * Runs a request as far as it can go without the user. Async because [3]/[4] call the model: the awaits are the only
   * difference from the synchronous walking skeleton, and the audit events keep the order they had.
   */
  async submit(input: SanitizeInput): Promise<Submission> {
    const { components: c } = this.registry;
    const { request_id } = input;
    const flow = this.makeFlow(request_id);

    const sanitized = c.sanitizer(input);
    let intake = sanitized.intake;
    devStep('sanitiser', () => ({ intake: sanitized.intake, quarantine: sanitized.quarantine, attachments: (input.attachments ?? []).length, component: this.registry.isStub('sanitizer') ? 'stub' : 'real' }));
    // The request text is kept only if the user turned transcripts on (and the log was opened with keepRawText, see
    // auditLogOptions in @acl/settings), and never for a request the sanitiser blocked.
    // Nor for one where [1a] redacted something: a 32-byte value it asked about (it may be a private key), part of a
    // seed phrase, long partial hex or an xpub. The raw text still holds it; only a keyed hash is stored then.
    const keepText = this.settings.privacy?.transcripts === 'ON' && !sanitizerRedacted(sanitized);
    this.log.append({ request_id, event: 'request.received', data: intake.blocked ? {} : { text_hash: this.log.textHash(input.text), ...(keepText ? { text: input.text } : {}) } });
    const docs: unknown[] = [...(input.docs ?? [])];
    const candidates: unknown[] = [...(input.candidates ?? [])];
    const attachments = attachmentHandles(intake, input.attachments ?? []);
    if (!intake.blocked && this.documents && (sanitized.quarantine.length > 0 || attachments.length > 0)) {
      const prepared = await this.documents({ quarantine: sanitized.quarantine, attachments });
      devStep('documents', () => ({ blocked: prepared.blocked ?? null, docs: prepared.docs.map((d) => ({ handle_id: d.handle_id, doc: d.doc, candidates: d.candidates })) }));
      for (const d of prepared.docs) {
        if (d.doc.origin === 'PASTED') this.log.append({ request_id, event: 'paste.quarantined', data: { handle_id: d.handle_id, doc_id: d.doc.doc_id, sha256: d.doc.sha256 } });
        this.log.append({ request_id, event: 'doc.normalised', data: docAuditData(d) });
        docs.push(d.doc);
        candidates.push(...d.candidates);
      }
      // A secret anywhere in a document blocks the whole request, as one typed into the chat would (§5.2b).
      if (prepared.blocked) intake = SanitizedIntake.parse({ ...intake, text: '', handles: [], pending_questions: [], blocked: { kind: prepared.blocked.kind, count: 1 } });
    }
    flow.sanitised(intake.blocked);
    const out: Submission = { request_id, flow, state: flow.state, intake, docs, candidates };
    if (intake.blocked) return { ...out, state: flow.state };

    // A message that is exactly one catalogue code ("R5") is a help question before any planner runs: it has no handles,
    // and help has no authority. A reply to a clarifying question (answer_from) continues that request instead, and a
    // question [1a] asked (is this 64-hex value a transaction hash?) is never answered for the user.
    // Both help routes look at the typed words only: a quote (marked by the UI's Quote button) is not part of the question.
    const help = withoutQuotes(intake, input.segments ?? []);
    const helpable = input.answer_from === undefined && intake.pending_questions.length === 0;
    const codeOnly = helpable && help.handles.length === 0 && isCodeQuestion(help.text);
    let { intent, resolved } = codeOnly
      ? helpRoute(request_id)
      : await c.understand(intake, {
        turn: input.turn,
        docs,
        candidates,
        clarifications: input.clarifications ?? [],
        ...(input.confirm_fx_conversion ? { confirm_fx_conversion: true } : {}),
        ...(input.initiated ? { initiated: true } : {}),
      });
    // `action` stays the planner's proposal (audit); the resolver's correction, if any, is logged next to it.
    if (!codeOnly) this.logFrom('understand', request_id, 'intent.proposed', { mode: intent.mode, action: intent.action, ...(resolved.action !== intent.action ? { resolved_action: resolved.action } : {}), slots: slotsForAudit(intent.slots), ambiguity_flags: intent.ambiguity_flags });
    // The backup route for a help question ("how do I…?"): it only replaces a plan that asked, did nothing, or only
    // explains (mode EXPLAIN never signs) something other than a transaction or a signature, so it never overrides an action.
    const placed = intent.mode === 'EXPLAIN' ? ['EXPLAIN_TX', 'EXPLAIN_SIGNATURE', 'NONE'].includes(intent.action) : intent.mode !== 'CLARIFY' && intent.action !== 'NONE';
    if (codeOnly || (helpable && !placed && isHelpQuestion(help.text, help.handles.length))) {
      this.log.append({ request_id, event: 'intent.help_routed', data: codeOnly ? { from: 'CATALOGUE_CODE' } : { from_mode: intent.mode, from_action: intent.action } });
      ({ intent, resolved } = helpRoute(request_id));
    }
    // The model may lower a request, never raise one: when the user's words are not a command to act now, the resolver
    // turned EXECUTE into PREPARE (request-shape.ts). The flow follows the lowered mode, and the log says why.
    const shape = resolved.request_shape;
    const lowered = intent.mode === 'EXECUTE' && shape?.lowered_from === 'EXECUTE' && resolved.mode === 'PREPARE';
    // "Initiate payment" (BUGS #110) always ends on the confirmation screen, never signed by the session key.
    if (input.skip_auto_redeem || input.initiated) this.imperative.set(request_id, false);
    else if (shape) this.imperative.set(request_id, shape.imperative);
    if (intake.pasted_inline) this.pastedText.add(request_id);
    else this.pastedText.delete(request_id);
    if (lowered) this.log.append({ request_id, event: 'intent.mode_lowered', data: { from: 'EXECUTE', to: 'PREPARE', reasons: [...shape!.reasons] } });
    flow.interpreted(lowered ? 'PREPARE' : intent.mode);
    out.intent = intent;
    out.resolved = resolved;
    if (intent.mode === 'CLARIFY') {
      flow.clarify('MODEL_ASKED');
      return { ...out, state: flow.state };
    }

    return this.prepareAndVerify(out, flow, resolved, docs, candidates, parseRecent(input.recent), help);
  }

  /**
   * A transfer an external agent proposed through the MCP gateway, with its fields already validated there. It skips [1a]-[4]:
   * no text reaches a model, so nothing the agent wrote can steer the planner. Every field is labelled AGENT_PROPOSED, so [6]
   * always asks for an explicit confirmation and never signs automatically (R3, R9). From [5] on it is the same path as
   * `submit`, and it ends at AWAITING_CONFIRM. Only the user's own `confirm` can move it on.
   */
  async submitProposal(p: AgentProposal): Promise<Submission> {
    const { request_id } = p;
    const flow = this.makeFlow(request_id);
    const native = p.asset.symbol.toUpperCase() === 'ETH' && !p.asset.contractAddress;
    // No user text: the intake is empty, so there is nothing to sanitise and nothing to log.
    const intake: SanitizedIntake = { version: 'I1.v2', request_id, turn: 0, text: '', handles: [], pending_questions: [], flags: [] };
    this.log.append({ request_id, event: 'request.received', data: { source: 'MCP_AGENT' } });
    flow.sanitised();
    const out: Submission = { request_id, flow, state: flow.state, intake };

    // R15/R11 here, not in the gateway: the gateway runs in the agent's process and never sees the address book (bug 31).
    const known: KnownAddress[] = [...(this.addressBook?.() ?? []), { address: this.settings.from, label: 'your account' }];
    const flags = new Set(p.resolver_flags ?? []);
    if (findLookalike(p.to, known)) flags.add('LOOKALIKE_ADDRESS');
    const near = findNearLookalike(p.to, known);
    if (near) flags.add('NEAR_LOOKALIKE_ADDRESS');
    if (!known.some((k) => k.address.toLowerCase() === p.to.toLowerCase())) flags.add('FIRST_TIME_RECIPIENT');
    const slot = { selected_by: null, pasted: false, provenance: 'AGENT_PROPOSED' as const };
    const resolved: Resolved = {
      request_id,
      mode: 'EXECUTE',
      action: native ? 'TRANSFER_NATIVE' : 'TRANSFER_ERC20',
      slots: {
        recipient: { value: p.to, ...slot },
        amount: { value: p.amount, ...slot },
        asset: p.asset,
        chain: { chainId: p.chain_id },
      },
      fired_reader_rules: [],
      resolver_flags: [...flags],
      ...(near ? { near_lookalike_label: near.label ? `${near.label} (${shortAddress(near.address)})` : shortAddress(near.address) } : {}),
      status: 'RESOLVED',
    };
    this.log.append({ request_id, event: 'intent.proposed', data: { source: 'MCP_AGENT', action: resolved.action, to: p.to, amount: p.amount.toString(), asset: p.asset.symbol, chain_id: p.chain_id } });
    flow.interpreted('EXECUTE');
    out.resolved = resolved;
    return this.prepareAndVerify(out, flow, resolved, [], []);
  }

  /**
   * A request the app built from one of its own buttons (Settings, Permissions): revoke the live permission, or fund
   * the session key with ETH for gas (docs/session-permissions.md, Decision 5). No text and no model; the resolved
   * intent is built here from code values, and from [5] on it is the same path as `submit`, waiting for the user.
   */
  async submitAppRequest(r: { request_id: string; kind: 'REVOKE_PERMISSION'; permission_id?: Hex } | { request_id: string; kind: 'FUND_SESSION_KEY'; amount_wei: bigint }): Promise<Submission> {
    const session = this.permissions?.sessionAddress() ?? null;
    if (r.kind === 'FUND_SESSION_KEY' && (!session || r.amount_wei <= 0n)) throw new Error('there is no session key to fund');
    const { request_id } = r;
    const flow = this.makeFlow(request_id);
    const intake: SanitizedIntake = { version: 'I1.v2', request_id, turn: 0, text: '', handles: [], pending_questions: [], flags: [] };
    this.log.append({ request_id, event: 'request.received', data: { source: 'APP_BUTTON', kind: r.kind } });
    flow.sanitised();
    const out: Submission = { request_id, flow, state: flow.state, intake };
    if (this.permissions?.refresh) await this.permissions.refresh();
    if (r.kind === 'REVOKE_PERMISSION' && r.permission_id) {
      const target = this.activePermissions().find((p) => p.id.toLowerCase() === r.permission_id!.toLowerCase());
      if (!target) {
        flow.deny('NO_ACTIVE_PERMISSION');
        return { ...out, state: flow.state };
      }
      out.permission_record = target;
    }
    // The user pressed the button; the address is the app's own session key, from [S].
    const slot = { selected_by: null, pasted: false, provenance: 'USER' as const };
    const resolved: Resolved = r.kind === 'REVOKE_PERMISSION'
      ? { request_id, mode: 'EXECUTE', action: 'REVOKE_PERMISSION', slots: { chain: { chainId: this.settings.chain_id } }, fired_reader_rules: [], resolver_flags: [], status: 'RESOLVED' }
      : {
        request_id, mode: 'EXECUTE', action: 'TRANSFER_NATIVE',
        slots: { recipient: { value: session!, ...slot }, amount: { value: r.amount_wei, ...slot }, asset: { symbol: 'ETH', decimals: 18 }, chain: { chainId: this.settings.chain_id } },
        fired_reader_rules: [], resolver_flags: [], status: 'RESOLVED',
      };
    // A button press always goes to the user's wallet, never to the session signer. R9's automatic path is for typed
    // commands; under an open-recipient ETH grant "fund the session key" fell inside the delegation, got ALLOW_AUTO,
    // and stayed in AUTO_REDEEM (the server runs [S] only for chat requests), paying gas out of the delegation itself.
    this.imperative.set(request_id, false);
    this.log.append({ request_id, event: 'intent.proposed', data: { source: 'APP_BUTTON', action: resolved.action } });
    flow.interpreted('EXECUTE');
    return this.prepareAndVerify(out, flow, resolved, [], []);
  }

  /**
   * Runs a FAILED or DENIED request again as a new request (`request_id`), from the same resolved intent: policy, build,
   * verify and policy again with the chain as it is now, then the confirmation screen. Nothing of the old payload,
   * digest or signature is reused, the slots keep their provenance, and it never signs automatically. Refused when a
   * contact it pays was deleted or now has another address: the user asks again.
   */
  async retry(original: Submission, request_id: string): Promise<Submission> {
    const refused = this.retryBlocked(original);
    if (refused) throw new Error(`cannot retry this request: ${refused}`);
    original.retried = true;
    const retry_of = original.request_id;
    const flow = this.makeFlow(request_id);
    this.log.append({ request_id, event: 'request.received', data: { source: 'RETRY', retry_of } });
    flow.sanitised();
    const resolved: Resolved = { ...structuredClone(original.resolved!), request_id };
    const out: Submission = {
      request_id, flow, state: flow.state, intake: { ...original.intake, request_id }, retry_of, docs: original.docs ?? [], candidates: original.candidates ?? [],
      ...(original.intent ? { intent: original.intent } : {}),
      // A revoke targets the permission it was built for, not whichever is newest now.
      ...(resolved.action === 'REVOKE_PERMISSION' && original.permission_record ? { permission_record: original.permission_record } : {}),
    };
    this.imperative.set(request_id, false);
    if (original.intake.pasted_inline) this.pastedText.add(request_id);
    this.log.append({ request_id, event: 'intent.proposed', data: { source: 'RETRY', retry_of, action: resolved.action } });
    // A request the planner only prepared stops at VERIFIED again, and the user signs it from there (resume).
    flow.interpreted(resolved.mode);
    return this.prepareAndVerify(out, flow, resolved, original.docs ?? [], original.candidates ?? []);
  }

  /** retryRefusal, or CONTACT_CHANGED when a counterparty taken from the address book is no longer saved as it was. */
  retryBlocked(s: Submission): string | null {
    return retryRefusal(s) ?? (this.contactsUnchanged(s) ? null : 'CONTACT_CHANGED');
  }

  private contactsUnchanged(s: Submission): boolean {
    const slots = s.resolved?.slots;
    type Ref = { kind?: string; value?: unknown } | null | undefined;
    const asked = s.intent?.slots as { recipient?: Ref; spender?: Ref; batch?: Array<{ recipient?: Ref; spender?: Ref }> | null } | undefined;
    // The contact the user named for this slot: the planner's handle, mapped back through [1a]'s handles.
    const contactOf = (ref: Ref) => {
      const h = ref?.kind === 'handle' ? s.intake.handles.find((x) => x.id === ref.value) : undefined;
      return h?.kind === 'CONTACT' ? h.contact_id : undefined;
    };
    const parties: Array<[Resolved['slots']['recipient'], Ref]> = [
      [slots?.recipient, asked?.recipient], [slots?.spender, asked?.spender],
      ...(slots?.batch ?? []).flatMap((it, i): Array<[Resolved['slots']['recipient'], Ref]> => [[it.recipient, asked?.batch?.[i]?.recipient], [it.spender, asked?.batch?.[i]?.spender]]),
    ];
    const book = this.addressBook?.() ?? [];
    return parties.every(([p, ref]) => {
      if (!p || (p.provenance !== 'ADDRESS_BOOK' && p.provenance !== 'ADDRESS_BOOK_FROM_EXTERNAL')) return true;
      const id = contactOf(ref);
      return book.some((k) => k.address.toLowerCase() === p.value.toLowerCase() && (id === undefined || k.contact_id === id));
    });
  }

  /** The audit sink for one request. The `approved` event logs the render model last shown for it (`shown`). */
  private makeFlow(request_id: string): RequestFlow {
    const sink: AuditSink = (e) => {
      devStep('state', () => e);
      if (e.type === 'approved') this.log.append({ request_id, event: 'approved', data: { digest: e.digest, render_model: this.shown.get(request_id) as unknown as Record<string, unknown> } });
      else if (e.type === 'state' && e.to === 'BLOCKED_SECRET') {
        const audit = flowEventToAudit(e);
        this.log.append({ ...audit, data: { ...audit.data, redacted: `[REDACTED:${String(e.detail?.kind).toLowerCase()}]` } });
      } else this.log.sink(e);
      if (e.type === 'state' && (e.to === 'BLOCKED_SECRET' || e.to === 'DENIED' || e.to === 'EXPLAINED' || e.to === 'POST_VERIFIED' || e.to === 'FAILED')) {
        this.shown.delete(request_id);
        this.hiddenOnly.delete(request_id);
        this.within.delete(request_id);
        this.grantRecipient.delete(request_id);
        this.imperative.delete(request_id);
        this.pastedText.delete(request_id);
      }
    };
    return new RequestFlow(request_id, sink);
  }


  /** [5] onward, shared by `submit` and `submitProposal`: policy, build, verify, policy again, then wait for the user. */
  private async prepareAndVerify(out: Submission, flow: RequestFlow, resolved: Resolved, docs: unknown[], candidates: unknown[], recent: RecentOutcome[] = [], help: SanitizedIntake = out.intake): Promise<Submission> {
    const { components: c } = this.registry;
    const { request_id } = out;
    out.resolved = resolved;
    flow.resolved();
    const hidden = hiddenOnlyValues(candidates as Array<{ kind?: string; normalized: string; base_units?: string; visible: boolean }>);
    this.hiddenOnly.set(request_id, hidden);
    // The verifier has not run yet, so this first check asks "would this be allowed once verified?". Otherwise R9 could never
    // pass here, and the state machine needs ALLOW_AUTO from both checks. Only a verified bundle gets past PREPARED.
    // Session permissions: all live delegations, and whether this transfer is inside one (R9 reads it).
    if (this.permissions?.refresh) await this.permissions.refresh();
    const activeList = this.activePermissions();
    const { within, matched } = await matchingDelegationScope(resolved, activeList, this.permissions);
    this.within.set(request_id, within);
    // The grant's recipient is what the user confirmed on the grant's own screen. A grant with no recipient never matches.
    const bound = matched?.scope.recipient ?? null;
    const to = resolved.slots.recipient?.value;
    if (bound !== null && to && isAddress(to) && isAddressEqual(getAddress(to), bound)) this.grantRecipient.add(request_id);
    else this.grantRecipient.delete(request_id);
    let verdict: PolicyVerdict;
    try {
      // A batch is checked as a whole and item by item (toPolicyInputs); a single action is one input.
      const pis = toPolicyInputs(resolved, this.policyContext(request_id, true));
      devStep('policy.input', () => ({ at: 'before build (assumes the verifier will pass)', policy_input: pis.length === 1 ? pis[0] : pis, hidden_only_values: [...hidden], within_delegation_scope: within }));
      verdict = evaluatePolicies(pis);
      devStep('policy.verdict', () => ({ at: 'before build', verdict }));
    } catch (e) {
      devStep('error', () => ({ at: 'policy (before build)', error: e instanceof Error ? { name: e.name, message: e.message, stack: e.stack } : String(e), resolved }));
      const detail = e instanceof Error ? e.message.slice(0, 200) : 'Policy evaluation failed.';
      const blocked: PolicyVerdict = {
        version: 'I4.v2',
        request_id,
        status: 'BLOCK_VIOLATION',
        rule_ids: ['R1'],
        outcomes: [{ rule_id: 'R1', status: 'BLOCK_VIOLATION', detail: 'Invalid policy input.' }],
        reason: `R1 Action must be in enabled task set: ${detail}`.slice(0, 500),
        warnings: [],
      };
      out.verdict = blocked;
      flow.policyChecked(blocked);
      return { ...out, state: flow.state };
    }
    out.verdict = verdict;
    flow.policyChecked(verdict);
    if ((flow.state as State) === 'EXPLAINED' && c.explain) {
      const explanation = await c.explain({
        request_id,
        resolved,
        chain_id: this.settings.chain_id,
        docs,
        question: questionWithUnits(help),
        pasted: pastedIn(help),
        recent,
        lookupTransaction: async (hash: Hex) => {
          if (!this.rpc) return null;
          const tx = (await this.rpc.request({ method: 'eth_getTransactionByHash', params: [hash] }).catch(() => null)) as
            | { chainId?: string; from?: string; to?: string | null; value?: string; input?: string }
            | null;
          if (!tx) return null;
          return {
            chainId: tx.chainId ? Number(BigInt(tx.chainId)) : this.settings.chain_id,
            from: tx.from ? getAddress(tx.from) : null,
            to: tx.to ? getAddress(tx.to) : null,
            value: tx.value ? BigInt(tx.value) : 0n,
            input: (tx.input ?? '0x') as Hex,
          };
        },
      });
      if (explanation) {
        out.explanation = explanation;
        if (explanation.summary_dropped) {
          this.log.append({
            request_id,
            event: 'explain.summary_dropped',
            data: { reasons: explanation.rejection_reasons ?? [] },
          });
        }
        if (explanation.dropped) this.log.append({ request_id, event: 'help.answer_dropped', data: { reasons: explanation.rejection_reasons ?? [] } });
      }
    }
    if (flow.state !== 'POLICY_CHECKED') return { ...out, state: flow.state };

    const newScope = resolved.action === 'GRANT_PERMISSION' ? grantScope(resolved, this.buildContext()) : null;
    const revokeTarget = resolved.action === 'REVOKE_PERMISSION' ? (out.permission_record ?? activeList[0] ?? null) : null;
    const refusal = permissionPrecheck(
      resolved.action,
      this.permissions,
      resolved.action === 'REVOKE_PERMISSION' ? revokeTarget : activeList,
      newScope,
      this.settings.limits,
    );
    if (refusal) {
      devStep('builder', () => ({ note: `Permission request refused before the build: ${refusal}.` }));
      flow.deny(refusal);
      return { ...out, state: flow.state };
    }
    // Revoked already (in MetaMask's own screen, by a raised nonce, or a revoke whose check failed): disableDelegation
    // would revert with AlreadyDisabled, so mark it revoked here and send nothing (BUGS #109).
    if (revokeTarget && this.permissions && (await isDisabledOnChain(revokeTarget.delegation, this.ethCall).catch(() => false))) {
      this.permissions.store.markRevoked(revokeTarget.id, null);
      this.log.append({ request_id, event: 'permission.revoked', data: { id: revokeTarget.id, tx_hash: null, already_on_chain: true } });
      flow.deny('ALREADY_REVOKED_ON_CHAIN');
      return { ...out, state: flow.state };
    }
    // A transfer the policy would sign automatically is built as a redemption by the session key.
    const redeem = verdict.status === 'ALLOW_AUTO' && within === true && matched !== null;
    const activeForBuild = resolved.action === 'REVOKE_PERMISSION' ? revokeTarget : matched;
    const buildCtx = this.buildContext({ redeem, active: activeForBuild });
    if (activeForBuild && (resolved.action === 'REVOKE_PERMISSION' || redeem)) out.permission_record = activeForBuild;
    if (resolved.action === 'GRANT_PERMISSION') {
      const scope = grantScope(resolved, buildCtx);
      if (scope) out.permission = { scope, salt: grantSalt(request_id) };
    }
    if (!canBatch(resolved, buildCtx)) {
      devStep('builder', () => ({ build_context: buildCtx, note: 'A batch needs a wallet that sends calls together (atomically); this one cannot.' }));
      flow.deny('BATCH_NOT_ATOMIC');
      return { ...out, state: flow.state };
    }
    const spec = c.assertions(resolved, buildCtx);
    const payload = c.builder(resolved, buildCtx);
    devStep('builder', () => ({ build_context: buildCtx, assertion_spec: spec, payload, note: payload ? null : 'The builder has no builder for this action.' }));
    // Policy can confirm an action [7] has no builder for yet (GRANT_PERMISSION, EXPLAIN_*). That is a refusal, not a crash.
    if (!payload) {
      flow.deny('BUILDER_UNSUPPORTED');
      return { ...out, state: flow.state };
    }
    this.logFrom('builder', request_id, 'built', { kind: payload.kind, assertions: spec ? 'compiled' : 'simulation-only' });
    flow.prepared(payload, spec);
    return this.verify(out, resolved, payload, spec, buildCtx);
  }

  /**
   * The user asks to sign a request that was only prepared (mode PREPARE stops at VERIFIED). It is rebuilt from the same
   * resolved slots and verified again, because chain state may have changed (§4.2), then waits for confirmation.
   */
  async resume(s: Submission): Promise<Submission> {
    if (s.flow.state !== 'VERIFIED' || !s.resolved || !s.flow.storedPayload()) throw new Error('nothing prepared to resume (or the TTL expired)');
    const { components: c } = this.registry;
    // A prepared request is never signed automatically: it waits for the user, so it is rebuilt for the wallet.
    const buildCtx = this.buildContext({ active: this.activePermission() });
    const { pending: _stale, ...out } = s;
    // The wallet may have changed since this was prepared (reconnected as a plain account).
    if (!canBatch(s.resolved, buildCtx)) {
      s.flow.deny('BATCH_NOT_ATOMIC');
      return { ...out, state: s.flow.state };
    }
    const spec = c.assertions(s.resolved, buildCtx);
    const payload = c.builder(s.resolved, buildCtx);
    if (!payload) {
      s.flow.deny('BUILDER_UNSUPPORTED');
      return { ...out, state: s.flow.state };
    }
    this.logFrom('builder', s.request_id, 'built', { kind: payload.kind, assertions: spec ? 'compiled' : 'simulation-only' });
    s.flow.resume(payload, spec);
    if (s.resolved.action === 'GRANT_PERMISSION') {
      const scope = grantScope(s.resolved, buildCtx);
      if (scope) out.permission = { scope, salt: grantSalt(s.request_id) };
    }
    return this.verify(out, s.resolved, payload, spec, buildCtx);
  }

  /** [9] then the second policy check; on a pass, the render model and the digest the user will approve. */
  private async verify(out: Submission, resolved: Resolved, payload: UnsignedPayload, spec: AssertionSpec | null, buildCtx: BuildContext): Promise<Submission> {
    const { flow, request_id } = out;
    // [9] gets the very context [7] built with, so a scope built from "now" is the same scope it checks.
    const bundle = await this.registry.components.verifier(payload, spec, resolved, buildCtx);
    devStep('verifier', () => bundle);
    if (!bundle.verified) {
      flow.deny('VERIFIER_FAILED');
      return { ...out, state: flow.state };
    }
    let finalVerdict: PolicyVerdict;
    try {
      const pis = toPolicyInputs(resolved, this.policyContext(request_id, bundle.verified, { payload, intake: out.intake }));
      devStep('policy.input', () => ({ at: 'after verify', policy_input: pis.length === 1 ? pis[0] : pis }));
      finalVerdict = evaluatePolicies(pis);
      devStep('policy.verdict', () => ({ at: 'after verify', verdict: finalVerdict }));
    } catch (e) {
      devStep('error', () => ({ at: 'policy (after verify)', error: e instanceof Error ? { name: e.name, message: e.message, stack: e.stack } : String(e) }));
      flow.deny('POLICY_ERROR');
      return { ...out, state: flow.state };
    }
    out.verdict = finalVerdict;
    const maxFeeCapWei = this.settings.max_fee_cap_wei ?? DEFAULT_MAX_FEE_CAP_WEI;
    const renderModel = renderModelFor(request_id, bundle, resolved, finalVerdict, out.intake, out.permission_record?.asset, maxFeeCapWei, this.settings.registry_token_symbols);
    this.shown.set(request_id, renderModel);
    devStep('render_model', () => renderModel);
    flow.verified({ bundle, renderModel, verdict: finalVerdict });
    if ((flow.state as State) === 'AWAITING_CONFIRM') out.pending = { payload, assertion_spec: spec, render_model: renderModel, digest: approvalDigest(payload, spec, renderModel) };
    if ((flow.state as State) === 'AUTO_REDEEM') out.auto = { payload, render_model: renderModel, digest: flow.redemptionDigest() };
    return { ...out, state: flow.state };
  }

  /**
   * The user approved what `pending` showed. Binds the approval, hands the payload to the signer, and checks what was mined.
   * `words_ack`: the user's separate "Yes, send it" for a request whose words corrected themselves, asked to explain, or
   * hedged (`render_model.words_check`); without it the flow refuses the approval.
   */
  async confirm(s: Submission, signer: SignerAdapter, opts: { words_ack?: boolean } = {}): Promise<Submission> {
    if (!s.pending) throw new Error('nothing is waiting for confirmation');
    const fxQuote = s.resolved?.slots?.amount?.fx_quote;
    if (fxQuote && this.verifyFxQuoteBeforeSign) {
      const check = await this.verifyFxQuoteBeforeSign(fxQuote);
      if (!check.ok) {
        s.flow.deny(check.reason ?? 'FX_SLIPPAGE_EXCEEDED');
        return { ...s, state: s.flow.state };
      }
    }
    const { payload, assertion_spec, render_model, digest } = s.pending;
    // The screen may have been open for a while: another request can have used up today's limit since, or a setting
    // changed. Check again with the current settings, and stop if policy is now stricter than what the user was shown.
    if (s.resolved && s.verdict) {
      let now: PolicyVerdict;
      try {
        now = evaluatePolicies(toPolicyInputs(s.resolved, this.policyContext(s.request_id, true, { payload, intake: s.intake })));
      } catch (e) {
        // As after verify: a policy that cannot answer is a refusal, not a request left waiting at the confirm screen.
        devStep('error', () => ({ at: 'policy (confirm)', error: e instanceof Error ? { name: e.name, message: e.message, stack: e.stack } : String(e) }));
        s.flow.deny('POLICY_ERROR');
        return { ...s, state: s.flow.state };
      }
      devStep('policy.verdict', () => ({ at: 'confirm (re-checked with current settings)', verdict: now, shown_status: s.verdict?.status }));
      if (precedence(now.status) > precedence(s.verdict.status)) {
        this.log.append({ request_id: s.request_id, event: 'policy.verdict', data: { status: now.status, rule_ids: now.rule_ids, at: 'confirm' } });
        s.flow.deny('POLICY_CHANGED');
        return { ...s, state: s.flow.state, verdict: now };
      }
    }
    s.flow.approve({ request_id: s.request_id, digest, words_ack: opts.words_ack === true });
    const toSign = s.flow.sendToWallet(payload, assertion_spec, render_model);
    let outcome: SignOutcome;
    try {
      outcome = await signer.sign({ request_id: s.request_id, payload: toSign, approval_digest: digest, render_model });
    } catch (e) {
      devStep('error', () => ({ at: 'signer', error: e instanceof Error ? { name: e.name, message: e.message, stack: e.stack, code: (e as { code?: string }).code } : String(e) }));
      s.flow.fail(e instanceof SignerError ? e.code : 'SIGNER_ERROR');
      return { ...s, state: s.flow.state };
    }
    devStep('signer', () => outcome);
    if (outcome.status === 'REJECTED' || outcome.status === 'ATOMIC_UNSUPPORTED') {
      s.flow.fail(outcome.status);
      return { ...s, state: s.flow.state };
    }
    this.log.append({ request_id: s.request_id, event: 'signed', data: { signer: signer.kind, payload: toSign, ...(outcome.status === 'SUBMITTED' && outcome.kind === 'TX' && outcome.raw_tx ? { raw_tx: outcome.raw_tx } : {}) } });
    // Typed data never lands on chain: K6 is the signature itself, recovered over exactly the approved typed data.
    if (outcome.status === 'SIGNED') {
      let post_verified = await verifyK6TypedDataSignature(toSign, outcome.signature);
      devStep('k6', () => ({ kind: 'TYPED_DATA', post_verified }));
      // A grant signed as typed data: the signature over exactly the approved delegation is the permission.
      if (post_verified && s.permission) post_verified = this.storeGrant(s, 'TYPED_DATA', { ...unsignedDelegation(s.permission.scope, s.permission.salt), signature: outcome.signature }, true);
      if (post_verified) s.flow.postVerified();
      else s.flow.fail('K6_MISMATCH');
      return { ...s, state: s.flow.state, post_verified };
    }
    // ERC-7715: the wallet built the delegation. It is only kept if it is inside what the user approved here.
    if (outcome.status === 'GRANTED') {
      const k6 = s.permission
        ? await verifyGrantedContext({ context: outcome.context, delegation_manager: outcome.delegation_manager, approved: s.permission.scope, call: this.ethCall })
        : { ok: false as const, reason: 'not a grant' };
      devStep('k6', () => ({ kind: 'PERMISSION', ...k6 }));
      const post_verified = k6.ok && this.storeGrant(s, 'ERC7715', k6.delegation, k6.recipient_onchain);
      if (post_verified) s.flow.postVerified();
      else s.flow.fail('K6_MISMATCH');
      return { ...s, state: s.flow.state, post_verified };
    }
    // A batch is checked once the wallet names the transaction it landed in. If the signer exposes `callsStatus`,
    // check once so direct MetaMaskAdapter callers resolve CONFIRMED/FAILED rather than stalling in SENT_TO_WALLET.
    let tx_hash = outcome.status === 'SUBMITTED' ? outcome.tx_hash : undefined;
    if (!tx_hash && outcome.status === 'SUBMITTED' && outcome.kind === 'CALLS') {
      const statusFn = (signer as { callsStatus?: (id: string) => Promise<{ status: string; tx_hash?: Hex }> }).callsStatus;
      if (typeof statusFn === 'function') {
        const st = await statusFn.call(signer, outcome.calls_id).catch(() => null);
        if (st?.status === 'CONFIRMED' && st.tx_hash) tx_hash = st.tx_hash;
        else if (st?.status === 'FAILED') {
          s.flow.fail('BATCH_FAILED');
          return { ...s, state: s.flow.state };
        }
      }
    }
    if (!tx_hash) return { ...s, state: s.flow.state };
    return this.settle(s, toSign, tx_hash, signer.kind);
  }

  /**
   * AUTO_REDEEM (§5.12): R9 allowed this transfer inside the live delegation, so the session key signs it without the
   * wallet. [S] re-checks the digest and the policy snapshot itself; the chain's caveats bound it again. Then the same
   * receipt and K6 as a confirmed transaction.
   */
  async autoRedeem(s: Submission, signer: SignerAdapter): Promise<Submission> {
    if (s.flow.state !== 'AUTO_REDEEM' || !s.auto || !s.resolved) throw new Error('nothing to sign automatically');
    const digest = s.flow.redemptionDigest();
    if (digest !== s.auto.digest) throw new Error('the redemption is not the verified one');
    const active = this.activePermission();
    // Decision 4, built 2026-11-27: the vault is not the only record of a live permission. A delegation revoked in
    // MetaMask's own permissions screen is disabled on chain while the vault still lists it, so the chain is asked
    // first, before the session key signs anything with no prompt. A read that fails counts as disabled: nothing is
    // signed unchecked. What bounds a redemption is still the delegation's caveats, so this can only refuse, never widen.
    if (active && (await isDisabledOnChain(active.delegation, this.ethCall).catch(() => true))) {
      this.log.append({ request_id: s.request_id, event: 'permission.disabled_on_chain', data: { id: active.id } });
      s.flow.fail('OUTSIDE_DELEGATION');
      return { ...s, state: s.flow.state };
    }
    // Still inside the delegation now? Another payment may have used the period up since this one was built.
    const still = active !== null && active.id === s.permission_record?.id && (await withinDelegationScope(s.resolved, active, this.permissions)) === true;
    if (!still) {
      s.flow.fail('OUTSIDE_DELEGATION');
      return { ...s, state: s.flow.state };
    }
    let outcome: SignOutcome;
    try {
      outcome = await signer.sign({
        request_id: s.request_id, payload: s.auto.payload, approval_digest: digest,
        policy_snapshot: { status: 'ALLOW_AUTO', within_delegation_scope: true }, render_model: s.auto.render_model,
      });
    } catch (e) {
      devStep('error', () => ({ at: 'session signer', error: e instanceof Error ? { name: e.name, message: e.message, code: (e as { code?: string }).code } : String(e) }));
      s.flow.fail(e instanceof SignerError ? e.code : 'SIGNER_ERROR');
      return { ...s, state: s.flow.state };
    }
    devStep('signer', () => outcome);
    if (outcome.status !== 'SUBMITTED' || outcome.kind !== 'TX') {
      s.flow.fail('SIGNER_ERROR');
      return { ...s, state: s.flow.state };
    }
    this.log.append({ request_id: s.request_id, event: 'signed', data: { signer: signer.kind, payload: s.auto.payload, automatic: true, ...(outcome.raw_tx ? { raw_tx: outcome.raw_tx } : {}) } });
    return this.settle(s, s.auto.payload, outcome.tx_hash, signer.kind);
  }

  /** Keeps a grant K6 accepted. False (so the request fails) if the vault refuses it. */
  private storeGrant(s: Submission, via: 'TYPED_DATA' | 'ERC7715', delegation: Delegation, recipient_onchain: boolean): boolean {
    if (!s.permission || !this.permissions) return false;
    let rec;
    try {
      const asset = s.resolved?.slots.asset as { symbol: string; decimals?: number } | null | undefined;
      rec = this.permissions.store.add({ chain_id: s.permission.scope.chain_id, account: s.permission.scope.delegator, via, scope: s.permission.scope, delegation, recipient_onchain, ...(asset ? { asset: { symbol: asset.symbol, decimals: asset.decimals } } : {}), request_id: s.request_id });
    } catch (e) {
      devStep('error', () => ({ at: 'permission store', error: e instanceof Error ? e.message : String(e) }));
      return false;
    }
    // Outside the try: once the vault holds it, the grant stands; a log failure is not a reason to report it failed.
    this.log.append({ request_id: s.request_id, event: 'permission.granted', data: { id: rec.id, via, recipient_onchain } });
    return true;
  }

  /** Broadcast to on chain: the receipt, then K6 on the mined transaction (and, for a revoke, the chain's own answer). */
  private async settle(s: Submission, toSign: UnsignedPayload, tx_hash: Hex, signerKind: SignerAdapter['kind']): Promise<Submission> {
    // Who broadcast it. MetaMask uses whatever RPC it is set to; `wallet_route: gateway` only when the route probe saw
    // its reads reach this app's gateway, whose own egress rows then show where the broadcast went. Otherwise and the app's own broadcasts are in
    // the gateway's egress events for this request with the provider and whether Tor carried them (ui egress-ledger.ts).
    this.log.append({ request_id: s.request_id, event: 'egress', data: { purpose: 'broadcast', by: signerKind === 'MetaMask' ? 'wallet' : 'app', tx_hash, ...(signerKind === 'MetaMask' && this.walletOnGateway?.() === true ? { wallet_route: 'gateway' } : {}) } });

    const { receipt, lastError } = await this.waitForReceipt(tx_hash);
    devStep('receipt', () => receipt ?? { note: 'No receipt before the timeout.', ...(lastError ? { last_error: lastError } : {}) });
    if (receipt?.status !== '0x1') {
      // No receipt is not a revert: the transaction may still be pending, so say which one it was. When the RPCs
      // refused the last lookup (rate limit, used-up quota, no second provider to cross-check), "not mined" is unknown.
      s.flow.fail(receipt ? 'REVERTED' : lastError ? 'RECEIPT_UNAVAILABLE' : 'RECEIPT_TIMEOUT');
      return { ...s, state: s.flow.state, tx_hash };
    }
    // What became public: the same per-action list the confirmation screen showed (for an ERC-20 transfer it names the
    // token, the recipient and the amount, which sit in calldata, not in `to`/`value`). The generic list is the fallback.
    const disclosed = s.pending?.render_model.public_disclosure ?? s.auto?.render_model.public_disclosure;
    const public_fields = disclosed && disclosed.length > 0 ? [...disclosed] : ['from', 'to', 'value', 'gas', 'time'];
    // chain_id: on the local test chain (31337) nothing became public; the privacy receipt says so (ui privacy-receipt.ts).
    this.log.append({ request_id: s.request_id, event: 'on_chain', data: { tx_hash, block: receipt.blockNumber, public_fields, chain_id: this.settings.chain_id } });

    const rawFeeCap = s.pending?.render_model.max_fee_cap_wei ?? s.auto?.render_model.max_fee_cap_wei;
    const maxFeeCapWei = rawFeeCap !== undefined ? BigInt(rawFeeCap) : undefined;
    let post_verified = await this.registry.components.postVerify(toSign, tx_hash, maxFeeCapWei).catch(() => false);
    // A revoke is done when the DelegationManager says the delegation is disabled, not when a transaction mined.
    if (post_verified && s.resolved?.action === 'REVOKE_PERMISSION' && s.permission_record && this.permissions) {
      // Read until the chain shows it (a provider can lag the receipt by a block, BUGS #109). Unreadable or still live
      // after that is not proof of a revoke: the request fails K6 and the permission stays listed.
      post_verified = await waitUntilDisabled(s.permission_record.delegation, this.ethCall);
      if (post_verified) {
        this.permissions.store.markRevoked(s.permission_record.id, tx_hash);
        this.log.append({ request_id: s.request_id, event: 'permission.revoked', data: { id: s.permission_record.id, tx_hash } });
      }
    }
    if (post_verified) s.flow.postVerified();
    else s.flow.fail('K6_MISMATCH');
    return { ...s, state: s.flow.state, tx_hash, post_verified };
  }

  /** The receipt, or null at the deadline plus why the last lookup failed (null when the RPC answered "not mined yet"). */
  private async waitForReceipt(hash: Hex): Promise<{ receipt: { status: string; blockNumber: string } | null; lastError: string | null }> {
    if (!this.rpc) throw new Error('no RPC configured');
    const deadline = Date.now() + RECEIPT_TIMEOUT_MS;
    let wait = RECEIPT_POLL_MS;
    let lastError: string | null = null;
    while (Date.now() < deadline) {
      // A failed poll (429, timeout) is not an answer: the transaction is already out, so keep waiting until the deadline.
      let receipt: { status: string; blockNumber: string } | null = null;
      try {
        receipt = (await this.rpc.request({ method: 'eth_getTransactionReceipt', params: [hash] })) as typeof receipt;
        lastError = null;
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e);
      }
      if (receipt) return { receipt, lastError: null };
      await new Promise((r) => setTimeout(r, wait));
      wait = Math.min(wait * 2, RECEIPT_POLL_MAX_MS);
    }
    return { receipt: null, lastError };
  }
}

