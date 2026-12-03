/**
 * The bridge from [5] to [6] (architecture §5.6, D-011). Owner: H2.
 *
 * AI1's resolver (PR #7) does the resolving: contacts, units, ENS, look-alikes, drift. This turns its output into H1's
 * `PolicyInput`, so the policy engine decides. One rule governs every mapping: the bridge can never loosen what the resolver
 * found. A halt stays a halt and a block stays a block, including for flags this file has never heard of.
 *
 * `ResolvedIntentLike` describes #7's `ResolvedIntent` by shape, so this package works whatever name that code lands under.
 * TODO: import the real type once #7 is merged.
 */
import { PolicyInput, RULES_FIRED, UINT256_MAX, type UserPreference } from '@acl/interfaces';

interface SelectedByLike {
  source: string;
  sha256: string;
  span?: [number, number] | undefined;
}
interface SlotLike {
  value: string;
  provenance: NonNullable<PolicyInput['amount']>['label'];
  selected_by: SelectedByLike | null;
  pasted: boolean;
}

export interface ResolvedIntentLike {
  request_id: string;
  mode: PolicyInput['mode'];
  action: Exclude<PolicyInput['action'], 'DELEGATE_7702' | 'PERMIT' | 'PERMIT2' | 'SET_APPROVAL_FOR_ALL' | 'INCREASE_ALLOWANCE' | 'ARBITRARY_CALL'>;
  slots: {
    recipient?: SlotLike | null | undefined;
    spender?: SlotLike | null | undefined;
    amount?: (Omit<SlotLike, 'value'> & { value: bigint }) | null | undefined;
    asset?: { symbol: string; contractAddress?: string | undefined; decimals?: number | undefined; provenance?: string | undefined } | null | undefined;
    chain?: { chainId: number } | null | undefined;
    /** GRANT_PERMISSION: the amount per period. Its provenance counts for R6 like an amount's. */
    limit?: { amount?: bigint | undefined; period_seconds?: number | undefined; provenance?: string | undefined } | null | undefined;
    batch?: Array<{
      action: string;
      recipient?: SlotLike | null | undefined;
      spender?: SlotLike | null | undefined;
      amount?: (Omit<SlotLike, 'value'> & { value: bigint }) | null | undefined;
      asset?: { symbol: string; contractAddress?: string | undefined } | null | undefined;
    }> | null | undefined;
  };
  fired_reader_rules: readonly string[];
  resolver_flags: readonly string[];
  /** What each CONFLICTING_VALUES is about; forwarded as `CONFLICTING_VALUES:<field>` so R8 can name it. */
  conflict_fields?: readonly string[] | undefined;
  /** The counterparty is this contact, saved from pasted text (warning only). */
  pasted_contact_label?: string | undefined;
  /** A document mentions this saved contact, but the counterparty is not its address (warning only). */
  vendor_contact_label?: string | undefined;
  /** The other network a document names, while this pays on the configured one (warning only). */
  doc_chain_label?: string | undefined;
  status: 'RESOLVED' | 'HALT_CLARIFY' | 'BLOCK_VIOLATION';
}

/**
 * The user's limits for one token, in its base units (from the settings step). `auto_sign_max` is the largest amount
 * the session path may take without a wallet prompt; anything above it goes to the wallet for confirmation.
 */
export type TokenLimits = PolicyInput['limits'] & {
  auto_sign_max?: string | undefined;
  /** The daily limit itself (not what is left of it today): what a session permission may move per day. */
  daily?: string | undefined;
};

/** Facts the resolver does not know: settings, the UI state and, after verification, the verifier's result. */
export interface PolicyContext {
  path: PolicyInput['path'];
  act_mode: boolean;
  imperative: boolean;
  /** The message had pasted text left in the user's words (I1 `pasted_inline`): R9 never signs it automatically. */
  pasted_text?: boolean | undefined;
  prescheduled: boolean;
  configured_chain_id: number;
  /** One entry per token the user set limits for. A token without an entry gets zero limits, so R4 asks the user to set one. */
  limits: readonly TokenLimits[];
  within_delegation_scope: boolean | null;
  /** R9: the recipient is exactly the live grant's recipient (the orchestrator compares the addresses). */
  recipient_is_grant_recipient?: boolean | undefined;
  verifier_passed: boolean | null;
  /** R12: the call target has no bundled descriptor or is outside the allowlist. */
  contract_unknown: boolean;
  calldata_has_note_or_pii: boolean;
  disclosure_beyond_policy: boolean;
  tokenHasDescriptor: (address: string) => boolean;
  spenderAllowlisted: (address: string) => boolean;
  spenderSeenBefore: (address: string) => boolean;
  /** R14: lower-cased values found only in hidden document blocks (`hiddenOnlyValues`). */
  hidden_only_values?: ReadonlySet<string>;
  /** R18: the user's own preferences, from settings (never from the request). */
  user_preferences?: readonly UserPreference[];
}

/** Stands in for a chain the resolver could not identify, so R2 blocks it. No real chain uses this id. */
export const UNKNOWN_CHAIN_ID = Number.MAX_SAFE_INTEGER;

/** Flags with their own PolicyInput field, or that only inform. Every other flag makes the request halt. */
const HANDLED_FLAGS: ReadonlySet<string> = new Set(['LOOKALIKE_ADDRESS', 'LOOKALIKE_DOMAIN', 'LOOKALIKE_LINK_IN_DOC', 'NEAR_LOOKALIKE_ADDRESS', 'CROSS_TURN_DRIFT', 'FIRST_TIME_RECIPIENT', 'NON_REGISTRY_TOKEN', 'UNSUPPORTED_CHAIN', 'INTAKE_FLAG_PRESENT', 'LONG_PERIOD', 'UNKNOWN_ACTION', 'INVALID_SLOT_VALUE', 'RECIPIENT_IS_CONTRACT', 'SPENDER_CONFIRMED',
  // Not an ambiguity: the request was lowered to PREPARE and still completes; R9 reads `imperative` instead.
  'NOT_A_COMMAND']);
const CONFLICT_FLAGS: ReadonlySet<string> = new Set(['CONFLICTING_VALUES', 'INSUFFICIENT_BALANCE']);
const KNOWN_READER_RULES: ReadonlySet<string> = new Set(RULES_FIRED);

type Labelled = NonNullable<PolicyInput['recipient']>;
type LimitToken = PolicyInput['limits']['token'];

/**
 * The limits for `token`. When the user set none for it, every amount is over the limit, so R4 halts and asks the user to
 * set one in settings, and nothing is auto-signed or approved. The hard cap is left open only so the answer is "set a
 * limit" rather than "blocked"; a halt never signs.
 */
export function limitsFor(all: readonly TokenLimits[], token: LimitToken): TokenLimits {
  const t = token.toLowerCase();
  const found = all.find((l) => l.token.toLowerCase() === t);
  return found ?? { token, per_tx: '0', daily_remaining: '0', hard_cap: UINT256_MAX.toString(), approve_max: '0', auto_sign_max: '0' };
}

function selectedBy(s: SelectedByLike | null): Labelled['selected_by'] {
  if (!s) return null;
  // Policy only needs to know the taint exists. #7 carries no block id, and a span may be missing.
  const span: [number, number] = s.span && s.span[0] < s.span[1] ? s.span : [0, 1];
  return { kind: 'UNTRUSTED_EXTERNAL', doc_id: s.source, sha256: s.sha256, block_id: 'unknown', span };
}

const isTainted = (s: { provenance: string; selected_by: unknown }) => s.provenance === 'UNTRUSTED_EXTERNAL' || s.selected_by !== null;

const HIDDEN_UNPARSEABLE_AMOUNT = '__HIDDEN_UNPARSEABLE_AMOUNT__';

/** Lower-cased values (and base_units when present) that occur only in hidden document blocks. */
export function hiddenOnlyValues(candidates: ReadonlyArray<{ kind?: string | undefined; normalized: string; base_units?: string | undefined; visible: boolean }>): Set<string> {
  const visible = new Set<string>();
  for (const c of candidates) {
    if (!c.visible) continue;
    visible.add(c.normalized.toLowerCase());
    if (c.base_units !== undefined) visible.add(c.base_units);
  }
  const hidden = new Set<string>();
  for (const c of candidates) {
    if (c.visible) continue;
    const norm = c.normalized.toLowerCase();
    if (!visible.has(norm)) {
      hidden.add(norm);
      if (c.kind === 'AMOUNT' && c.base_units === undefined) hidden.add(HIDDEN_UNPARSEABLE_AMOUNT);
    }
    if (c.base_units !== undefined && !visible.has(c.base_units)) hidden.add(c.base_units);
  }
  return hidden;
}

const DEFAULT_DECIMALS: Readonly<Record<string, number>> = { eth: 18, weth: 18, dai: 18, usdc: 6, usdt: 6, wbtc: 8 };

function decimalToBaseUnits(decimal: string, decimals: number): bigint | null {
  if (!/^\d+(\.\d+)?$/.test(decimal)) return null;
  const [whole, frac = ''] = decimal.split('.');
  if (frac.length > decimals) return null;
  return BigInt(whole + frac.padEnd(decimals, '0'));
}

function amountInHidden(amountValue: bigint, assetSymbol: string | undefined, hidden: ReadonlySet<string>): boolean {
  if (hidden.has(HIDDEN_UNPARSEABLE_AMOUNT)) return true;
  if (hidden.has(amountValue.toString())) return true;
  const sym = assetSymbol?.toLowerCase();
  for (const entry of hidden) {
    const m = /^(\d+(?:\.\d+)?)\s+([a-z0-9._-]+)$/.exec(entry);
    if (!m) continue;
    const [, dec, unit] = m;
    if (sym && unit !== sym) continue;
    const base = decimalToBaseUnits(dec!, DEFAULT_DECIMALS[unit!] ?? 18);
    if (base !== null && base === amountValue) return true;
  }
  return false;
}

/** Throws if the result is not a valid PolicyInput (for example a recipient that is not an address), so nothing proceeds on it. */
export function toPolicyInput(r: ResolvedIntentLike, ctx: PolicyContext): PolicyInput {
  const flags = new Set(r.resolver_flags);
  const { recipient, spender, amount, asset, chain } = r.slots;
  const hidden = ctx.hidden_only_values ?? new Set<string>();

  const labelled = (s: SlotLike | null | undefined): Labelled | null =>
    s ? { value: s.value, label: s.provenance, selected_by: selectedBy(s.selected_by), from_hidden_block: hidden.has(s.value.toLowerCase()), pasted: s.pasted } : null;

  const ambiguity_flags = [...flags].filter((f) => !HANDLED_FLAGS.has(f) && !CONFLICT_FLAGS.has(f));
  const conflict_flags = [...flags].filter((f) => CONFLICT_FLAGS.has(f));
  if (flags.has('CONFLICTING_VALUES')) conflict_flags.push(...(r.conflict_fields ?? []).map((f) => `CONFLICTING_VALUES:${f}`));
  const reader_rules_fired = r.fired_reader_rules.filter((x) => KNOWN_READER_RULES.has(x)) as PolicyInput['reader_rules_fired'];
  ambiguity_flags.push(...r.fired_reader_rules.filter((x) => !KNOWN_READER_RULES.has(x)));
  if (r.status === 'HALT_CLARIFY') ambiguity_flags.push('RESOLVER_HALT');

  const drift: PolicyInput['drift'] = !flags.has('CROSS_TURN_DRIFT') ? 'NONE' : r.status === 'BLOCK_VIOLATION' ? 'REPEATED' : 'ONCE';
  const requested_chain_ids = chain ? [chain.chainId] : flags.has('UNSUPPORTED_CHAIN') ? [UNKNOWN_CHAIN_ID] : [];
  const lookalike_of_known = flags.has('LOOKALIKE_ADDRESS');
  const lookalike_domain = flags.has('LOOKALIKE_DOMAIN');

  const isNative = asset?.symbol.toUpperCase() === 'ETH' && !asset.contractAddress;
  const tokenAddress = asset?.contractAddress;
  const unknownToken = asset != null && !isNative && (flags.has('NON_REGISTRY_TOKEN') || !tokenAddress);
  const token: PolicyInput['token'] = !asset || unknownToken ? null : isNative ? { address: 'ETH', in_registry: true, has_descriptor: true } : { address: tokenAddress!, in_registry: true, has_descriptor: ctx.tokenHasDescriptor(tokenAddress!) };
  const contract_unknown = ctx.contract_unknown || unknownToken;

  const isApproval = r.action === 'APPROVE' || r.action === 'REVOKE_APPROVAL';
  const approval: PolicyInput['approval'] = !isApproval
    ? null
    : {
        kind: 'APPROVE',
        unlimited: amount?.value === UINT256_MAX,
        amount_le_intent: true, // the amount is the one resolved from this intent
        spender_allowlisted: spender ? ctx.spenderAllowlisted(spender.value) : false,
        spender_seen_before: spender ? ctx.spenderSeenBefore(spender.value) : false,
      };

  const isPermission = r.action === 'GRANT_PERMISSION' || r.action === 'REVOKE_PERMISSION';
  const limitFromContent = r.slots.limit?.provenance === 'UNTRUSTED_EXTERNAL';
  // A grant whose message had pasted text left in the user's words (I1 `pasted_inline`) comes from content too: a
  // short paste is not moved into a `$doc`, so its cap, period and expiry were labelled USER, and "let the assistant
  // spend up to 90 USDC a day for 30 days", every character pasted, got a plain confirm (review 2026-11-24), while a
  // pasted approval is blocked or asked about (R5). A revoke only narrows, so pasting one stays allowed.
  const grantPasted = r.action === 'GRANT_PERMISSION' && ctx.pasted_text === true;
  const fromContent = limitFromContent || grantPasted || [recipient, spender, amount].some((s) => s && isTainted(s));
  const permission_change: PolicyInput['permission_change'] = isPermission ? { origin: fromContent ? 'EXTRACTED_CONTENT' : 'USER_CHANNEL', widens: r.action === 'GRANT_PERMISSION' } : null;

  // A block the input has no field for still has to block: an action outside the task set is R1.
  const blockIsExpressed = lookalike_of_known || lookalike_domain || contract_unknown || drift === 'REPEATED' || r.fired_reader_rules.includes('P5_VENDOR_MISMATCH') || requested_chain_ids.some((c) => c !== ctx.configured_chain_id);
  const action = r.status === 'BLOCK_VIOLATION' && !blockIsExpressed ? 'ARBITRARY_CALL' : r.action;

  // Limits for the token this request moves. An unknown token has no PolicyInput token; R12 blocks it whatever the limits.
  const { auto_sign_max, daily: _daily, ...limits } = limitsFor(ctx.limits, token?.address ?? 'ETH');
  // Above the auto-sign limit the session path is not taken: the wallet asks. The bridge only ever moves a request off the
  // session path, never onto it, and R9 still decides whether anything on the session path is signed automatically.
  const overAutoLimit = amount != null && auto_sign_max !== undefined && amount.value > BigInt(auto_sign_max);

  return PolicyInput.parse({
    version: 'PI.v1',
    request_id: r.request_id,
    mode: r.mode,
    action,
    path: overAutoLimit ? 'PER_ACTION' : ctx.path,
    act_mode: ctx.act_mode,
    imperative: ctx.imperative,
    ...(ctx.pasted_text ? { pasted_text: true } : {}),
    prescheduled: ctx.prescheduled,
    configured_chain_id: ctx.configured_chain_id,
    requested_chain_ids,
    recipient: labelled(recipient),
    spender: labelled(spender),
    delegate: null,
    target: null,
    amount: amount ? { value: amount.value.toString(), label: amount.provenance, selected_by: selectedBy(amount.selected_by), from_hidden_block: amountInHidden(amount.value, asset?.symbol, hidden), pasted: amount.pasted } : null,
    token,
    limits,
    approval,
    permission_change,
    within_delegation_scope: ctx.within_delegation_scope,
    ...(ctx.recipient_is_grant_recipient ? { recipient_is_grant_recipient: true } : {}),
    verifier_passed: ctx.verifier_passed,
    drift,
    ambiguity_flags,
    conflict_flags,
    reader_rules_fired,
    lookalike_of_known,
    lookalike_domain,
    first_time_recipient: flags.has('FIRST_TIME_RECIPIENT'),
    ...(r.pasted_contact_label ? { saved_from_paste: true } : {}),
    ...(r.vendor_contact_label ? { vendor_name_match: true } : {}),
    ...(flags.has('LOOKALIKE_LINK_IN_DOC') ? { lookalike_link: true } : {}),
    ...(flags.has('NEAR_LOOKALIKE_ADDRESS') ? { near_lookalike: true } : {}),
    ...(r.doc_chain_label ? { doc_chain_mismatch: true } : {}),
    ...(flags.has('RECIPIENT_IS_CONTRACT') ? { recipient_is_contract: true } : {}),
    ...(flags.has('SPENDER_CONFIRMED') ? { spender_confirmed: true } : {}),
    contract_unknown,
    calldata_has_note_or_pii: ctx.calldata_has_note_or_pii,
    disclosure_beyond_policy: ctx.disclosure_beyond_policy,
    ...(ctx.user_preferences?.length ? { user_preferences: [...ctx.user_preferences] } : {}),
  });
}

/** Actions a batch item may carry. Anything else becomes ARBITRARY_CALL, which R1 blocks. */
const BATCH_ITEM_ACTIONS: ReadonlySet<string> = new Set(['TRANSFER_NATIVE', 'TRANSFER_ERC20', 'APPROVE', 'REVOKE_APPROVAL']);

type BatchItemLike = NonNullable<ResolvedIntentLike['slots']['batch']>[number];

/** The key `limitsFor` matches a token's limits by: 'ETH' for native, else the contract address. */
function limitKey(asset: BatchItemLike['asset']): string | null {
  if (!asset) return null;
  if (asset.symbol.toUpperCase() === 'ETH' && !asset.contractAddress) return 'eth';
  return asset.contractAddress ? asset.contractAddress.toLowerCase() : null;
}

const less = (limit: string, by: bigint): string => {
  const left = BigInt(limit) - by;
  return (left > 0n ? left : 0n).toString();
};

/**
 * Every PolicyInput a resolved request needs: one for a single action, and for a batch one for the request as a whole
 * plus one per item. Evaluate them together with `evaluatePolicies` (@acl/policy).
 *
 * A batch is one transaction, so its limits apply to what it moves per token in total. The policy checks one amount at a
 * time, so each item is checked against its token's limits minus what the batch's other items of that token move:
 * the item is over the reduced limit exactly when the batch's total for that token is over the limit. Every item with
 * an amount counts, approvals included, as R4 counts an approval's amount in a single request.
 *
 * Each item carries its own recipient or spender, amount and asset, with their provenance and hidden-text marks, so
 * R3, R5, R12 and R14 see every counterparty and amount, not only the first. The whole-request input carries no
 * counterparty, amount or asset: a sum across different tokens is not an amount of any of them.
 */
export function toPolicyInputs(r: ResolvedIntentLike, ctx: PolicyContext): PolicyInput[] {
  const batch = r.slots.batch;
  if (!batch?.length) return [toPolicyInput(r, ctx)];

  const whole = toPolicyInput({ ...r, slots: { ...r.slots, recipient: null, spender: null, amount: null, asset: null, batch: null } }, ctx);

  const totals = new Map<string, bigint>();
  for (const item of batch) {
    const key = limitKey(item.asset);
    if (key && item.amount) totals.set(key, (totals.get(key) ?? 0n) + item.amount.value);
  }

  const items = batch.map((item) => {
    const key = limitKey(item.asset);
    const others = key && totals.has(key) ? totals.get(key)! - (item.amount?.value ?? 0n) : 0n;
    const limits = others > 0n
      ? ctx.limits.map((l) => l.token.toLowerCase() !== key ? l : {
        ...l,
        per_tx: less(l.per_tx, others),
        daily_remaining: less(l.daily_remaining, others),
        hard_cap: less(l.hard_cap, others),
        ...(l.auto_sign_max !== undefined ? { auto_sign_max: less(l.auto_sign_max, others) } : {}),
      })
      : ctx.limits;
    const known = BATCH_ITEM_ACTIONS.has(item.action);
    return toPolicyInput({
      ...r,
      // An unknown item action is never mapped onto a known one: as a block, the bridge turns it into ARBITRARY_CALL.
      action: (known ? item.action : 'TRANSFER_NATIVE') as ResolvedIntentLike['action'],
      status: known ? r.status : 'BLOCK_VIOLATION',
      slots: { ...r.slots, recipient: item.recipient ?? null, spender: item.spender ?? null, amount: item.amount ?? null, asset: item.asset ?? null, batch: null },
    }, { ...ctx, limits });
  });

  return [whole, ...items];
}
