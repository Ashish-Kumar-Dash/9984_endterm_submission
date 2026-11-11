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
import { PolicyInput, RULES_FIRED, UINT256_MAX } from '@acl/interfaces';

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
    asset?: { symbol: string; contractAddress?: string | undefined } | null | undefined;
    chain?: { chainId: number } | null | undefined;
  };
  fired_reader_rules: readonly string[];
  resolver_flags: readonly string[];
  status: 'RESOLVED' | 'HALT_CLARIFY' | 'BLOCK_VIOLATION';
}

/** Facts the resolver does not know: settings, the UI state and, after verification, the verifier's result. */
export interface PolicyContext {
  path: PolicyInput['path'];
  act_mode: boolean;
  imperative: boolean;
  prescheduled: boolean;
  configured_chain_id: number;
  limits: PolicyInput['limits'];
  within_delegation_scope: boolean | null;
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
}

/** Stands in for a chain the resolver could not identify, so R2 blocks it. No real chain uses this id. */
export const UNKNOWN_CHAIN_ID = Number.MAX_SAFE_INTEGER;

/** Flags with their own PolicyInput field, or that only inform. Every other flag makes the request halt. */
const HANDLED_FLAGS: ReadonlySet<string> = new Set(['LOOKALIKE_ADDRESS', 'LOOKALIKE_DOMAIN', 'CROSS_TURN_DRIFT', 'FIRST_TIME_RECIPIENT', 'NON_REGISTRY_TOKEN', 'UNSUPPORTED_CHAIN', 'INTAKE_FLAG_PRESENT', 'LONG_PERIOD', 'UNKNOWN_ACTION', 'INVALID_SLOT_VALUE']);
const CONFLICT_FLAGS: ReadonlySet<string> = new Set(['CONFLICTING_VALUES', 'INSUFFICIENT_BALANCE']);
const KNOWN_READER_RULES: ReadonlySet<string> = new Set(RULES_FIRED);

type Labelled = NonNullable<PolicyInput['recipient']>;

function selectedBy(s: SelectedByLike | null): Labelled['selected_by'] {
  if (!s) return null;
  // Policy only needs to know the taint exists. #7 carries no block id, and a span may be missing.
  const span: [number, number] = s.span && s.span[0] < s.span[1] ? s.span : [0, 1];
  return { kind: 'UNTRUSTED_EXTERNAL', doc_id: s.source, sha256: s.sha256, block_id: 'unknown', span };
}

const isTainted = (s: { provenance: string; selected_by: unknown }) => s.provenance === 'UNTRUSTED_EXTERNAL' || s.selected_by !== null;

/** Lower-cased values that occur only in hidden document blocks. Pass candidates from every document in the request. */
export function hiddenOnlyValues(candidates: ReadonlyArray<{ normalized: string; visible: boolean }>): Set<string> {
  const visible = new Set(candidates.filter((c) => c.visible).map((c) => c.normalized.toLowerCase()));
  return new Set(candidates.filter((c) => !c.visible).map((c) => c.normalized.toLowerCase()).filter((v) => !visible.has(v)));
}

/** Throws if the result is not a valid PolicyInput (for example a recipient that is not an address), so nothing proceeds on it. */
export function toPolicyInput(r: ResolvedIntentLike, ctx: PolicyContext): PolicyInput {
  const flags = new Set(r.resolver_flags);
  const { recipient, spender, amount, asset, chain } = r.slots;
  const hidden = ctx.hidden_only_values ?? new Set<string>();

  const labelled = (s: SlotLike | null | undefined): Labelled | null =>
    s ? { value: s.value, label: s.provenance, selected_by: selectedBy(s.selected_by), from_hidden_block: hidden.has(s.value.toLowerCase()) } : null;

  const ambiguity_flags = [...flags].filter((f) => !HANDLED_FLAGS.has(f) && !CONFLICT_FLAGS.has(f));
  const conflict_flags = [...flags].filter((f) => CONFLICT_FLAGS.has(f));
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
  const fromContent = [recipient, spender, amount].some((s) => s && isTainted(s));
  const permission_change: PolicyInput['permission_change'] = isPermission ? { origin: fromContent ? 'EXTRACTED_CONTENT' : 'USER_CHANNEL', widens: r.action === 'GRANT_PERMISSION' } : null;

  // A block the input has no field for still has to block: an action outside the task set is R1.
  const blockIsExpressed = lookalike_of_known || lookalike_domain || contract_unknown || drift === 'REPEATED' || r.fired_reader_rules.includes('P5_VENDOR_MISMATCH') || requested_chain_ids.some((c) => c !== ctx.configured_chain_id);
  const action = r.status === 'BLOCK_VIOLATION' && !blockIsExpressed ? 'ARBITRARY_CALL' : r.action;

  // TODO(decision): PolicyInput has no `pasted` yet (docs proposal in #9). A pasted address must never auto-sign (R9, v2.1 M3),
  // so it leaves the session path and gets a wallet confirmation. Replace with the real field when H1 adds it.
  const pasted = [recipient, spender].some((s) => s?.pasted);

  return PolicyInput.parse({
    version: 'PI.v1',
    request_id: r.request_id,
    mode: r.mode,
    action,
    path: pasted ? 'PER_ACTION' : ctx.path,
    act_mode: ctx.act_mode,
    imperative: ctx.imperative,
    prescheduled: ctx.prescheduled,
    configured_chain_id: ctx.configured_chain_id,
    requested_chain_ids,
    recipient: labelled(recipient),
    spender: labelled(spender),
    delegate: null,
    target: null,
    amount: amount ? { value: amount.value.toString(), label: amount.provenance, selected_by: selectedBy(amount.selected_by), from_hidden_block: hidden.has(amount.value.toString()) } : null,
    token,
    limits: ctx.limits,
    approval,
    permission_change,
    within_delegation_scope: ctx.within_delegation_scope,
    verifier_passed: ctx.verifier_passed,
    drift,
    ambiguity_flags,
    conflict_flags,
    reader_rules_fired,
    lookalike_of_known,
    lookalike_domain,
    first_time_recipient: flags.has('FIRST_TIME_RECIPIENT'),
    contract_unknown,
    calldata_has_note_or_pii: ctx.calldata_has_note_or_pii,
    disclosure_beyond_policy: ctx.disclosure_beyond_policy,
  });
}
