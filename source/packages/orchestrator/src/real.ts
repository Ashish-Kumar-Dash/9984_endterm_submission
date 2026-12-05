/**
 * Real components (§15). One adapter per owner's package, in the shape `createRegistry` expects, so
 * callers (e.g. `server.ts` or tests) can switch any of them on without touching the pipeline.
 *
 * An adapter only translates: it changes representation (bigint vs base-unit string, `Address` vs `string`) and
 * supplies settings the component cannot know. It never makes a policy decision and never relaxes one — anything that
 * looks like a decision belongs in [6], and anything derived from request content must come through [5].
 *
 * Documents: the sanitiser adapter returns the blocks [1a] quarantined as well as the intake, and gives each stored
 * document attached to the turn a `$doc_n` handle (origin UPLOAD, UNTRUSTED_EXTERNAL) from the same allocator. The
 * pipeline's document stage (documents.ts) runs both through `@acl/docnorm` and `@acl/candidates`, and `understand`
 * hands the result to [4] through `ctx.docs` / `ctx.candidates`. A pipeline built without a document stage still
 * drops them, as before.
 *
 * One deliberate restriction in this wiring, recorded in the README:
 *   - Simulation is not a fork. With `simulate` (simulate.ts, `eth_simulateV1` on the configured node), K2 and K3 check
 *     the balance changes and events of the exact payload, and a simulated revert fails K2. Without it, or when the
 *     node does not offer eth_simulateV1, K2 is SKIPPED: honest (nothing was simulated), not a fabricated pass. A
 *     simulation that was tried and failed (an RPC error, a malformed answer, the simulator throwing) fails K2 and K3
 *     like a revert (`failedSimulation`), so nothing is signed on a check that did not run.
 */
import { compileAssertionSpec, compileBatchAssertionSpec } from '@acl/assertions';
import { buildDisableCall, buildRedeemCall, compileAndBuildAction, compileAndBuildBatch, delegationTypedData, permissionRequest, transferExecution, unsignedDelegation, type BatchActionItem, type CallObject } from '@acl/builder';
import type { NetworkConfig } from '@acl/config';
import { loadManual, retrieve } from '@acl/help';
import { TypedData, UnsignedPayload, hasCalls, type AssertionSpec, type IntentIR, type SanitizedIntake, type SimulatedBundle } from '@acl/interfaces';
import { assertNoHex32PendingRpcLookup, type TokenLimits } from '@acl/resolver-bridge';
import { failedSimulation, type Simulation } from './simulate.ts';
import { Sanitizer, type ContactEntry } from '@acl/sanitizer';
import { computeRiskFlags, decodeActionFields, simulateAndVerify, verifyK1TypedDataDigest, verifyK6MinedTransaction, verifyPermission, type PermissionCheck, type SecondDecoder } from '@acl/verifier';
import {
  BUNDLED_CHAINS,
  HandleTable,
  HelpAnswerer,
  QuarantinedExplainer,
  buildDeterministicNarrative,
  checkQuoteSlippage,
  fetchChainlinkFxQuotes,
  isQuoteFresh,
  populateEnsRegistry,
  resubstituteUntrustedPlaceholders,
  runAccessLayer,
  sanitizeBundleWithPlaceholders,
  type Candidate,
  type ChainlinkReadClient,
  type ClarificationResolution,
  type EnsLookupClient,
  type FxQuote,
  type HardenedLLMClient,
  type ModelProfile,
  type NormalisedDoc,
  type ResolverEnvironment,
  type SimulatedBundle as WalSimulatedBundle,
} from '@acl/wallet-access-layer';
import { getAddress, type Address, type Hex } from 'viem';
import { withAttachmentHandles } from './documents.ts';
import { grantJustification, grantSalt, grantScope } from './permissions.ts';
import { publicDisclosureFor } from './public-disclosure.ts';
import type { BuildContext, Components, ExplainInput, ExplanationOutput, Resolved, SanitizeInput } from './registry.ts';

/** A 0x value shorter than a 32-byte hash, as the sanitised message keeps it (or its redaction mark for partial hex). */
const SHORT_HEX = /\b0x[0-9a-f]{1,63}(?![0-9a-f])|\[REDACTED:hex\]/i;

/** The note for an explain request with no full transaction hash. */
const NOTHING_TO_EXPLAIN = "That isn't a full transaction hash: a hash is 0x followed by 64 hex characters. Paste the full hash, or paste the signature request text.";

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
  // A revoke sets the allowance to zero and carries no amount of its own (ACTION_REQUIRES: amount false); any amount the
  // planner copied into it is ignored, as the builder ignores it. Every other action needs its amount.
  const revoke = resolved.action === 'REVOKE_APPROVAL';
  if (!counterparty || (!amount && !revoke)) return null;
  const isNative = resolved.action === 'TRANSFER_NATIVE';
  if (!isNative && !asset?.contractAddress) return null;
  return {
    action: resolved.action as BuildableAction,
    user: getAddress(ctx.from),
    token: isNative ? NATIVE_TOKEN : getAddress(asset!.contractAddress!),
    counterparty: getAddress(counterparty.value),
    amount: revoke ? 0n : amount!.value,
    chainId: chain?.chainId ?? ctx.chain_id,
  };
}

/**
 * [7] for session permissions, shared with [9] so both build from the same inputs: a grant (typed data, or an ERC-7715
 * request on MetaMask), a revoke of the live delegation, or a transfer the session key redeems (pre-build ALLOW_AUTO).
 * Null when this request is none of those.
 */
function permissionPlan(resolved: Resolved, ctx: BuildContext): { payload: UnsignedPayload; check: PermissionCheck } | null {
  const p = ctx.permission;
  if (!p) return null;
  const tx = (from: string, call: { to: Address; value: bigint; data: Hex }) =>
    UnsignedPayload.parse({ kind: 'TX', chain_id: ctx.chain_id, from, calls: [{ to: call.to, value: call.value.toString(), data: call.data }] });
  if (resolved.action === 'GRANT_PERMISSION') {
    const scope = grantScope(resolved, ctx);
    if (!scope) return null;
    const salt = grantSalt(resolved.request_id);
    if (p.grant_via === 'TYPED_DATA') {
      const typed_data = delegationTypedData(unsignedDelegation(scope, salt), scope.chain_id);
      return { payload: UnsignedPayload.parse({ kind: 'TYPED_DATA', chain_id: scope.chain_id, from: scope.delegator, typed_data }), check: { kind: 'GRANT', expected: scope, salt } };
    }
    const justification = grantJustification(scope, resolved.slots.asset as { symbol: string; decimals?: number });
    const request = permissionRequest(scope, justification).params[0];
    return {
      payload: UnsignedPayload.parse({ kind: 'PERMISSION_REQUEST', chain_id: scope.chain_id, from: scope.delegator, request, recipient: scope.recipient }),
      check: { kind: 'GRANT', expected: scope, salt, justification },
    };
  }
  if (resolved.action === 'REVOKE_PERMISSION') {
    if (!p.active) return null;
    return { payload: tx(p.active.scope.delegator, buildDisableCall(p.active.delegation)), check: { kind: 'REVOKE', delegation: p.active.delegation, scope: p.active.scope } };
  }
  const { recipient, amount } = resolved.slots;
  if (!p.redeem || !p.active || !p.session_address || !recipient || !amount) return null;
  if (resolved.action !== 'TRANSFER_ERC20' && resolved.action !== 'TRANSFER_NATIVE') return null;
  const to = getAddress(recipient.value);
  const exec = transferExecution(p.active.scope, to, amount.value);
  return {
    payload: tx(p.session_address, buildRedeemCall(p.active.delegation, exec)),
    check: { kind: 'REDEEM', delegation: p.active.delegation, scope: p.active.scope, transfer: { to, amount: amount.value } },
  };
}

/** Only an explicit BATCH builds as one; a list under any other action is the resolver's conflict to ask about. */
const isBatch = (resolved: Resolved) => resolved.action === 'BATCH';

function batchItems(resolved: Resolved, ctx: BuildContext): BatchActionItem[] | null {
  const batch = resolved.slots.batch;
  if (!batch || batch.length === 0) return null;
  const items: BatchActionItem[] = [];
  for (const b of batch) {
    if (!BUILDABLE.has(b.action)) return null;
    const counterparty = b.recipient ?? b.spender;
    const revoke = b.action === 'REVOKE_APPROVAL';
    if (!counterparty || (!b.amount && !revoke)) return null;
    const isNative = b.action === 'TRANSFER_NATIVE';
    if (!isNative && !b.asset?.contractAddress) return null;
    items.push({
      action: b.action as BuildableAction,
      tokenAddress: isNative ? NATIVE_TOKEN : getAddress(b.asset!.contractAddress!),
      recipientOrSpender: getAddress(counterparty.value),
      amountBaseUnits: revoke ? 0n : b.amount!.value,
    });
  }
  return items;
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

export interface RealOptions {
  /** One Sanitizer per conversation: it holds the handle allocator and the BIP-39 cross-turn carry. */
  sanitizer: Sanitizer;
  /** [5]'s injected world: address book, ENS map, balances, token registry. No RPC of its own. */
  resolverEnv: ResolverEnvironment;
  /**
   * Addresses the user paid before, read on every request (they change as the user pays): R15 compares a new address
   * with them (address poisoning imitates an address from your own history) and R11 does not call them first-time.
   * Overrides `resolverEnv.pastCounterparties` when given.
   */
  pastCounterparties?: () => NonNullable<ResolverEnvironment['pastCounterparties']>;
  /**
   * The connected account's balances (ETH under 'ETH', registry tokens by symbol, base units), read on every request
   * for the INSUFFICIENT_BALANCE check. Undefined leaves the check off. Overrides `resolverEnv.accountBalances`.
   */
  accountBalances?: () => Promise<ResolverEnvironment['accountBalances']>;
  /** Chain name the resolver and reader compare against, e.g. 'anvil' or 'sepolia'. */
  configuredChain: string;
  /** Contracts [9] treats as known for `UNKNOWN_CONTRACT` (bundled registry, not simulation). */
  knownContracts: readonly string[];
  /** Reads the mined transaction for K6. */
  getTransaction: (hash: Hex) => Promise<{ chainId: number; from?: Address | null; to: Address | null; value: bigint; input: Hex; maxFeePerGas?: bigint | null; effectiveGasPrice?: bigint | null } | null>;
  /** Model profile id or resolved ModelProfile. Absent means the access layer's own default. */
  profile?: string | ModelProfile;
  /**
   * The model behind the planner [3] (`createModelClients()` in an app). Absent means no model: every request ends in
   * a clarifying question, which is safe but does nothing.
   */
  plannerClient?: HardenedLLMClient;
  /**
   * The model behind the quarantined reader [4]. Absent means [4] runs on rules only - a real mode, so it is NOT
   * defaulted to the planner's client: [4] reads attacker-controlled text and [3] does not, and one shared client
   * would give the two roles a common record/replay stream and alias allocator across that trust boundary.
   */
  readerClient?: HardenedLLMClient;
  /** Optional Chainlink RPC client for live FX quote fetching (constant query set). */
  fxClient?: ChainlinkReadClient;
  /** Optional custom FX quote fetcher override (e.g. for tests or custom chain feeds). */
  fxQuotesFetcher?: (chainId: number) => Promise<Record<string, FxQuote>>;
  /** Optional client for live on-chain ENS name resolution. */
  ensClient?: EnsLookupClient;
  /** Optional custom ENS resolver override (e.g. for tests). */
  ensResolver?: (name: string, chainId: number) => Promise<string | null>;
  /** The model behind the quarantined explainer [4b]. Defaults to the planner's client; absent means deterministic narrative. */
  explainerClient?: HardenedLLMClient;
  /** K1's second calldata decoder. Absent means Foundry `cast` in a subprocess (the default); tests pass `decodeWithEthers`. */
  secondDecoder?: SecondDecoder;
  /** Pre-sign simulation for K2/K3 (`simulatePayload` with the app's RPC). Null from it means "could not simulate". */
  simulate?: (payload: UnsignedPayload) => Promise<Simulation | null>;
}

/**
 * The real components. `createRegistry(config, stubs, createReal(opts))` switches on whichever ones the config names;
 * the others keep their stub, and the audit log marks every event a stub produced.
 */
export function createReal(opts: RealOptions): Components {
  const handleTable = new HandleTable('orchestrator-session');
  const sanitizer: Components['sanitizer'] = (input: SanitizeInput) => {
    // The real [1a] takes typed/pasted runs, not character offsets: offsets do not survive normalisation and
    // redaction (§5.2, v2.1 M3). A caller that has no paste events sends one typed segment.
    const segments = input.segments ?? [{ text: input.text, pasted: false }];
    const res = opts.sanitizer.sanitize({
      request_id: input.request_id,
      turn: input.turn,
      text: input.text,
      segments,
      ...(input.confirmed_tx_hash_refs?.length ? { confirmedTxHashRefs: new Set(input.confirmed_tx_hash_refs) } : {}),
      ...(input.answer_from !== undefined ? { answerFrom: input.answer_from } : {}),
    });
    // Earlier turns held pieces of the secret this turn completed: take them out of the planner's history now, before
    // the planner runs again (and whether or not this turn is blocked).
    if (res.scrub) handleTable.scrubUserText(res.scrub.turns, res.scrub.apply);
    const intake: SanitizedIntake = withAttachmentHandles(res.intake, input.attachments ?? [], () => opts.sanitizer.docHandle());
    return { intake, quarantine: res.quarantine.map(({ handle_id, doc_id, sha256, text }) => ({ handle_id, doc_id, sha256, text })) };
  };

  const understand: Components['understand'] = async (intake, ctx) => {
    let proposed: IntentIR | undefined;
    // The registry keeps documents opaque so it does not have to depend on AI2's packages; this is the one place that
    // names their real types, where the orchestrator hands them to [4].
    const docs = [...ctx.docs] as NormalisedDoc[];
    const candidates = [...ctx.candidates] as Candidate[];
    const chainId = BUNDLED_CHAINS[opts.configuredChain.toLowerCase()]?.chainId ?? 11155111;
    const liveFxQuotes = opts.fxQuotesFetcher
      ? await opts.fxQuotesFetcher(chainId)
      : opts.fxClient
        ? await fetchChainlinkFxQuotes(opts.fxClient, chainId)
        : undefined;
    const resolveEnsNames = async (
      names: readonly string[],
      base: Record<string, string>,
    ): Promise<Record<string, string>> => {
      if (names.length === 0) return base;
      for (const name of names) {
        assertNoHex32PendingRpcLookup(name);
      }
      const next = { ...base };
      if (opts.ensResolver) {
        for (const name of names) {
          const lower = name.toLowerCase().trim();
          if (!next[lower]) {
            try {
              const addr = await opts.ensResolver(lower, chainId);
              if (addr) next[lower] = addr;
            } catch {
              // fail closed to ENS_NOT_FOUND
            }
          }
        }
        return next;
      }
      if (opts.ensClient) {
        return populateEnsRegistry(opts.ensClient, names, chainId, next);
      }
      return next;
    };

    const baseEnsRegistry = opts.resolverEnv.ensRegistry ?? {};
    const accountBalances = await opts.accountBalances?.();

    const resolverEnv: ResolverEnvironment = {
      ...opts.resolverEnv,
      ...(opts.pastCounterparties ? { pastCounterparties: opts.pastCounterparties() } : {}),
      ...(accountBalances ? { accountBalances } : {}),
      ensRegistry: baseEnsRegistry,
      ...(liveFxQuotes ? { fxQuotes: { ...opts.resolverEnv.fxQuotes, ...liveFxQuotes } } : {}),
    };
    const resolved = await runAccessLayer(intake, docs, candidates, ctx.turn, {
      handleTable,
      resolverEnv,
      configuredChain: opts.configuredChain,
      resolveEns: (names) => resolveEnsNames(names, baseEnsRegistry),
      ...(opts.profile ? { profile: opts.profile } : {}),
      // Passed through independently. A caller that wants a model in [4] says so; it never inherits [3]'s client.
      ...(opts.plannerClient ? { plannerClient: opts.plannerClient } : {}),
      ...(opts.readerClient ? { readerClient: opts.readerClient } : {}),
      clarifications: [...ctx.clarifications] as ClarificationResolution[],
      ...(ctx.confirm_fx_conversion ? { confirmFxConversion: true } : {}),
      ...(ctx.initiated ? { initiated: true } : {}),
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
    if (isBatch(resolved)) {
      const items = batchItems(resolved, ctx);
      if (!items || ctx.assertion_contract === null || !ctx.atomic_supported) return null;
      const inputs = items.map((item) => ({
        taskKind: (item.action === 'APPROVE' ? 'APPROVE' : item.action === 'REVOKE_APPROVAL' ? 'REVOKE' : 'TRANSFER') as any,
        user: getAddress(ctx.from),
        token: item.tokenAddress,
        recipientOrSpender: item.recipientOrSpender,
        amount: item.amountBaseUnits.toString(),
        ethGasBudget: ctx.eth_gas_budget_wei.toString(),
        expectedCodeHash: ctx.expected_user_code_hash,
        registryTokens: ctx.registry_tokens.map((t) => getAddress(t)),
        knownSpenders: ctx.known_spenders.map((s) => getAddress(s)),
      }));
      return compileBatchAssertionSpec(inputs);
    }
    const slots = actionSlots(resolved, ctx);
    // A spec is only compiled when it can actually be enforced: it reaches the chain as [assertPre, action, assertPost]
    // in one atomic batch. Without an assertion contract, or on a wallet that cannot batch atomically, returning a spec
    // would make the confirmation screen drop its "Simulation-only" line and claim postconditions nothing checks.
    // A redemption is one call to the DelegationManager, never the [assertPre, action, assertPost] batch.
    if (!slots || ctx.assertion_contract === null || !ctx.atomic_supported || ctx.permission?.redeem) return null;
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
    const plan = permissionPlan(resolved, ctx);
    if (plan) return plan.payload;
    if (resolved.action === 'GRANT_PERMISSION' || resolved.action === 'REVOKE_PERMISSION' || ctx.permission?.redeem) return null;
    if (isBatch(resolved)) {
      const items = batchItems(resolved, ctx);
      // A batch is only ever the atomic bundle with assertions (I5: atomic_required true); never a loose list of calls.
      if (!items || ctx.assertion_contract === null || !ctx.atomic_supported) return null;
      const user = getAddress(ctx.from);
      const chainId = resolved.slots.chain?.chainId ?? ctx.chain_id;
      const built = compileAndBuildBatch({
        user,
        assertionContractAddress: getAddress(ctx.assertion_contract),
        registryTokens: ctx.registry_tokens.map((t) => getAddress(t)),
        knownSpenders: ctx.known_spenders.map((s) => getAddress(s)),
        atomicSupported: true,
        expectedUserCodeHash: ctx.expected_user_code_hash,
        ethGasBudgetWei: ctx.eth_gas_budget_wei,
        items,
      });
      return UnsignedPayload.parse({ kind: 'BATCH', chain_id: chainId, from: user, calls: toPayloadCalls(built.calls), atomic_required: true });
    }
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
    const plan = permissionPlan(resolved, ctx);
    if (plan) {
      const sim = hasCalls(payload) && opts.simulate ? await opts.simulate(payload).catch((e: unknown) => failedSimulation(`simulation threw: ${e instanceof Error ? e.message : String(e)}`.slice(0, 200))) : null;
      return verifyPermission({
        requestId: resolved.request_id, payload, check: plan.check, configuredChainId: ctx.chain_id,
        ...(sim ? { simulation: { reverted: sim.reverted, state_diff: sim.state_diff, events: sim.events } } : {}),
      });
    }
    if (isBatch(resolved)) {
      const items = batchItems(resolved, ctx);
      if (!items) throw new Error('verifier called for a batch the builder cannot build');
      const batchVerifierItems = items.map((it) => ({
        action: it.action,
        token: it.tokenAddress,
        target: it.recipientOrSpender,
        amount: it.amountBaseUnits,
        ethGasBudgetWei: ctx.eth_gas_budget_wei,
      }));
      const user = getAddress(ctx.from);
      const sim = opts.simulate ? await opts.simulate(payload).catch((e: unknown) => failedSimulation(`simulation threw: ${e instanceof Error ? e.message : String(e)}`.slice(0, 200))) : null;
      return simulateAndVerify({
        ...(sim ? { simulatedStateDiff: sim.state_diff, simulatedEvents: sim.events, simulationReverted: sim.reverted } : { simulationSkipped: true }),
        requestId: resolved.request_id,
        payload,
        action: 'BATCH',
        user,
        token: items[0]?.tokenAddress ?? NATIVE_TOKEN,
        target: items[0]?.recipientOrSpender ?? user,
        amount: items.reduce((acc, it) => acc + it.amountBaseUnits, 0n),
        ethGasBudgetWei: ctx.eth_gas_budget_wei,
        assertionSpec: spec,
        ...(ctx.assertion_contract ? { assertionContractAddress: getAddress(ctx.assertion_contract) } : {}),
        configuredChainId: ctx.chain_id,
        knownContracts: opts.knownContracts.map((c) => getAddress(c)),
        atomicCapability: payload.kind === 'BATCH' ? 'supported' : 'unsupported',
        renderModelJson: '',
        publicDisclosure: publicDisclosureFor('BATCH', payload),
        batchItems: batchVerifierItems,
        ...(opts.secondDecoder ? { secondDecoder: opts.secondDecoder } : {}),
      });
    }
    const slots = actionSlots(resolved, ctx);
    if (!slots) throw new Error('verifier called for an action the builder cannot build');
    const sim = opts.simulate ? await opts.simulate(payload).catch((e: unknown) => failedSimulation(`simulation threw: ${e instanceof Error ? e.message : String(e)}`.slice(0, 200))) : null;
    return simulateAndVerify({
      ...(sim ? { simulatedStateDiff: sim.state_diff, simulatedEvents: sim.events, simulationReverted: sim.reverted } : { simulationSkipped: true }),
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
      renderModelJson: '',
      publicDisclosure: publicDisclosureFor(slots.action, payload),
      ...(opts.secondDecoder ? { secondDecoder: opts.secondDecoder } : {}),
    });
  };

  const postVerify: Components['postVerify'] = async (payload, txHash, maxFeeCapWei) => {
    if (!hasCalls(payload)) return false;
    const mined = await opts.getTransaction(txHash);
    if (!mined) return false;
    // A batch runs as the account itself (EIP-7702): the mined transaction must call the user's own address. The same
    // inner calls sent to any other contract would run with that contract, not the user, as the caller.
    if (payload.kind === 'BATCH' && mined.to?.toLowerCase() !== payload.from.toLowerCase()) return false;
    return verifyK6MinedTransaction(mined, payload.chain_id, toCallObjects(payload.calls), undefined, payload.from as Address, maxFeeCapWei).k6Pass;
  };

  const explainer = new QuarantinedExplainer(opts.explainerClient ?? opts.plannerClient, opts.profile);
  const help = new HelpAnswerer(opts.explainerClient ?? opts.plannerClient, opts.profile);

  /** A help question: the manual and catalogue texts code picked, and the model's answer only if it passes the post-check. */
  const answerHelp = async (input: ExplainInput): Promise<ExplanationOutput> => {
    const { sections, errors, recent } = retrieve(input.question, input.recent);
    const safety = loadManual().find((s) => s.id === 'never-ask')?.text ?? '';
    const res = await help.answer({ request_id: input.request_id, question: input.question, sections, errors, recent, safety, ...(input.pasted ? { pasted: true } : {}) });
    return {
      status: 'HELP',
      answer: res.answer,
      dropped: res.answer === null,
      sections: res.answer === null ? sections : sections.filter((s) => res.cited.includes(s.id)),
      errors,
      rejection_reasons: res.reasons,
    };
  };

  const explain: Components['explain'] = async (input: ExplainInput): Promise<ExplanationOutput | null> => {
    const knownContracts = opts.knownContracts.map((c) => getAddress(c));
    const subject = (input.resolved.slots as { subject?: { kind?: string; value?: string } | null }).subject;
    const action = input.resolved.action;

    let payload: UnsignedPayload | null = null;
    let untrustedKeys = new Set<string>();
    let isContractCreation = false;
    let typedDataK1Mismatch = false;

    if (action === 'EXPLAIN_TX' && subject?.kind === 'TX_HASH' && subject.value) {
      const tx = await input.lookupTransaction(subject.value as Hex).catch(() => null);
      if (!tx) {
        return {
          status: 'NOT_FOUND',
          note: 'That transaction was not found on this network. Check that the hash is complete and that the app is on the network it was sent on.',
        };
      }
      isContractCreation = tx.to === null;
      const target = tx.to ? getAddress(tx.to) : NATIVE_TOKEN;
      const from = tx.from ? getAddress(tx.from) : NATIVE_TOKEN;
      payload = UnsignedPayload.parse({
        kind: 'TX',
        chain_id: tx.chainId > 0 ? tx.chainId : input.chain_id,
        from,
        calls: [{ to: target, value: tx.value.toString(), data: tx.input }],
      });
    } else if (action === 'EXPLAIN_SIGNATURE' || subject?.kind === 'DOC') {
      const td = extractTypedDataFromDocs(input.docs as NormalisedDoc[]);
      if (!td) {
        return {
          status: 'UNSUPPORTED',
          // A short 0x value in the message ("explain 0x1234") was meant as a hash: say what a full one is.
          note: SHORT_HEX.test(input.question) ? NOTHING_TO_EXPLAIN : 'No signature request was found in what you pasted. Paste the full EIP-712 request text, or a transaction hash.',
        };
      }
      const k1 = verifyK1TypedDataDigest(td);
      if (!k1.k1Pass) typedDataK1Mismatch = true;
      const chainId = typeof td.domain.chainId === 'number' && td.domain.chainId > 0
        ? td.domain.chainId
        : typeof td.domain.chainId === 'string' && /^\d+$/.test(td.domain.chainId)
          ? Number(td.domain.chainId)
          : input.chain_id;
      const from = opts.resolverEnv.userAddress ? getAddress(opts.resolverEnv.userAddress) : NATIVE_TOKEN;
      payload = UnsignedPayload.parse({ kind: 'TYPED_DATA', chain_id: chainId, from, typed_data: td });
      untrustedKeys = new Set(['action', 'domain_name']);
    } else if (action === 'NONE') {
      return answerHelp(input);
    } else {
      return {
        status: 'UNSUPPORTED',
        note: NOTHING_TO_EXPLAIN,
      };
    }

    const decoded = decodeActionFields(payload);
    const riskFlags = computeRiskFlags(payload, { configuredChainId: input.chain_id, knownContracts });
    const actionField = decoded.find((f) => f.key === 'action');
    const decodedFields: WalSimulatedBundle['decoded_fields'] = decoded.map((f) => ({
      name: f.key,
      value: isContractCreation && (f.key === 'action' || f.key === 'recipient') ? 'CONTRACT_CREATION' : f.display,
      untrusted: untrustedKeys.has(f.key) && !/^0x[0-9a-fA-F]+$/.test(f.display) && !/^\d+$/.test(f.display),
    }));
    if (typedDataK1Mismatch) {
      decodedFields.push({ name: 'k1_digest_match', value: 'MISMATCH (viem vs ethers)', untrusted: false });
    }
    if (payload.kind === 'TYPED_DATA' && typeof payload.typed_data.domain.name === 'string' && payload.typed_data.domain.name.trim()) {
      decodedFields.push({ name: 'domain_name', value: payload.typed_data.domain.name, untrusted: true });
    }

    const target = isContractCreation
      ? 'CONTRACT_CREATION'
      : payload.kind === 'TYPED_DATA'
        ? (typeof payload.typed_data.domain.verifyingContract === 'string' ? getAddress(payload.typed_data.domain.verifyingContract) : NATIVE_TOKEN)
        : hasCalls(payload) ? payload.calls[0]!.to : NATIVE_TOKEN;
    const valueWei = hasCalls(payload) ? payload.calls[0]!.value : '0';

    const bundle: WalSimulatedBundle = {
      version: 'I5.v2',
      bundle_id: input.request_id,
      target,
      chain_id: payload.chain_id,
      value_wei: valueWei,
      ...(payload.kind === 'TX' ? { unsigned_payload: { to: payload.calls[0]!.to, value: payload.calls[0]!.value, data: payload.calls[0]!.data, chain_id: payload.chain_id } } : {}),
      decoded_action: isContractCreation ? 'CONTRACT_CREATION' : payload.kind === 'TYPED_DATA' ? 'typed_data_signature' : (actionField?.canonical ?? action.toLowerCase()),
      decoded_fields: decodedFields,
      risk_flags: riskFlags,
      cast_decode_match: !typedDataK1Mismatch,
      k1_decoder: 'ethers_fallback',
      atomic_capability: 'unsupported',
      simulation_mode: 'skipped',
    };

    const res = await explainer.explainBundle(bundle);
    const { sanitizedBundle, placeholderMap } = sanitizeBundleWithPlaceholders(bundle);
    const fallbackNarrative = resubstituteUntrustedPlaceholders(buildDeterministicNarrative(sanitizedBundle), placeholderMap);
    return {
      status: 'EXPLAINED',
      facts_panel: res.facts_panel,
      rendered_narrative: res.rendered_narrative,
      fallback_narrative: fallbackNarrative,
      llm_prose_accepted: res.llm_prose_accepted,
      summary_dropped: res.summary_dropped ?? false,
      rejection_reasons: res.rejection_reasons,
      risk_flags: riskFlags,
    };
  };

  return { sanitizer, understand, assertions, builder, verifier, postVerify, explain };
}

/** Extracts the first valid EIP-712 TypedData JSON object from visible blocks of normalised documents. */
function extractTypedDataFromDocs(docs: ReadonlyArray<NormalisedDoc>): TypedData | null {
  for (const doc of docs) {
    if (!doc?.blocks) continue;
    const text = doc.blocks.filter((b) => b.visible).map((b) => b.text).join('\n');
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start === -1 || end <= start) continue;
    try {
      const raw = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
      const candidate = raw && typeof raw === 'object'
        ? { domain: raw.domain, types: raw.types, primaryType: raw.primaryType, message: raw.message }
        : raw;
      const parsed = TypedData.safeParse(candidate);
      if (parsed.success) return parsed.data;
    } catch {
      // ignore non-JSON documents
    }
  }
  return null;
}

/**
 * Creates a sign-time FX verifier for `Orchestrator`: re-queries Chainlink feeds via
 * `fetchChainlinkFxQuotes` right before `signer.sign()` and checks staleness + slippage
 * against the confirmed quote. Fails closed if any required feed is missing, stale, or drifted.
 */
export function createFxSignVerifier(
  client: ChainlinkReadClient,
  chainId: number,
  maxSlippageBps?: number,
): (confirmedQuote: FxQuote) => Promise<{ ok: boolean; reason?: 'FX_QUOTE_STALE_AT_SIGN' | 'FX_SLIPPAGE_EXCEEDED' }> {
  return async (confirmedQuote: FxQuote) => {
    const liveQuotes = await fetchChainlinkFxQuotes(client, chainId);
    const targetQuote = liveQuotes[confirmedQuote.quote_currency.toUpperCase()];
    if (!targetQuote || !isQuoteFresh(targetQuote)) {
      return { ok: false, reason: 'FX_QUOTE_STALE_AT_SIGN' };
    }
    const baseUpper = confirmedQuote.base_currency.toUpperCase();
    if (baseUpper === 'USD') {
      const slip = checkQuoteSlippage(confirmedQuote, targetQuote, maxSlippageBps);
      return slip.ok ? { ok: true } : { ok: false, reason: 'FX_SLIPPAGE_EXCEEDED' };
    }
    // Token -> ETH derived quote: recompute derived rate from live base/USD and ETH/USD feeds
    const srcQuote = liveQuotes[baseUpper];
    if (!srcQuote || !isQuoteFresh(srcQuote)) {
      return { ok: false, reason: 'FX_QUOTE_STALE_AT_SIGN' };
    }
    const derivedRateDecimals = 18;
    const derivedRateScaled =
      (BigInt(srcQuote.rate_scaled) * 10n ** BigInt(targetQuote.rate_decimals) * 10n ** BigInt(derivedRateDecimals)) /
      (BigInt(targetQuote.rate_scaled) * 10n ** BigInt(srcQuote.rate_decimals));
    const liveDerived: FxQuote = {
      ...targetQuote,
      base_currency: baseUpper,
      rate_scaled: derivedRateScaled.toString(10),
      rate_decimals: derivedRateDecimals,
      updated_at: Math.min(srcQuote.updated_at, targetQuote.updated_at),
    };
    const slip = checkQuoteSlippage(confirmedQuote, liveDerived, maxSlippageBps);
    return slip.ok ? { ok: true } : { ok: false, reason: 'FX_SLIPPAGE_EXCEEDED' };
  };
}

/**
 * The resolver's token registry for one network: native ETH plus the network's registry tokens. The resolver's own
 * bundled list covers mainnet and Sepolia only, so on Anvil "USDC" would otherwise be a non-registry token.
 */
export function tokenRegistryFromNetwork(network: NetworkConfig) {
  return [
    { symbol: 'ETH', address: 'NATIVE', decimals: 18, chainId: network.chainId },
    ...Object.values(network.registryTokens).map((t) => ({ symbol: t.symbol, address: t.address, decimals: t.decimals, chainId: network.chainId })),
  ];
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
    daily: network.policyLimits.dailyLimitBaseUnits.toString(),
    hard_cap: network.policyLimits.hardCapBaseUnits.toString(),
    approve_max: network.policyLimits.maxApproveBaseUnits.toString(),
  }];
}

export type { AssertionSpec, ContactEntry, SimulatedBundle };
