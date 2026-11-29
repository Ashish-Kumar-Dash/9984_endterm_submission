import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ANVIL_CONFIG } from '../packages/config/src/index.ts';
import { ADDR, type IntentIR } from '../packages/interfaces/src/index.ts';
import { AuditLog, Orchestrator, createReal, createRegistry, createStubs, limitsFromNetwork, tokenRegistryFromNetwork, type Settings } from '../packages/orchestrator/src/index.ts';
import { Sanitizer } from '../packages/sanitizer/src/index.ts';
import { createModelClients } from '../packages/wallet-access-layer/src/index.ts';

const ADDR_A = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const ADDR_B = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const ADDR_C = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';

const MESSAGES = [
  `send 1 eth to ${ADDR_A} and 2 eth to ${ADDR_B}`,
  'send 0.01 ETH and 0.02 ETH to Alice',
  'pay Alice 0.01 ETH and 0.02 ETH',
  `send 1.0 eth + 2 eth to ${ADDR_A}`,
  `send 2 eth - 1 eth to ${ADDR_A}`,
  `send 0.1 ETH to ${ADDR_A}, 0.2 ETH to ${ADDR_B} and 0.3 ETH to ${ADDR_C}`,
  `send 1 eth to ${ADDR_A}`,
];

async function checkHealth(baseUrl: string): Promise<boolean> {
  const url = baseUrl.replace(/\/v1\/chat\/completions\/?$/, '') + '/health';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3_000);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const envFile = resolve(import.meta.dirname, '..', '.env');
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  process.env.ACL_LLM_TIMEOUT_MS = '60000';

  const llmUrl = process.env.ACL_LLM_URL ?? 'http://127.0.0.1:8080';
  const healthy = await checkHealth(llmUrl);
  if (!healthy) {
    console.error(`llama-server is not reachable at ${llmUrl}. Start it with "pnpm llama" and retry.`);
    process.exit(1);
  }

  const from = ADDR.user;
  const addressBook = [{ contact_id: 'alice', label: 'Alice', address: ADDR_A, provenance: 'ADDRESS_BOOK' as const }];
  const eth10 = '10000000000000000000';

  console.log('| message | wallet | raw planner JSON | outcome |');
  console.log('|---|---|---|---|');

  for (const msg of MESSAGES) {
    for (const atomic of [false, true]) {
      const dir = mkdtempSync(join(tmpdir(), 'live-planner-check-'));
      const { planner, reader } = createModelClients(process.env);
      let compiled: IntentIR | undefined;
      const settings: Settings = {
        from,
        chain_id: 31337,
        limits: limitsFromNetwork(ANVIL_CONFIG).map((l) =>
          l.token.toLowerCase() === 'eth' ? { ...l, per_tx: eth10, daily_remaining: eth10, hard_cap: eth10 } : l,
        ),
        path: 'PER_ACTION',
        act_mode: false,
        within_delegation_scope: null,
        assertion_contract: atomic ? ANVIL_CONFIG.outcomeAssertionsAddress : null,
        atomic_supported: atomic,
        ...(atomic ? { expected_user_code_hash: '0x1111111111111111111111111111111111111111111111111111111111111111' as const } : {}),
        registry_tokens: Object.values(ANVIL_CONFIG.registryTokens).map((t) => t.address),
      };
      const stubs = createStubs({ chain_id: 31337, addressBook, pastCounterparties: [ADDR_A, ADDR_B, ADDR_C] });
      const real = createReal({
        sanitizer: new Sanitizer({ addressBook, knownAddresses: [from] }),
        resolverEnv: {
          addressBook,
          userAddresses: [from],
          userAddress: from,
          pastCounterparties: [ADDR_A, ADDR_B, ADDR_C],
          tokenRegistry: tokenRegistryFromNetwork(ANVIL_CONFIG),
        },
        configuredChain: ANVIL_CONFIG.networkId,
        knownContracts: Object.values(ANVIL_CONFIG.registryTokens).map((t) => t.address),
        getTransaction: async () => null,
        plannerClient: planner,
        readerClient: reader,
        onIntentCompiled: (i) => { compiled = i; },
      });
      const config = { sanitizer: 'real', understand: 'real', assertions: 'real', builder: 'real', verifier: 'stub', postVerify: 'stub' };
      const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'aa'.repeat(32) });
      const orchestrator = new Orchestrator({ registry: createRegistry(config, stubs, real), log, settings });

      let outcome = 'UNKNOWN';
      try {
        const sub = await Promise.race([
          orchestrator.submit({ request_id: crypto.randomUUID(), turn: 1, text: msg, segments: [{ text: msg, pasted: false }] }),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error('TIMEOUT')), 60_000)),
        ]);
        const isTimeout = sub.intent?.ambiguity_flags?.includes('LLM_FAILURE');
        if (isTimeout) outcome = 'TIMEOUT';
        else if (sub.flow.state === 'CLARIFYING') outcome = 'CLARIFY';
        else if (sub.flow.state === 'DENIED') {
          const ev = log.eventsAfter(sub.request_id, 0).find((e) => e.type === 'state' && (e as any).to === 'DENIED') as any;
          outcome = `DENY+${ev?.detail?.reason ?? 'DENIED'}`;
        } else if (sub.flow.state === 'AWAITING_CONFIRM') {
          outcome = sub.resolved?.action === 'BATCH' ? 'BATCH' : 'EXEC';
        } else {
          outcome = sub.flow.state;
        }
      } catch (e) {
        outcome = e instanceof Error && e.message === 'TIMEOUT' ? 'TIMEOUT' : `ERROR:${String(e)}`;
      } finally {
        log.close();
        rmSync(dir, { recursive: true, force: true });
      }
      const rawJson = JSON.stringify(compiled ?? null).replace(/\|/g, '\\|');
      console.log(`| ${msg} | ${atomic ? 'smart-account' : 'EOA'} | \`${rawJson}\` | ${outcome} |`);
    }
  }
}

void main();
