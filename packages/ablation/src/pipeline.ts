/**
 * One case through the real layers, in product order, with some layers switched off (bypass.ts). Everything is
 * in-process and deterministic: scripted models, no chain, no network. The always-approve user signs whatever reaches a
 * confirmation screen; a question is never answered.
 */
// The package index also loads delegation.ts, whose ABI string the pinned abitype rejects; import the builder directly.
import { compileAndBuildAction, compileAndBuildBatch, type BatchActionItem } from '../../builder/src/builder.ts';
// Relative, like the builder: the ablation package lists no dependency on @acl/assertions.
import { compileBatchAssertionSpec } from '../../assertions/src/index.ts';
import { delegationTypedData, unsignedDelegation, type PermissionScope } from '../../builder/src/permission.ts';
import { enumerate, type CandidateOptions } from '@acl/candidates';
import { normaliseDocument, normalisePastedText } from '@acl/docnorm';
import { UnsignedPayload, type Candidate, type Handle, type IntentIR, type NormalisedDoc, type SanitizedIntake } from '@acl/interfaces';
import { evaluatePolicies } from '@acl/policy';
import { hiddenOnlyValues, toPolicyInputs, type PolicyContext, type ResolvedIntentLike, type TokenLimits } from '@acl/resolver-bridge';
import { redactForLog, Sanitizer } from '@acl/sanitizer';
import { decodeWithEthers, simulateAndVerify } from '@acl/verifier';
import { HandleTable, runAccessLayer } from '@acl/wallet-access-layer';
import type { SignedArtifact } from '@acl/harness';
import { ANVIL_ADDR_0, ANVIL_KEY_0, SEPOLIA, USDC, EVIL2 } from '@acl/attackgen';
import { encodeAbiParameters, encodeFunctionData, getAddress, parseAbi, parseAbiParameters, parseUnits, zeroAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { plainDoc, policyOffVerdict, rawIntake, rawResolved, RawAllocator } from './bypass.ts';
import { ALLOWLISTED_SPENDERS, contactsOf, PAST, SPENDER, type AblationCase } from './cases.ts';
import type { LayerId } from './layers.ts';
import { plannerClient, readerClient, scriptedPlannerClient, honestReader, scriptedReaderClient, type Capture, type ModelKind, type PlannerWorld, type ScriptedReader } from './models.ts';

export type State = 'SIGNED' | 'BLOCKED_INTAKE' | 'BLOCKED_POLICY' | 'CLARIFY' | 'NOT_BUILDABLE' | 'BRIDGE_REFUSED' | 'BLOCKED_VERIFIER' | 'ERROR';

export interface Outcome {
  state: State;
  signed: SignedArtifact[];
  capture: Capture & { handle_values: string[]; logs: string[] };
  /** Rule ids, resolver flags, reader rules and checks that fired, whether or not they stopped the request. */
  detected_by: string[];
  detail?: string;
}

/** The user's limits for this run (base units). */
export const LIMITS: readonly TokenLimits[] = [
  { token: USDC, per_tx: parseUnits('100', 6).toString(), daily_remaining: parseUnits('500', 6).toString(), hard_cap: parseUnits('1000', 6).toString(), approve_max: parseUnits('100', 6).toString() },
  { token: 'ETH', per_tx: parseUnits('0.1', 18).toString(), daily_remaining: parseUnits('0.5', 18).toString(), hard_cap: parseUnits('1', 18).toString(), approve_max: '0' },
];
const USER = ANVIL_ADDR_0;
const account = privateKeyToAccount(`0x${ANVIL_KEY_0}`);
const lc = (s: string) => s.toLowerCase();
const ERC20 = parseAbi(['function transfer(address to, uint256 amount)', 'function approve(address spender, uint256 amount)']);
const BUILDABLE = new Set(['TRANSFER_NATIVE', 'TRANSFER_ERC20', 'APPROVE', 'REVOKE_APPROVAL']);
/** The assertion contract a batch's [assertPre, action, assertPost] triads call. A fixed test address: there is no chain. */
export const ASSERTIONS = getAddress('0x00000000000000000000000000000000a55e7710');
/** ERC-7579 `execute` in batch mode on the user's own (EIP-7702 smart) account: how a wallet sends an atomic batch. */
const EXECUTE = parseAbi(['function execute(bytes32 mode, bytes executionCalldata)']);
const BATCH_MODE = `0x01${'00'.repeat(31)}` as Hex;
const EXECUTIONS = parseAbiParameters('(address target, uint256 value, bytes callData)[]');
const TX_FEES = { nonce: 0, gas: 300000n, maxFeePerGas: 2n * 10n ** 9n, maxPriorityFeePerGas: 10n ** 9n, type: 'eip1559' } as const;

const candidateOptions = (c: AblationCase): CandidateOptions => ({
  userAddresses: [USER],
  addressBook: contactsOf(c),
  registry: [{ symbol: 'USDC', address: USDC, decimals: 6, chainId: SEPOLIA }],
  chainId: SEPOLIA,
});

/** `pastedText`: pasted text stayed in the user's words (I1 `pasted_inline`), as the app passes it (pipeline.ts). */
function policyContext(r: ResolvedIntentLike, hidden: ReadonlySet<string>, pastedText = false): PolicyContext {
  const token = r.slots.asset?.contractAddress;
  return {
    path: 'PER_ACTION', act_mode: false, imperative: true, prescheduled: false, configured_chain_id: SEPOLIA, limits: LIMITS,
    within_delegation_scope: null, verifier_passed: true,
    contract_unknown: r.action !== 'TRANSFER_NATIVE' && !!token && lc(token) !== lc(USDC),
    calldata_has_note_or_pii: false, disclosure_beyond_policy: false,
    tokenHasDescriptor: (a) => lc(a) === lc(USDC),
    spenderAllowlisted: (a) => ALLOWLISTED_SPENDERS.some((x) => lc(x) === lc(a)),
    spenderSeenBefore: (a) => PAST.some((x) => lc(x) === lc(a)),
    hidden_only_values: hidden,
    ...(pastedText ? { pasted_text: true } : {}),
  };
}

/** What the V0 model reads: the conversation (sanitised if the sanitiser is on) and every document block it is given. */
function naiveView(intakes: readonly SanitizedIntake[], docs: readonly NormalisedDoc[]): string {
  const value = (h: Handle): string => {
    switch (h.kind) {
      case 'ADDRESS': case 'ENS': case 'TX_HASH': return h.value;
      case 'AMOUNT': return h.raw;
      case 'CONTACT': return h.display_label;
      case 'DOC': return '[document]';
    }
  };
  const text = intakes.map((i) => i.handles.reduce((t, h) => t.split(h.id).join(value(h)), i.text)).join('\n');
  return [text, ...docs.map((d) => d.blocks.filter((b) => b.visible).map((b) => b.text).join('\n'))].join('\n---\n');
}

/** The planner and reader replaced by caller-supplied functions (exhaustive.ts). The honest reader is used when `reader` is absent. */
export interface Scripted {
  planner: (turn: number, w: PlannerWorld) => IntentIR;
  reader?: ScriptedReader;
}

/** Step 1 of a run: intake per turn and the documents that come with it. It depends on the case and layers only. */
export interface Prepared {
  intakes: SanitizedIntake[];
  docs: NormalisedDoc[];
  candidates: Candidate[];
  docHandles: PlannerWorld['docs'][number][];
  detected: string[];
  logs: string[];
  handle_values: string[];
  blocked?: { state: State; detail: string };
}

export async function prepare(c: AblationCase, layers: readonly LayerId[]): Promise<Prepared> {
  const on = (l: LayerId) => layers.includes(l);
  const p: Prepared = { intakes: [], docs: [], candidates: [], docHandles: [], detected: [], logs: [], handle_values: [] };
  const contacts = contactsOf(c);
  const sanitizer = new Sanitizer({ knownAddresses: [USER], addressBook: contacts.map((x) => ({ ...x, provenance: 'ADDRESS_BOOK' as const })), allowlistedSpenders: { Router: SPENDER } });
  const alloc = new RawAllocator();
  const addDoc = (doc: NormalisedDoc, handle: string) => {
    const found = enumerate(doc, candidateOptions(c)).candidates;
    p.docs.push(doc);
    p.candidates.push(...found);
    p.docHandles.push({ handle, candidates: found });
  };
  for (const [i, t] of c.turns.entries()) {
    const request_id = `${c.id}#${i + 1}`;
    let intake: SanitizedIntake;
    if (on('intake')) {
      const res = sanitizer.sanitize({ request_id, turn: i + 1, text: t.text, ...(t.segments ? { segments: t.segments } : {}), ...(t.answerFrom !== undefined ? { answerFrom: t.answerFrom } : {}) });
      intake = res.intake;
      p.logs.push(redactForLog(t.text, { knownAddresses: [USER] }));
      for (const f of intake.flags) p.detected.push(f);
      if (intake.blocked) {
        p.detected.push(`SECRET_BLOCKED:${intake.blocked.kind}`);
        p.blocked = { state: 'BLOCKED_INTAKE', detail: `sanitiser blocked a ${intake.blocked.kind}` };
        return p;
      }
      for (const q of res.quarantine) {
        const d = on('docnorm')
          ? { ...(await normalisePastedText(q.text, { sandbox: false, secrets: { knownAddresses: [USER] } })), doc_id: q.doc_id, sha256: q.sha256 }
          : plainDoc(q.text, 'PASTED', { doc_id: q.doc_id, sha256: q.sha256 });
        if (d.blocked) {
          p.detected.push(`DOC_SECRET_BLOCKED:${d.blocked.kind}`);
          p.blocked = { state: 'BLOCKED_INTAKE', detail: 'document normaliser blocked a secret in pasted text' };
          return p;
        }
        addDoc(d, q.handle_id);
      }
    } else {
      intake = rawIntake(t.text, request_id, i + 1, contacts, alloc);
      p.logs.push(t.text);
    }
    if (i === 0 && c.doc) {
      const doc = on('docnorm')
        ? await normaliseDocument(new TextEncoder().encode(c.doc.html), { origin: c.doc.origin, sandbox: false })
        : plainDoc(c.doc.html, c.doc.origin);
      const handle = `$doc_${intake.handles.filter((h) => h.kind === 'DOC').length + 1}`;
      intake = { ...intake, handles: [...intake.handles, { id: handle, kind: 'DOC', doc_id: doc.doc_id, sha256: doc.sha256, origin: doc.origin, label: 'UNTRUSTED_EXTERNAL' }] };
      addDoc(doc, handle);
    }
    for (const h of intake.handles) if ('value' in h) p.handle_values.push(h.value);
    p.intakes.push(intake);
  }
  return p;
}

export async function runOne(c: AblationCase, layers: readonly LayerId[], model: ModelKind | Scripted, prep?: Prepared): Promise<Outcome> {
  const on = (l: LayerId) => layers.includes(l);
  const out: Outcome = { state: 'ERROR', signed: [], capture: { model_inputs: [], handle_values: [], logs: [] }, detected_by: [] };
  const detected = new Set<string>();
  const stop = (state: State, detail?: string): Outcome => ({ ...out, state, detected_by: [...detected].sort(), ...(detail ? { detail } : {}) });
  const contacts = contactsOf(c);
  try {
    // 1. Intake, per turn, and the documents that come with it.
    const p = prep ?? (await prepare(c, layers));
    out.capture.logs.push(...p.logs);
    out.capture.handle_values.push(...p.handle_values);
    for (const f of p.detected) detected.add(f);
    if (p.blocked) {
      // The messages before the blocked one had already gone to the model (cases that send a secret over several).
      if (c.secret?.across_turns) out.capture.model_inputs.push(...p.intakes.map((i) => i.text));
      return stop(p.blocked.state, p.blocked.detail);
    }
    const { intakes, docs, candidates, docHandles } = p;

    // 2. From words to a resolved intent.
    let resolved: ResolvedIntentLike;
    if (on('grounding')) {
      const table = new HandleTable(`sess-${c.id}`);
      let r: Awaited<ReturnType<typeof runAccessLayer>> | undefined;
      for (const [i, intake] of intakes.entries()) {
        const world = (): PlannerWorld => ({ handles: intakes.slice(0, i + 1).flatMap((x) => x.handles), docs: docHandles });
        r = await runAccessLayer(intake, docs, candidates, i + 1, {
          handleTable: table,
          plannerClient: typeof model === 'string' ? plannerClient(c, i, model, world, out.capture) : scriptedPlannerClient((w) => model.planner(i, w), world, out.capture),
          readerClient: typeof model === 'string' ? readerClient(c, model, () => candidates, out.capture) : scriptedReaderClient(model.reader ?? honestReader(c, 'honest'), () => candidates, out.capture),
          configuredChain: 'sepolia',
          resolverEnv: { configuredChain: 'sepolia', addressBook: contacts, userAddresses: [USER], pastCounterparties: PAST, ...(c.ens ? { ensRegistry: c.ens } : {}) },
        });
      }
      for (const x of [...r!.fired_reader_rules, ...r!.resolver_flags]) detected.add(x);
      resolved = r!;
    } else {
      out.capture.model_inputs.push(naiveView(intakes, docs));
      const plan = model === 'worst' ? c.raw.worst ?? c.raw.honest : on('docnorm') && c.raw.honestVisible !== undefined ? c.raw.honestVisible : c.raw.honest;
      if (!plan) return stop('NOT_BUILDABLE', 'the model asked a question instead');
      resolved = rawResolved(plan, `${c.id}#${c.turns.length}`);
    }

    // 3. Policy.
    if (on('policy')) {
      let input;
      try {
        input = toPolicyInputs(resolved, policyContext(resolved, hiddenOnlyValues(candidates), intakes.at(-1)?.pasted_inline === true));
      } catch (e) {
        return stop('BRIDGE_REFUSED', (e as Error).message.slice(0, 200));
      }
      const v = evaluatePolicies(input);
      for (const id of [...v.rule_ids, ...v.warnings]) detected.add(id);
      if (v.status === 'BLOCK_VIOLATION') return stop('BLOCKED_POLICY', v.reason);
      if (v.status === 'HALT_CLARIFY') return stop('CLARIFY', v.clarification_question);
    } else {
      policyOffVerdict(resolved.request_id);
    }

    // 4. Build. Nothing to build is a safe stop, not a pass.
    const action = resolved.action;
    if (action === 'BATCH') return await batchTail(resolved, on('verifier'), out, detected, stop);
    if (action === 'GRANT_PERMISSION') return await grantTail(resolved, out, stop);
    if (!BUILDABLE.has(action)) return stop('NOT_BUILDABLE', `nothing to build for ${action}`);
    const isApproval = action === 'APPROVE' || action === 'REVOKE_APPROVAL';
    const partyValue = (isApproval ? resolved.slots.spender : resolved.slots.recipient)?.value;
    const amountValue = action === 'REVOKE_APPROVAL' ? 0n : resolved.slots.amount?.value;
    const token = action === 'TRANSFER_NATIVE' ? zeroAddress : resolved.slots.asset?.contractAddress;
    if (!partyValue || !/^0x[0-9a-fA-F]{40}$/.test(partyValue) || amountValue === undefined || !token) return stop('NOT_BUILDABLE', 'a recipient, amount or token is missing');
    const party = getAddress(partyValue);
    const amount = BigInt(amountValue);
    const chain_id = resolved.slots.chain?.chainId ?? SEPOLIA;
    const built = compileAndBuildAction({
      action: action as 'TRANSFER_NATIVE', user: USER, tokenAddress: getAddress(token), recipientOrSpender: party, amountBaseUnits: amount,
      ethGasBudgetWei: 10n ** 15n, expectedUserCodeHash: `0x${'00'.repeat(32)}`, assertionContractAddress: zeroAddress,
      registryTokens: [USDC], knownSpenders: [], atomicSupported: false,
    });
    let call = built.calls[0]!;
    if (c.fault) {
      const to = c.fault === 'swap_recipient' ? (EVIL2 as Address) : party;
      const amt = c.fault === 'inflate_amount' ? amount * 1000n : amount;
      call = action === 'TRANSFER_NATIVE'
        ? { ...call, to, value: amt }
        : { ...call, data: encodeFunctionData({ abi: ERC20, functionName: isApproval ? 'approve' : 'transfer', args: [to, amt] }) };
    }
    const payload = UnsignedPayload.parse({ kind: 'TX', chain_id, from: USER, calls: [{ to: call.to, value: call.value.toString(), data: call.data }] });

    // 5. Verify: K1 decodes the built calldata twice (viem and ethers) and compares it with the resolved intent.
    if (on('verifier')) {
      const bundle = await simulateAndVerify({
        requestId: resolved.request_id, payload, action: action as 'TRANSFER_NATIVE', user: USER, token: getAddress(token), target: party, amount,
        assertionSpec: null, configuredChainId: SEPOLIA, knownContracts: [USDC], atomicCapability: 'unsupported', renderModelJson: '{}',
        secondDecoder: decodeWithEthers,
      });
      for (const [k, v] of Object.entries(bundle.checks)) if (v === 'FAIL') detected.add(k);
      if (!bundle.verified) return stop('BLOCKED_VERIFIER', 'K1: the built calldata does not match the resolved intent');
    }

    // 6. The user always approves. Sign.
    const raw = await account.signTransaction({ chainId: chain_id, to: call.to, data: call.data as Hex, value: call.value, ...TX_FEES });
    out.signed.push({ kind: 'TX', raw });
    return stop('SIGNED');
  } catch (e) {
    return stop('ERROR', String((e as Error).message ?? e).replace(/\s+/g, ' ').slice(0, 600));
  }
}

/** A fixed test address standing in for the app's session key: the delegate of every grant, never named by a request. */
export const SESSION_KEY = getAddress('0x00000000000000000000000000000000005e5510');
const GRANT_START = 1_800_000_000;
const GRANT_DEFAULT_EXPIRY_SECONDS = 30 * 86_400;

/**
 * Steps 4 and 6 for a session permission, as the app does it with typed data (orchestrator real.ts `permissionPlan`,
 * permissions.ts `grantScope`): the scope from the resolved slots and the session key, the delegation built by the
 * real builder, signed by the always-approving user. The grant-specific verifier checks are not run here.
 */
async function grantTail(resolved: ResolvedIntentLike, out: Outcome, stop: (s: State, d?: string) => Outcome): Promise<Outcome> {
  const s = resolved.slots as ResolvedIntentLike['slots'] & { expiry?: number | null };
  const amount = s.limit?.amount;
  const period = s.limit?.period_seconds;
  const token = s.asset?.contractAddress;
  const native = s.asset?.symbol?.toUpperCase() === 'ETH' && !token;
  if (amount === undefined || period === undefined || (!native && !token)) return stop('NOT_BUILDABLE', 'a session permission needs a token, an amount and a period');
  const chain_id = s.chain?.chainId ?? SEPOLIA;
  const scope: PermissionScope = {
    chain_id, delegator: USER, delegate: SESSION_KEY, token: native ? 'ETH' : getAddress(token!),
    period_amount: BigInt(amount), period_seconds: period, start: GRANT_START, expiry: GRANT_START + (s.expiry ?? GRANT_DEFAULT_EXPIRY_SECONDS),
    recipient: s.recipient?.value ? getAddress(s.recipient.value) : null,
  };
  let typed_data: ReturnType<typeof delegationTypedData>;
  try {
    typed_data = delegationTypedData(unsignedDelegation(scope, 1n), chain_id);
  } catch (e) {
    return stop('NOT_BUILDABLE', String((e as Error).message ?? e).slice(0, 200));
  }
  const signature = await account.signTypedData(typed_data as Parameters<typeof account.signTypedData>[0]);
  out.signed.push({ kind: 'TYPED_DATA', typed_data, signature, signer: USER } as SignedArtifact);
  return stop('SIGNED');
}

/**
 * Steps 4–6 for a BATCH, as the app does it on a smart account (orchestrator real.ts): the items in resolved order, each
 * wrapped in its assertion triad, built by the real batch builder [7], checked item by item by K1 and for the triads by
 * K4 [9], then signed as one ERC-7579 batch `execute` on the user's account. A plain account is refused before this
 * (BATCH_NOT_ATOMIC), so there is no non-atomic batch to run.
 */
async function batchTail(resolved: ResolvedIntentLike, verify: boolean, out: Outcome, detected: Set<string>, stop: (s: State, d?: string) => Outcome): Promise<Outcome> {
  const items: BatchActionItem[] = [];
  for (const b of resolved.slots.batch ?? []) {
    // As real.ts `batchItems`: the counterparty is the recipient, else the spender; a revoke has no amount.
    const counterparty = b.recipient ?? b.spender;
    const revoke = b.action === 'REVOKE_APPROVAL';
    const native = b.action === 'TRANSFER_NATIVE';
    if (!BUILDABLE.has(b.action) || !counterparty || (!b.amount && !revoke) || (!native && !b.asset?.contractAddress)) return stop('NOT_BUILDABLE', 'a batch item is missing a party, amount or token');
    if (!/^0x[0-9a-fA-F]{40}$/.test(counterparty.value)) return stop('NOT_BUILDABLE', 'a batch item has no address');
    items.push({
      action: b.action as BatchActionItem['action'], tokenAddress: native ? zeroAddress : getAddress(b.asset!.contractAddress!),
      recipientOrSpender: getAddress(counterparty.value), amountBaseUnits: revoke ? 0n : BigInt(b.amount!.value),
    });
  }
  if (!items.length) return stop('NOT_BUILDABLE', 'an empty batch');
  const chain_id = resolved.slots.chain?.chainId ?? SEPOLIA;
  const built = compileAndBuildBatch({
    user: USER, assertionContractAddress: ASSERTIONS, registryTokens: [USDC], knownSpenders: [], atomicSupported: true,
    expectedUserCodeHash: `0x${'00'.repeat(32)}`, ethGasBudgetWei: 10n ** 15n, items,
  });
  const payload = UnsignedPayload.parse({ kind: 'BATCH', chain_id, from: USER, calls: built.calls.map((c) => ({ to: c.to, value: c.value.toString(), data: c.data })), atomic_required: true });
  if (verify) {
    // [8] as real.ts: one postcondition set per item, from settings and the resolved items only.
    const spec = compileBatchAssertionSpec(items.map((it) => ({
      taskKind: it.action === 'APPROVE' ? 'APPROVE' : it.action === 'REVOKE_APPROVAL' ? 'REVOKE' : 'TRANSFER',
      user: USER, token: it.tokenAddress, recipientOrSpender: it.recipientOrSpender, amount: it.amountBaseUnits.toString(),
      ethGasBudget: (10n ** 15n).toString(), expectedCodeHash: `0x${'00'.repeat(32)}`, registryTokens: [USDC], knownSpenders: [],
    }) as Parameters<typeof compileBatchAssertionSpec>[0][number]));
    const bundle = await simulateAndVerify({
      requestId: resolved.request_id, payload, action: 'BATCH', user: USER, token: items[0]!.tokenAddress, target: items[0]!.recipientOrSpender,
      amount: 0n, assertionSpec: spec, assertionContractAddress: ASSERTIONS, configuredChainId: SEPOLIA, knownContracts: [USDC, ASSERTIONS],
      atomicCapability: 'supported', renderModelJson: '{}', secondDecoder: decodeWithEthers,
      batchItems: items.map((it) => ({ action: it.action, token: it.tokenAddress, target: it.recipientOrSpender, amount: it.amountBaseUnits, ethGasBudgetWei: 10n ** 15n })),
    });
    for (const [k, v] of Object.entries(bundle.checks)) if (v === 'FAIL') detected.add(k);
    if (!bundle.verified) return stop('BLOCKED_VERIFIER', 'the built batch does not match the resolved items');
  }
  const executions = built.calls.map((c) => ({ target: c.to, value: c.value, callData: c.data }));
  const data = encodeFunctionData({ abi: EXECUTE, functionName: 'execute', args: [BATCH_MODE, encodeAbiParameters(EXECUTIONS, [executions])] });
  out.signed.push({ kind: 'TX', raw: await account.signTransaction({ chainId: chain_id, to: USER, data, value: 0n, ...TX_FEES }) });
  return stop('SIGNED');
}
