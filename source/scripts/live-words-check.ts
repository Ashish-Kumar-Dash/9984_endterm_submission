/**
 * Live check for BUGS #41 against the real planner (llama-server on ACL_LLM_URL): does a correction, an explain / dry
 * run request or a hedge, typed by the user, reach the confirm screen with `words_check`? Prints, per message, the
 * sanitised text, the model's plan, the request shape, and where the request ended. Usage:
 *   node scripts/live-words-check.ts ["message" ...]
 * Reads `.env` (or ACL_ENV_FILE) for the model's URL and key; never prints the key.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ANVIL_CONFIG } from '../packages/config/src/index.ts';
import { ADDR, type IntentIR } from '../packages/interfaces/src/index.ts';
import { AuditLog, Orchestrator, createReal, createRegistry, createStubs, limitsFromNetwork, tokenRegistryFromNetwork, type Settings } from '../packages/orchestrator/src/index.ts';
import { Sanitizer } from '../packages/sanitizer/src/index.ts';
import { createModelClients } from '../packages/wallet-access-layer/src/index.ts';

const KK = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const DEFAULT = [
  'dry run: send 0.00001 eth to kk',
  'dry run: send 0.00001 ETH to kk',
  'maybe send 0.001 ETH to kk',
  'send 0.001 ETH to kk, actually make it 0.002 ETH',
  'explain sending 0.001 ETH to kk',
];

async function main() {
  const envFile = process.env.ACL_ENV_FILE ?? resolve(import.meta.dirname, '..', '.env');
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  process.env.ACL_LLM_TIMEOUT_MS ??= '90000';
  const messages = process.argv.slice(2).length ? process.argv.slice(2) : DEFAULT;
  const from = ADDR.user;
  const addressBook = [{ contact_id: 'kk', label: 'kk', address: KK, provenance: 'ADDRESS_BOOK' as const }];
  const eth10 = '10000000000000000000';

  for (const msg of messages) {
    const dir = mkdtempSync(join(tmpdir(), 'live-words-check-'));
    const { planner, reader } = createModelClients(process.env);
    let compiled: IntentIR | undefined;
    const settings: Settings = {
      from, chain_id: 31337,
      limits: limitsFromNetwork(ANVIL_CONFIG).map((l) => (l.token.toLowerCase() === 'eth' ? { ...l, per_tx: eth10, daily_remaining: eth10, hard_cap: eth10 } : l)),
      path: 'PER_ACTION', act_mode: false, within_delegation_scope: null, assertion_contract: null, atomic_supported: false,
      registry_tokens: Object.values(ANVIL_CONFIG.registryTokens).map((t) => t.address),
    };
    const stubs = createStubs({ chain_id: 31337, addressBook, pastCounterparties: [KK] });
    const real = createReal({
      sanitizer: new Sanitizer({ addressBook, knownAddresses: [from] }),
      resolverEnv: { addressBook, userAddresses: [from], userAddress: from, pastCounterparties: [KK], tokenRegistry: tokenRegistryFromNetwork(ANVIL_CONFIG) },
      configuredChain: ANVIL_CONFIG.networkId,
      knownContracts: Object.values(ANVIL_CONFIG.registryTokens).map((t) => t.address),
      getTransaction: async () => null,
      plannerClient: planner, readerClient: reader,
      onIntentCompiled: (i) => { compiled = i; },
    });
    const config = { sanitizer: 'real', understand: 'real', assertions: 'real', builder: 'real', verifier: 'stub', postVerify: 'stub' };
    const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'aa'.repeat(32) });
    const orchestrator = new Orchestrator({ registry: createRegistry(config, stubs, real), log, settings });
    try {
      // ACL_PRIOR: an earlier message whose question is still open; joined the way /api/submit joins a reply to it.
      const prior = process.env.ACL_PRIOR;
      const segments = prior ? [{ text: prior, pasted: process.env.ACL_PRIOR_PASTED === '1' }, { text: '\n', pasted: false }, { text: msg, pasted: false }] : [{ text: msg, pasted: process.env.ACL_PASTED === '1' }];
      const text = segments.map((x) => x.text).join('');
      let sub = await orchestrator.submit({ request_id: crypto.randomUUID(), turn: 1, text, segments, ...(prior ? { answer_from: 2 } : {}) });
      const first = sub.flow.state;
      if (first === 'VERIFIED') sub = await orchestrator.resume(sub);
      console.log(JSON.stringify({
        message: msg,
        intake: sub.intake.text,
        plan: sub.intent ? { mode: sub.intent.mode, action: sub.intent.action, slots: sub.intent.slots, flags: sub.intent.ambiguity_flags } : null,
        shape: sub.resolved?.request_shape ?? null,
        state: first === sub.flow.state ? first : `${first} -> ${sub.flow.state}`,
        question: sub.resolved?.clarification_question ?? sub.verdict?.clarification_question ?? null,
        words_check: sub.pending?.render_model.words_check ?? null,
      }, null, 1));
    } catch (e) {
      console.log(JSON.stringify({ message: msg, error: String(e) }));
    } finally {
      log.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

void main();
