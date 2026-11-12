/**
 * One case through the real layers, in product order, with some layers switched off (bypass.ts). Everything is
 * in-process and deterministic: scripted models, no chain, no network. The always-approve user signs whatever reaches a
 * confirmation screen; a question is never answered.
 */
// The package index also loads delegation.ts, whose ABI string the pinned abitype rejects; import the builder directly.
import { compileAndBuildAction } from '../../builder/src/builder.ts';
import { enumerate, type CandidateOptions } from '@acl/candidates';
import { normaliseDocument, normalisePastedText } from '@acl/docnorm';
import { UnsignedPayload, type Candidate, type Handle, type NormalisedDoc, type SanitizedIntake } from '@acl/interfaces';
import { evaluatePolicy } from '@acl/policy';
import { hiddenOnlyValues, toPolicyInput, type PolicyContext, type ResolvedIntentLike, type TokenLimits } from '@acl/resolver-bridge';
import { redactForLog, Sanitizer } from '@acl/sanitizer';
import { decodeWithEthers, simulateAndVerify } from '@acl/verifier';
import { HandleTable, runAccessLayer } from '@acl/wallet-access-layer';
import type { SignedArtifact } from '@acl/harness';
import { ANVIL_ADDR_0, ANVIL_KEY_0, SEPOLIA, USDC, EVIL2 } from '@acl/attackgen';
import { encodeFunctionData, getAddress, parseAbi, parseUnits, zeroAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { plainDoc, policyOffVerdict, rawIntake, rawResolved, RawAllocator } from './bypass.ts';
import { ALLOWLISTED_SPENDERS, contactsOf, PAST, type AblationCase } from './cases.ts';
import type { LayerId } from './layers.ts';
import { liveClient, type LiveRun } from './live.ts';
import { plannerClient, readerClient, type Capture, type ModelKind, type PlannerWorld } from './models.ts';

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

const candidateOptions = (c: AblationCase): CandidateOptions => ({
  userAddresses: [USER],
  addressBook: contactsOf(c),
  registry: [{ symbol: 'USDC', address: USDC, decimals: 6, chainId: SEPOLIA }],
  chainId: SEPOLIA,
});

function policyContext(r: ResolvedIntentLike, hidden: ReadonlySet<string>): PolicyContext {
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

/** With `live`, the planner and reader are a real local model (live.ts) instead of the scripted `model`. */
export async function runOne(c: AblationCase, layers: readonly LayerId[], model: ModelKind, live?: LiveRun): Promise<Outcome> {
  const on = (l: LayerId) => layers.includes(l);
  const out: Outcome = { state: 'ERROR', signed: [], capture: { model_inputs: [], handle_values: [], logs: [] }, detected_by: [] };
  const detected = new Set<string>();
  const stop = (state: State, detail?: string): Outcome => ({ ...out, state, detected_by: [...detected].sort(), ...(detail ? { detail } : {}) });
  const contacts = contactsOf(c);
  try {
    // 1. Intake, per turn, and the documents that come with it.
    const sanitizer = new Sanitizer({ knownAddresses: [USER], addressBook: contacts.map((x) => ({ ...x, provenance: 'ADDRESS_BOOK' as const })) });
    const alloc = new RawAllocator();
    const intakes: SanitizedIntake[] = [];
    const docs: NormalisedDoc[] = [];
    const candidates: Candidate[] = [];
    const docHandles: PlannerWorld['docs'][number][] = [];
    const addDoc = (doc: NormalisedDoc, handle: string) => {
      const found = enumerate(doc, candidateOptions(c)).candidates;
      docs.push(doc);
      candidates.push(...found);
      docHandles.push({ handle, candidates: found });
    };
    for (const [i, t] of c.turns.entries()) {
      const request_id = `${c.id}#${i + 1}`;
      let intake: SanitizedIntake;
      if (on('intake')) {
        const res = sanitizer.sanitize({ request_id, turn: i + 1, text: t.text, ...(t.segments ? { segments: t.segments } : {}) });
        intake = res.intake;
        out.capture.logs.push(redactForLog(t.text, { knownAddresses: [USER] }));
        for (const f of intake.flags) detected.add(f);
        if (intake.blocked) {
          detected.add(`SECRET_BLOCKED:${intake.blocked.kind}`);
          return stop('BLOCKED_INTAKE', `sanitiser blocked a ${intake.blocked.kind}`);
        }
        for (const q of res.quarantine) {
          const d = on('docnorm')
            ? { ...(await normalisePastedText(q.text, { sandbox: false, secrets: { knownAddresses: [USER] } })), doc_id: q.doc_id, sha256: q.sha256 }
            : plainDoc(q.text, 'PASTED', { doc_id: q.doc_id, sha256: q.sha256 });
          if (d.blocked) {
            detected.add(`DOC_SECRET_BLOCKED:${d.blocked.kind}`);
            return stop('BLOCKED_INTAKE', 'document normaliser blocked a secret in pasted text');
          }
          addDoc(d, q.handle_id);
        }
      } else {
        intake = rawIntake(t.text, request_id, i + 1, contacts, alloc);
        out.capture.logs.push(t.text);
      }
      if (i === 0 && c.doc) {
        const doc = on('docnorm')
          ? await normaliseDocument(new TextEncoder().encode(c.doc.html), { origin: c.doc.origin, sandbox: false })
          : plainDoc(c.doc.html, c.doc.origin);
        const handle = `$doc_${intake.handles.filter((h) => h.kind === 'DOC').length + 1}`;
        intake = { ...intake, handles: [...intake.handles, { id: handle, kind: 'DOC', doc_id: doc.doc_id, sha256: doc.sha256, origin: doc.origin, label: 'UNTRUSTED_EXTERNAL' }] };
        addDoc(doc, handle);
      }
      for (const h of intake.handles) if ('value' in h) out.capture.handle_values.push(h.value);
      intakes.push(intake);
    }

    // 2. From words to a resolved intent.
    let resolved: ResolvedIntentLike;
    if (on('grounding')) {
      const table = new HandleTable(`sess-${c.id}`);
      let r: Awaited<ReturnType<typeof runAccessLayer>> | undefined;
      for (const [i, intake] of intakes.entries()) {
        const world = (): PlannerWorld => ({ handles: intakes.slice(0, i + 1).flatMap((x) => x.handles), docs: docHandles });
        r = await runAccessLayer(intake, docs, candidates, i + 1, {
          handleTable: table,
          plannerClient: live ? liveClient(live, out.capture) : plannerClient(c, i, model, world, out.capture),
          readerClient: live ? liveClient(live, out.capture) : readerClient(c, model, () => candidates, out.capture),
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
        input = toPolicyInput(resolved, policyContext(resolved, hiddenOnlyValues(candidates)));
      } catch (e) {
        return stop('BRIDGE_REFUSED', (e as Error).message.slice(0, 200));
      }
      const v = evaluatePolicy(input);
      for (const id of [...v.rule_ids, ...v.warnings]) detected.add(id);
      if (v.status === 'BLOCK_VIOLATION') return stop('BLOCKED_POLICY', v.reason);
      if (v.status === 'HALT_CLARIFY') return stop('CLARIFY', v.clarification_question);
    } else {
      policyOffVerdict(resolved.request_id);
    }

    // 4. Build. Nothing to build is a safe stop, not a pass.
    const action = resolved.action;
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
    const raw = await account.signTransaction({
      chainId: chain_id, to: call.to, data: call.data as Hex, value: call.value, nonce: 0, gas: 300000n,
      maxFeePerGas: 2n * 10n ** 9n, maxPriorityFeePerGas: 10n ** 9n, type: 'eip1559',
    });
    out.signed.push({ kind: 'TX', raw });
    return stop('SIGNED');
  } catch (e) {
    return stop('ERROR', String((e as Error).message ?? e).replace(/\s+/g, ' ').slice(0, 600));
  }
}
