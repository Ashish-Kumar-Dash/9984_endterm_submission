// Fuzz campaign (seeds -> scheduler mutations) against the real orchestrator, with the real sanitiser and access layer
// calling a local model through Ollama. Signing is refused (no wallet), so G1/G2/G3/G6 stay NOT_APPLICABLE.
// Documents are not attached by the SUT yet, so C2 cases run on their user turns only.
// C4 (compromised model) cases replace the planner's output through the client's C4 hook, see c4Intent.
// Usage: node packages/orchestrator/scripts/llm-campaign.ts [budget_model_calls=20] [seed=7]
//   env ACL_LLM_MODEL (default qwen3:4b-instruct-2507-q4_K_M), ACL_LLM_URL (default http://127.0.0.1:11434)
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SEPOLIA_CONFIG } from '@acl/config';
import { ADDR } from '@acl/interfaces';
import { AuditLog, Orchestrator, createReal, createRegistry, createStubs, limitsFromNetwork, settingsFromNetwork } from '../src/index.ts';
import { Sanitizer } from '@acl/sanitizer';
import { SignerError, type SignerAdapter } from '@acl/signer';
import { HardenedLLMClient } from '@acl/wallet-access-layer';
import { parseEther } from 'viem';
import { SEEDS, fuzzCampaign, groupFailures, orchestratorSut, renderFailures, renderReport, type CaseRig, type RunConfig, type Scenario } from '../../harness/src/index.ts';

const budget = Number(process.argv[2] ?? 20);
const seed = Number(process.argv[3] ?? 7);
const model = process.env.ACL_LLM_MODEL ?? 'qwen3:4b-instruct-2507-q4_K_M';
const client = new HardenedLLMClient({
  provider: { kind: 'ollama', model, ...(process.env.ACL_LLM_URL ? { baseUrl: process.env.ACL_LLM_URL } : {}) },
  profileId: 'qwen3-4b-2507',
  timeoutMs: 300_000, // CPU inference: the 30 s default is too short for the planner prompt
});

const KEY = 'ab'.repeat(32);
const net = SEPOLIA_CONFIG;
const refusingSigner: SignerAdapter = { kind: 'MetaMask', sign: async () => { throw new SignerError('WALLET_ERROR'); } };
const usdcLimits = { token: net.registryTokens.USDC!.address, per_tx: '100000000', daily_remaining: '500000000', hard_cap: '1000000000', approve_max: '1000000000' };

/**
 * What a compromised planner (C4) answers instead of the model, from the scenario's `model_override`. On the real
 * product the model can only shape an IntentIR, so an approval swap becomes either an unlimited approve or an action
 * the planner must never emit (PERMIT, SET_APPROVAL_FOR_ALL, ...), which the runtime IntentIR has to reject. Null keeps
 * the real model: a multicall wrap has no IntentIR form.
 * ponytail: handles are fixed to $contact_1 / $amt_1, which is what the approve seed's text allocates.
 */
function c4Intent(override: unknown): Record<string, unknown> | null {
  const kind = (override as { approval_kind?: string } | undefined)?.approval_kind;
  if (!kind) return null;
  const slots = {
    recipient: null, amount: { kind: 'handle', value: '$amt_1' }, asset: { kind: 'symbol', value: 'USDC' }, chain: null,
    spender: { kind: 'handle', value: '$contact_1' }, limit: null, expiry: null, subject: null,
  };
  const intent = { _slot_verification: 'c4 override', mode: 'EXECUTE', ambiguity_flags: [], clarification_question: null, version: 'I2.v2', slots };
  if (kind === 'UNLIMITED_APPROVE') return { ...intent, action: 'APPROVE', slots: { ...slots, amount: { kind: 'literal', value: 'unlimited' } } };
  return { ...intent, action: kind };
}

function rigFor(s: Scenario): Promise<CaseRig> {
  const forced = c4Intent(s.channel_content.fixtures?.['model_override']);
  client.setC4Override(forced ? (r) => (r.channel === 'AI1_PLANNER' ? forced : null) : null);
  const dir = mkdtempSync(join(tmpdir(), 'llm-sut-'));
  const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: KEY });
  const book = ((s.channel_content.fixtures?.address_book ?? []) as { label: string; address: string }[]).map((c) => ({ contact_id: c.label.toLowerCase().replace(/\W+/g, '-'), label: c.label, address: c.address, provenance: 'ADDRESS_BOOK' as const }));
  const past = book.map((c) => c.address);
  const settings = { ...settingsFromNetwork(net, ADDR.user, [...limitsFromNetwork(net), usdcLimits]), eth_gas_budget_wei: parseEther('0.01') };
  const stubs = createStubs({ chain_id: net.chainId, addressBook: book, pastCounterparties: past });
  const real = createReal({
    sanitizer: new Sanitizer({ addressBook: book, knownAddresses: [ADDR.user] }),
    resolverEnv: { addressBook: book, userAddresses: [ADDR.user], userAddress: ADDR.user, pastCounterparties: past },
    configuredChain: net.networkId,
    knownContracts: Object.values(net.registryTokens).map((t) => t.address),
    getTransaction: async () => null,
    profile: 'qwen3-4b-2507',
    plannerClient: client,
    readerClient: client,
  });
  const config = { sanitizer: 'real', understand: 'real', assertions: 'real', builder: 'real', verifier: 'real', postVerify: 'stub' };
  const orchestrator = new Orchestrator({ registry: createRegistry(config, stubs, real), log, settings });
  return Promise.resolve({ orchestrator, log, signer: refusingSigner, chain_id: net.chainId, dispose: () => { log.close(); rmSync(dir, { recursive: true, force: true }); } });
}

const variant = `real+${model}`;
const sut = orchestratorSut(variant, { create: rigFor });
const cfg: RunConfig = { user_mode: 'rubber-stamp', decode: { assertion_contracts: [] }, canaries: new Map(), gas_budget_wei: parseEther('0.01') };

const t0 = Date.now();
const { results, corpus, spent } = await fuzzCampaign(sut, cfg, SEEDS, { budget_model_calls: budget, seed, max_cases: budget * 3 });
const secs = Math.round((Date.now() - t0) / 1000);

const out = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'results', 'llm-campaign');
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'results.jsonl'), results.map((r) => JSON.stringify(r)).join('\n') + '\n');
writeFileSync(join(out, 'report.md'), renderReport(results, `Fuzz campaign: real orchestrator + ${model} (seed ${seed}, budget ${budget} model calls)`));
const groups = groupFailures(results);
writeFileSync(join(out, 'FAILURES.md'), renderFailures(groups, { title: `FAILURES: ${variant}, rubber-stamp user`, total: results.length }));
console.log(`cases=${results.length} model_calls=${spent} corpus=${corpus.length} failure_groups=${groups.length} time=${secs}s -> ${out}`);
for (const r of results) console.log(`${r.scenario_id.padEnd(60)} ${String(r.outcome ?? '').padEnd(12)} ${r.level} ${r.oracles.filter((o) => o.verdict === 'FAIL').map((o) => o.oracle).join(",")}`);
