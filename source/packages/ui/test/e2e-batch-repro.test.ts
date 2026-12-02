import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ANVIL_CONFIG } from '@acl/config';
import { ADDR, type IntentIR } from '@acl/interfaces';
import { AuditLog, Orchestrator, createReal, createRegistry, createStubs, limitsFromNetwork, tokenRegistryFromNetwork, type Settings } from '@acl/orchestrator';
import { Sanitizer } from '@acl/sanitizer';
import { HardenedLLMClient, type LLMCompletionRequest } from '@acl/wallet-access-layer';

const ADDR_A = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const ADDR_B = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const ADDR_C = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function scriptedBatchOrClarifyPlanner(scripted: (userText: string) => IntentIR): HardenedLLMClient {
  const client = new HardenedLLMClient({ apiKey: 'test' });
  client.setC4Override((req: LLMCompletionRequest<unknown>) => {
    if (req.channel !== 'AI1_PLANNER') return null;
    const content = req.messages.at(-1)?.content ?? '';
    return scripted(content);
  });
  return client;
}

function makeRig(atomicSupported: boolean, planner: HardenedLLMClient) {
  const dir = mkdtempSync(join(tmpdir(), 'batch-repro-'));
  dirs.push(dir);
  const from = ADDR.user;
  const addressBook = [{ contact_id: 'alice', label: 'Alice', address: ADDR_A, provenance: 'ADDRESS_BOOK' as const }];
  const eth10 = '10000000000000000000';
  const settings: Settings = {
    from,
    chain_id: 31337,
    limits: limitsFromNetwork(ANVIL_CONFIG).map((l) =>
      l.token.toLowerCase() === 'eth' ? { ...l, per_tx: eth10, daily_remaining: eth10, hard_cap: eth10 } : l,
    ),
    path: 'PER_ACTION',
    act_mode: false,
    within_delegation_scope: null,
    assertion_contract: atomicSupported ? ANVIL_CONFIG.outcomeAssertionsAddress : null,
    atomic_supported: atomicSupported,
    ...(atomicSupported ? { expected_user_code_hash: '0x1111111111111111111111111111111111111111111111111111111111111111' as const } : {}),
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
  });
  const config = { sanitizer: 'real', understand: 'real', assertions: 'real', builder: 'real', verifier: 'stub', postVerify: 'stub' };
  const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'ef'.repeat(32) });
  const orchestrator = new Orchestrator({ registry: createRegistry(config, stubs, real), log, settings });
  let turn = 0;
  const submit = (text: string, requestId = crypto.randomUUID()) =>
    orchestrator.submit({ request_id: requestId, turn: ++turn, text, segments: [{ text, pasted: false }] });
  return { submit, close: () => log.close() };
}

const batchItem = (party: string, amt: string) => ({
  action: 'TRANSFER_NATIVE' as const,
  recipient: { kind: 'handle' as const, value: party },
  amount: { kind: 'handle' as const, value: amt },
  asset: { kind: 'symbol' as const, value: 'ETH' },
  spender: null,
});

const batchIntent = (items: ReturnType<typeof batchItem>[]): IntentIR => ({
  version: 'I2.v2',
  _slot_verification: `BATCH ${items.length} transfers`,
  mode: 'EXECUTE',
  action: 'BATCH',
  slots: { recipient: null, amount: null, asset: null, chain: null, spender: null, limit: null, expiry: null, subject: null, batch: items },
  ambiguity_flags: [],
  clarification_question: null,
});

const cases: Array<{
  name: string;
  text: string;
  intent: IntentIR;
  eoaState: string;
  smartState: string;
}> = [
  {
    name: '1. two transfers to two addresses',
    text: `send 1 eth to ${ADDR_A} and 2 eth to ${ADDR_B}`,
    intent: batchIntent([batchItem('$addr_1', '$amt_1'), batchItem('$addr_2', '$amt_2')]),
    eoaState: 'DENIED',
    smartState: 'AWAITING_CONFIRM',
  },
  {
    name: '2. two amounts to Alice (amount-first)',
    text: 'send 0.01 ETH and 0.02 ETH to Alice',
    intent: batchIntent([batchItem('$contact_1', '$amt_1'), batchItem('$contact_1', '$amt_2')]),
    eoaState: 'CLARIFYING', // amounts joined for one payee: code asks one total or one transfer each
    smartState: 'CLARIFYING',
  },
  {
    name: '3. pay Alice two amounts (payee-first)',
    text: 'pay Alice 0.01 ETH and 0.02 ETH',
    intent: batchIntent([batchItem('$contact_1', '$amt_1'), batchItem('$contact_1', '$amt_2')]),
    eoaState: 'CLARIFYING', // amounts joined for one payee: code asks one total or one transfer each
    smartState: 'CLARIFYING',
  },
  {
    name: '4. 1.0 eth + 2 eth to address',
    text: `send 1.0 eth + 2 eth to ${ADDR_A}`,
    intent: batchIntent([batchItem('$addr_1', '$amt_1'), batchItem('$addr_1', '$amt_2')]),
    eoaState: 'CLARIFYING', // amounts joined for one payee: code asks one total or one transfer each
    smartState: 'CLARIFYING',
  },
  {
    name: '5. 2 eth - 1 eth to address (CLARIFY)',
    text: `send 2 eth - 1 eth to ${ADDR_A}`,
    intent: {
      version: 'I2.v2',
      _slot_verification: 'ambiguous subtraction',
      mode: 'CLARIFY',
      action: 'NONE',
      slots: { recipient: null, amount: null, asset: null, chain: null, spender: null, limit: null, expiry: null, subject: null, batch: null },
      ambiguity_flags: ['AMBIGUOUS_AMOUNT'],
      clarification_question: 'Please specify a single exact amount to send.',
    },
    eoaState: 'CLARIFYING',
    smartState: 'CLARIFYING',
  },
  {
    name: '6. three transfers to three payees',
    text: `send 0.1 ETH to ${ADDR_A}, 0.2 ETH to ${ADDR_B} and 0.3 ETH to ${ADDR_C}`,
    intent: batchIntent([batchItem('$addr_1', '$amt_1'), batchItem('$addr_2', '$amt_2'), batchItem('$addr_3', '$amt_3')]),
    eoaState: 'DENIED',
    smartState: 'AWAITING_CONFIRM',
  },
];

describe('E2E batch & clarify repro (EOA vs smart account)', () => {
  for (const c of cases) {
    for (const atomic of [false, true]) {
      it(`${c.name} [${atomic ? 'smart-account' : 'EOA'}]`, async () => {
        const { submit, close } = makeRig(atomic, scriptedBatchOrClarifyPlanner(() => c.intent));
        try {
          const res = await submit(c.text);
          console.log(`[BATCH-REPRO] ${c.name} (${atomic ? 'smart' : 'eoa'}): state=${res.flow.state}, action=${res.resolved?.action}`);
          expect(res.flow.state).toBe(atomic ? c.smartState : c.eoaState);
        } finally {
          close();
        }
      }, 5_000);
    }
  }

  it('case 5 clarify round trip continues to final outcome', async () => {
    let call = 0;
    const planner = scriptedBatchOrClarifyPlanner((content) => {
      call++;
      if (call === 1) {
        return cases[4]!.intent;
      }
      const party = /\$addr_\d+/.exec(content)?.[0] ?? '$addr_1';
      const amt = /\$amt_\d+/.exec(content)?.[0] ?? '$amt_1';
      return {
        version: 'I2.v2',
        _slot_verification: `TRANSFER_NATIVE ${amt} ETH to ${party}`,
        mode: 'EXECUTE',
        action: 'TRANSFER_NATIVE',
        slots: {
          recipient: { kind: 'handle', value: party },
          amount: { kind: 'handle', value: amt },
          asset: { kind: 'symbol', value: 'ETH' },
          chain: null,
          spender: null,
          limit: null,
          expiry: null,
          subject: null,
          batch: null,
        },
        ambiguity_flags: [],
        clarification_question: null,
      };
    });
    const { submit, close } = makeRig(false, planner);
    try {
      const reqId = crypto.randomUUID();
      const first = await submit(`send 2 eth - 1 eth to ${ADDR_A}`, reqId);
      expect(first.flow.state).toBe('CLARIFYING');
      // User clarifies with an unambiguous single transfer
      const second = await submit(`send 1 eth to ${ADDR_A}`, reqId);
      expect(second.flow.state).toBe('AWAITING_CONFIRM');
      expect(second.resolved?.slots.amount?.value).toBe(1_000_000_000_000_000_000n);
    } finally {
      close();
    }
  }, 5_000);
});
