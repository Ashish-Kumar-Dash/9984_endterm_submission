/**
 * Real components (§15). One adapter per owner's package, in the shape `createRegistry` expects, so
 * `config/components.json` can switch any of them on without touching the pipeline.
 *
 * An adapter only translates: it changes representation (bigint vs base-unit string, `Address` vs `string`) and
 * supplies settings the component cannot know. It never makes a policy decision and never relaxes one — anything that
 * looks like a decision belongs in [6], and anything derived from request content must come through [5].
 *
 * Two deliberate restrictions in this first wiring, both recorded in the README:
 *   - Documents are not attached yet. `understand` forwards whatever `SanitizeInput` carries, which the UI does not
 *     populate, so text-only (T1) is the path that runs end to end. The sanitiser's quarantined docs still need
 *     `@acl/docnorm` + `@acl/candidates` in front of [4]; that is the next step, not a missing contract.
 *   - Simulation is not a fork. `simulateAndVerify` is given no `simulatedStateDiff`, so K2 sees an empty diff. That
 *     is honest (nothing was simulated) rather than a fabricated pass, and it is why `verified` currently rests on
 *     K1/K3/K5.
 */
import { compileAssertionSpec } from '@acl/assertions';
import { compileAndBuildAction, type CallObject } from '@acl/builder';
import type { NetworkConfig } from '@acl/config';
import { UnsignedPayload, type AssertionSpec, type IntentIR, type SanitizedIntake, type SimulatedBundle } from '@acl/interfaces';
import type { TokenLimits } from '@acl/resolver-bridge';
import { Sanitizer, type ContactEntry } from '@acl/sanitizer';
import { simulateAndVerify, verifyK6MinedTransaction } from '@acl/verifier';
import {
  HardenedLLMClient,
  runAccessLayer,
  type Candidate,
  type ClarificationResolution,
  type EgressApproval,
  type NormalisedDoc,
  type ProviderSettings,
  type ResolverEnvironment,
} from '@acl/wallet-access-layer';
import { getAddress, type Address, type Hex } from 'viem';
import type { BuildContext, Components, Resolved, SanitizeInput } from './registry.ts';

/** How the builder and the assertion compiler address native ETH. */
export const NATIVE_TOKEN: Address = '0x0000000000000000000000000000000000000000';

/** Actions [7] and [8] can handle. Anything else is refused by returning null, never by guessing. */
const BUILDABLE = new Set(['TRANSFER_NATIVE', 'TRANSFER_ERC20', 'APPROVE', 'REVOKE_APPROVAL']);
type BuildableAction = 'TRANSFER_NATIVE' | 'TRANSFER_ERC20' | 'APPROVE' | 'REVOKE_APPROVAL';

/** The four slots [7]/[8]/[9] read, or null when the request does not carry them. Pure projection of [5]'s output. */
function actionSlots(resolved: Resolved, ctx: BuildContext) {
  const { recipient, spender, amount, asset, chain } = resolved.slots;
  if (!BUILDABLE.has(resolved.action)) return null;
  const counterparty = recipient ?? spender;
  if (!counterparty || !amount) return null;
  const isNative = resolved.action === 'TRANSFER_NATIVE';
  if (!isNative && !asset?.contractAddress) return null;
  return {
    action: resolved.action as BuildableAction,
    user: getAddress(ctx.from),
    token: isNative ? NATIVE_TOKEN : getAddress(asset!.contractAddress!),
    counterparty: getAddress(counterparty.value),
    amount: amount.value,
    chainId: chain?.chainId ?? ctx.chain_id,
  };
}

/** `calls` as the builder returns them (bigint) to I5 `Call` (base-unit decimal string). */
const toPayloadCalls = (calls: readonly CallObject[]) => calls.map((c) => ({ to: c.to, value: c.value.toString(), data: c.data }));
/** The reverse, for K6: the mined transaction is compared against the payload that was verified. */
const toCallObjects = (calls: ReadonlyArray<{ to: string; value: string; data: string }>): CallObject[] =>
  calls.map((c) => ({ to: getAddress(c.to), value: BigInt(c.value), data: c.data as Hex }));

/** Everything [7] needs beyond the resolved slots, assembled from settings only (I-E2). */
function builderInput(slots: NonNullable<ReturnType<typeof actionSlots>>, ctx: BuildContext) {
  return {
    action: slots.action,
    user: slots.user,
    tokenAddress: slots.token,
    recipientOrSpender: slots.counterparty,
    amountBaseUnits: slots.amount,
    ethGasBudgetWei: ctx.eth_gas_budget_wei,
    expectedUserCodeHash: ctx.expected_user_code_hash,
    assertionContractAddress: getAddress(ctx.assertion_contract ?? NATIVE_TOKEN),
    registryTokens: ctx.registry_tokens.map((t) => getAddress(t)),
    knownSpenders: ctx.known_spenders.map((s) => getAddress(s)),
    // No assertion contract on this network means no atomic batch to wrap: the request runs simulation-only.
    atomicSupported: ctx.atomic_supported && ctx.assertion_contract !== null,
  };
}

/** How [3] and [4] reach the model server. Everything here is a setting, never request content. */
export interface ModelClientOptions {
  /**
   * The model server's API key. llama-server requires one (§5.15), so leaving it out is refused by the client's own
   * constructor rather than here: a request must never reach an unauthenticated local port.
   */
  apiKey?: string;
  /** Model profile id, e.g. 'qwen3-4b-2507'. Picks the prompts and keys the record/replay fingerprint (D-026). */
  profileId?: string;
  /** Where requests go. Default: llama-server on 127.0.0.1:8080. `providerFromEnv()` reads the ACL_LLM_* variables. */
  provider?: ProviderSettings;
  /**
   * The user's "local model only" privacy setting (`@acl/settings`). Default true: a provider whose prompts leave the
   * machine is refused unless the caller has decided otherwise.
   */
  localOnly?: boolean;
  /** Required when the provider does leave the device: shows the exact request and returns true to send it. */
  approveEgress?: EgressApproval;
}

/**
 * The two clients the access layer needs. One per role, so the planner's and the reader's record/replay state stay
 * separate, and so a future change to one channel cannot silently move the other.
 *
 * Without these, `IntentCompiler` has no client, every `compileIntent` throws, and the planner returns its CLARIFY
 * fallback - which looks like a model that cannot understand the user rather than a pipeline that was never wired.
 */
export function createModelClients(opts: ModelClientOptions = {}): { planner: HardenedLLMClient; reader: HardenedLLMClient } {
  const config = {
    ...(opts.provider ? { provider: opts.provider } : {}),
    ...(opts.apiKey !== undefined ? { apiKey: opts.apiKey } : {}),
    ...(opts.profileId ? { profileId: opts.profileId } : {}),
    ...(opts.approveEgress ? { approveEgress: opts.approveEgress } : {}),
    localOnly: opts.localOnly ?? true,
  };
  return { planner: new HardenedLLMClient(config), reader: new HardenedLLMClient(config) };
}

export interface RealOptions {
  /** One Sanitizer per conversation: it holds the handle allocator and the BIP-39 cross-turn carry. */
  sanitizer: Sanitizer;
  /**
   * The model clients [3] and [4] call, from `createModelClients`. Absent means no model is reachable: the planner
   * cannot compile an intent and every request ends in CLARIFY. That is the honest outcome, not a crash - but it is
   * also why a demo that forgets this looks like a broken model.
   */
  llm?: { planner: HardenedLLMClient; reader: HardenedLLMClient };
  /** [5]'s injected world: address book, ENS map, balances, token registry. No RPC of its own. */
  resolverEnv: ResolverEnvironment;
  /** Chain name the resolver and reader compare against, e.g. 'anvil' or 'sepolia'. */
  configuredChain: string;
  /** Contracts [9] treats as known for `UNKNOWN_CONTRACT` (bundled registry, not simulation). */
  knownContracts: readonly string[];
  /** Reads the mined transaction for K6. */
  getTransaction: (hash: Hex) => Promise<{ chainId: number; to: Address | null; value: bigint; input: Hex } | null>;
  /** Model profile id, e.g. 'qwen3-4b-2507'. Absent means the access layer's own default. */
  profile?: string;
}

/**
 * The real components. `createRegistry(config, stubs, createReal(opts))` switches on whichever ones the config names;
 * the others keep their stub, and the audit log marks every event a stub produced.
 */
export function createReal(opts: RealOptions): Components {
  const sanitizer: Components['sanitizer'] = (input: SanitizeInput): SanitizedIntake => {
    // The real [1a] takes typed/pasted runs, not character offsets: offsets do not survive normalisation and
    // redaction (§5.2, v2.1 M3). A caller that has no paste events sends one typed segment.
    const segments = input.segments ?? [{ text: input.text, pasted: false }];
    return opts.sanitizer.sanitize({ request_id: input.request_id, turn: input.turn, text: input.text, segments }).intake;
  };

  const understand: Components['understand'] = async (intake, ctx) => {
    let proposed: IntentIR | undefined;
    // The registry keeps documents opaque so it does not have to depend on AI2's packages; this is the one place that
    // names their real types, where the orchestrator hands them to [4].
    const docs = [...ctx.docs] as NormalisedDoc[];
    const candidates = [...ctx.candidates] as Candidate[];
    const resolved = await runAccessLayer(intake, docs, candidates, ctx.turn, {
      resolverEnv: opts.resolverEnv,
      configuredChain: opts.configuredChain,
      ...(opts.profile ? { profile: opts.profile } : {}),
      // [3] and [4]. Without them the planner throws on every request and falls back to CLARIFY.
      ...(opts.llm ? { plannerClient: opts.llm.planner, readerClient: opts.llm.reader } : {}),
      clarifications: [...ctx.clarifications] as ClarificationResolution[],
      // Copied, because the clarification-binding pass rewrites slots on the same object afterwards and the audit
      // log records what the model proposed, not what the binding pass made of it.
      onIntentCompiled: (intent) => { proposed = structuredClone(intent); },
    });
    if (!proposed) throw new Error('access layer did not report the proposed intent');
    // No cast: [5]'s `ResolvedIntent` must satisfy the `ResolvedIntentLike` contract the policy bridge reads. If this
    // stops compiling, the two have drifted and the bridge is the thing to fix, not this line.
    return { intent: proposed, resolved };
  };

  const assertions: Components['assertions'] = (resolved, ctx) => {
    const slots = actionSlots(resolved, ctx);
    // A spec is only compiled when it can actually be enforced: it reaches the chain as [assertPre, action, assertPost]
    // in one atomic batch. Without an assertion contract, or on a wallet that cannot batch atomically, returning a spec
    // would make the confirmation screen drop its "Simulation-only" line and claim postconditions nothing checks.
    if (!slots || ctx.assertion_contract === null || !ctx.atomic_supported) return null;
    return compileAssertionSpec({
      taskKind: slots.action === 'APPROVE' ? 'APPROVE' : slots.action === 'REVOKE_APPROVAL' ? 'REVOKE' : 'TRANSFER',
      user: slots.user,
      token: slots.token,
      recipientOrSpender: slots.counterparty,
      amount: slots.amount.toString(),
      ethGasBudget: ctx.eth_gas_budget_wei.toString(),
      expectedCodeHash: ctx.expected_user_code_hash,
      registryTokens: ctx.registry_tokens.map((t) => getAddress(t)),
      knownSpenders: ctx.known_spenders.map((s) => getAddress(s)),
    });
  };

  const builder: Components['builder'] = (resolved, ctx) => {
    const slots = actionSlots(resolved, ctx);
    if (!slots) return null;
    const built = compileAndBuildAction(builderInput(slots, ctx));
    const calls = toPayloadCalls(built.calls);
    return UnsignedPayload.parse(
      built.atomicRequired
        ? { kind: 'BATCH', chain_id: slots.chainId, from: slots.user, calls, atomic_required: true }
        : { kind: 'TX', chain_id: slots.chainId, from: slots.user, calls },
    );
  };

  const verifier: Components['verifier'] = async (payload, spec, resolved, ctx) => {
    const slots = actionSlots(resolved, ctx);
    if (!slots) throw new Error('verifier called for an action the builder cannot build');
    return simulateAndVerify({
      requestId: resolved.request_id,
      payload,
      action: slots.action,
      user: slots.user,
      token: slots.token,
      target: slots.counterparty,
      amount: slots.amount,
      ethGasBudgetWei: ctx.eth_gas_budget_wei,
      assertionSpec: spec,
      ...(ctx.assertion_contract ? { assertionContractAddress: getAddress(ctx.assertion_contract) } : {}),
      configuredChainId: ctx.chain_id,
      knownContracts: opts.knownContracts.map((c) => getAddress(c)),
      atomicCapability: payload.kind === 'BATCH' ? 'supported' : 'unsupported',
      // K5's own digest is computed over the decoded action, not over the render model the flow binds: the render
      // model is built from this bundle, so it cannot be an input to it. See the note on the two digests in the README.
      renderModelJson: '',
      publicDisclosure: ['your address', 'recipient', 'amount', 'time', 'gas'],
    });
  };

  const postVerify: Components['postVerify'] = async (payload, txHash) => {
    if (payload.kind === 'TYPED_DATA') return false;
    const mined = await opts.getTransaction(txHash);
    if (!mined) return false;
    // A batch is compared call by call once the smart account's inner calls can be decoded (BC1); until then a batch
    // has no K6 evidence and fails closed rather than claiming a pass.
    if (payload.kind === 'BATCH') return false;
    return verifyK6MinedTransaction(mined, payload.chain_id, toCallObjects(payload.calls)).k6Pass;
  };

  return { sanitizer, understand, assertions, builder, verifier, postVerify };
}

/** Settings and build context derived from a network config, so the demo and the harness agree on both. */
export function settingsFromNetwork(network: NetworkConfig, from: string, limits: readonly TokenLimits[]) {
  return {
    from,
    chain_id: network.chainId,
    limits,
    path: 'PER_ACTION' as const,
    act_mode: false,
    within_delegation_scope: null,
    assertion_contract: network.outcomeAssertionsAddress,
    atomic_supported: false,
    eth_gas_budget_wei: 0n,
    registry_tokens: Object.values(network.registryTokens).map((t) => t.address),
    known_spenders: Object.values(network.allowlistedSpenders).map((s) => s.address),
  };
}

/**
 * `NetworkConfig.policyLimits` as per-token settings limits, in base-unit decimal strings. The network config only
 * has native-ETH limits, so that is the one entry; any other token has none and halts at R4.
 */
export function limitsFromNetwork(network: NetworkConfig, spentToday = 0n): TokenLimits[] {
  const daily = network.policyLimits.dailyLimitBaseUnits - spentToday;
  return [{
    token: 'ETH',
    per_tx: network.policyLimits.perTxLimitBaseUnits.toString(),
    daily_remaining: (daily > 0n ? daily : 0n).toString(),
    hard_cap: network.policyLimits.hardCapBaseUnits.toString(),
    approve_max: network.policyLimits.maxApproveBaseUnits.toString(),
  }];
}

export type { AssertionSpec, ContactEntry, SimulatedBundle };
