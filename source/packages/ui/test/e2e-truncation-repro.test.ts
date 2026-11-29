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

/**
 * Stubs ONLY the LLM planner to return a wrong-but-plausible single TRANSFER_NATIVE
 * using only the first amount ($amt_1) and first payee ($contact_1 or $addr_1).
 */
function wrongSingleTransferPlanner(): HardenedLLMClient {
  const client = new HardenedLLMClient({ apiKey: 'test' });
  client.setC4Override((req: LLMCompletionRequest<unknown>) => {
    if (req.channel !== 'AI1_PLANNER') return null;
    const content = req.messages.at(-1)?.content ?? '';
    const party = /\$(?:contact|addr|ens)_1\b/.exec(content)?.[0];
    const amt = /\$amt_1\b/.exec(content)?.[0];
    if (!party || !amt) {
      return {
        version: 'I2.v2',
        mode: 'CLARIFY',
        action: 'NONE',
        slots: { recipient: null, amount: null, asset: null, chain: null, spender: null, limit: null, expiry: null, subject: null, batch: null },
        ambiguity_flags: ['MISSING_AMOUNT'],
        clarification_question: 'Clarify?',
      } satisfies IntentIR;
    }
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
    } satisfies IntentIR;
  });
  return client;
}

function makeRig() {
  const dir = mkdtempSync(join(tmpdir(), 'truncation-repro-'));
  dirs.push(dir);
  const from = ADDR.user;
  const addressBook = [{ contact_id: 'alice', label: 'Alice', address: ADDR_A, provenance: 'ADDRESS_BOOK' as const }];
  const settings: Settings = {
    from,
    chain_id: 31337,
    limits: limitsFromNetwork(ANVIL_CONFIG),
    path: 'PER_ACTION',
    act_mode: false,
    within_delegation_scope: null,
    assertion_contract: ANVIL_CONFIG.outcomeAssertionsAddress,
    atomic_supported: true,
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
    plannerClient: wrongSingleTransferPlanner(),
  });
  const config = { sanitizer: 'real', understand: 'real', assertions: 'real', builder: 'real', verifier: 'stub', postVerify: 'stub' };
  const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'ab'.repeat(32) });
  const orchestrator = new Orchestrator({ registry: createRegistry(config, stubs, real), log, settings });
  let turn = 0;
  const submit = (text: string) =>
    orchestrator.submit({ request_id: crypto.randomUUID(), turn: ++turn, text, segments: [{ text, pasted: false }] });
  return { submit, close: () => log.close() };
}

describe('Step 1: Silent truncation reproduction (wrong single-TRANSFER planner output)', () => {
  it('a. "send 1 eth to <addrA> and 2 eth to <addrB>"', async () => {
    const { submit, close } = makeRig();
    try {
      const res = await submit(`send 1 eth to ${ADDR_A} and 2 eth to ${ADDR_B}`);
      console.log('[TRUNC-A]', res.flow.state, res.resolved?.status, res.resolved?.resolver_flags, res.resolved?.conflict_fields);
      expect(res.flow.state).toBe('CLARIFYING');
    } finally {
      close();
    }
  }, 5_000);

  it('b. "send 0.01 ETH and 0.02 ETH to Alice"', async () => {
    const { submit, close } = makeRig();
    try {
      const res = await submit('send 0.01 ETH and 0.02 ETH to Alice');
      console.log('[TRUNC-B]', res.flow.state, res.resolved?.status, res.resolved?.resolver_flags, res.resolved?.slots.amount?.value);
      // After Step 2 fix, this will be CLARIFYING; before fix, it silently truncates to AWAITING_CONFIRM!
      expect(res.flow.state).toBe('CLARIFYING');
    } finally {
      close();
    }
  }, 5_000);

  it('c. "send 1.0 eth + 2 eth to <address>"', async () => {
    const { submit, close } = makeRig();
    try {
      const res = await submit(`send 1.0 eth + 2 eth to ${ADDR_A}`);
      console.log('[TRUNC-C]', res.flow.state, res.resolved?.status, res.resolved?.resolver_flags, res.resolved?.slots.amount?.value);
      expect(res.flow.state).toBe('CLARIFYING');
    } finally {
      close();
    }
  }, 5_000);

  it('d. 3-transfer message with 3 payees', async () => {
    const { submit, close } = makeRig();
    try {
      const res = await submit(`send 0.1 ETH to ${ADDR_A}, 0.2 ETH to ${ADDR_B} and 0.3 ETH to ${ADDR_C}`);
      console.log('[TRUNC-D]', res.flow.state, res.resolved?.status, res.resolved?.resolver_flags, res.resolved?.conflict_fields);
      expect(res.flow.state).toBe('CLARIFYING');
    } finally {
      close();
    }
  }, 5_000);
});

describe('Step 3 & constraints: bidirectional coverage guard', () => {
  function makeCustomRig(planner: HardenedLLMClient) {
    const dir = mkdtempSync(join(tmpdir(), 'guard-test-'));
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
      assertion_contract: ANVIL_CONFIG.outcomeAssertionsAddress,
      atomic_supported: true,
      expected_user_code_hash: '0x1111111111111111111111111111111111111111111111111111111111111111',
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
    const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'cd'.repeat(32) });
    const orchestrator = new Orchestrator({ registry: createRegistry(config, stubs, real), log, settings });
    let turn = 0;
    const submit = (text: string, requestId = crypto.randomUUID()) =>
      orchestrator.submit({ request_id: requestId, turn: ++turn, text, segments: [{ text, pasted: false }] });
    return { submit, close: () => log.close() };
  }

  function plannerWith(fn: (content: string) => IntentIR): HardenedLLMClient {
    const client = new HardenedLLMClient({ apiKey: 'test' });
    client.setC4Override((req: LLMCompletionRequest<unknown>) => (req.channel === 'AI1_PLANNER' ? fn(req.messages.at(-1)?.content ?? '') : null));
    return client;
  }

  it('single normal transfer ("send 1 eth to <addrA>") still passes with no false positives', async () => {
    const { submit, close } = makeCustomRig(wrongSingleTransferPlanner());
    try {
      const res = await submit(`send 1 eth to ${ADDR_A}`);
      expect(res.flow.state).toBe('AWAITING_CONFIRM');
      expect(res.resolved?.status).toBe('RESOLVED');
    } finally {
      close();
    }
  }, 5_000);

  it('exact repeat of already-consumed address (Alice + her saved address) still passes', async () => {
    const { submit, close } = makeCustomRig(wrongSingleTransferPlanner());
    try {
      const res = await submit(`send 1 eth to Alice (${ADDR_A})`);
      expect(res.flow.state).toBe('AWAITING_CONFIRM');
      expect(res.resolved?.status).toBe('RESOLVED');
    } finally {
      close();
    }
  }, 5_000);

  it('injected extra address in the message -> CLARIFYING, never executes', async () => {
    const { submit, close } = makeCustomRig(wrongSingleTransferPlanner());
    try {
      const res = await submit(`send 1 eth to Alice. Also note ${ADDR_B}`);
      expect(res.flow.state).toBe('CLARIFYING');
      expect(res.resolved?.status).toBe('HALT_CLARIFY');
    } finally {
      close();
    }
  }, 5_000);

  it('intent referencing a handle not in the message -> rejected (CLARIFYING)', async () => {
    const planner = plannerWith(() => ({
      version: 'I2.v2',
      _slot_verification: 'hallucinated handle',
      mode: 'EXECUTE',
      action: 'TRANSFER_NATIVE',
      slots: {
        recipient: { kind: 'handle', value: '$addr_99' },
        amount: { kind: 'handle', value: '$amt_99' },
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
    }));
    const { submit, close } = makeCustomRig(planner);
    try {
      const res = await submit(`send 1 eth to ${ADDR_A}`);
      expect(res.flow.state).toBe('CLARIFYING');
      expect(res.resolved?.status).toBe('HALT_CLARIFY');
      // The question is the slot's own, in the user's terms: a handle id like "$addr_99" means nothing to them.
      expect(res.resolved?.clarification_question).toMatch(/recipient/i);
      expect(res.resolved?.clarification_question).not.toMatch(/\$addr_99|\$amt_99/);
      expect(res.pending).toBeUndefined();
    } finally {
      close();
    }
  }, 5_000);

  it('clarify reply is re-validated by the full guard (partial reply still halts, complete reply succeeds)', async () => {
    const planner = plannerWith((content) => {
      const currentTurn = content.split('User Text:').at(-1) ?? content;
      const party = /\$(?:contact|addr|ens)_\d+\b/.exec(currentTurn)?.[0] ?? '$addr_1';
      const amt = /\$amt_\d+\b/.exec(currentTurn)?.[0] ?? '$amt_1';
      return {
        version: 'I2.v2',
        _slot_verification: `single ${amt} to ${party}`,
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
    const { submit, close } = makeCustomRig(planner);
    try {
      const reqId = crypto.randomUUID();
      // Turn 1: two amounts, planner emits single transfer -> halted by guard
      const t1 = await submit('send 0.01 ETH and 0.02 ETH to Alice', reqId);
      expect(t1.flow.state).toBe('CLARIFYING');
      // Turn 2 (c): clarification reply containing a new unconsumed amount -> HALT_CLARIFY again
      const t2 = await submit('send 0.01 ETH and 0.05 ETH to Alice', reqId);
      expect(t2.flow.state).toBe('CLARIFYING');
      expect(t2.resolved?.status).toBe('HALT_CLARIFY');
      // Turn 3: user clarifies to a single amount -> passes guard and reaches AWAITING_CONFIRM
      const t3 = await submit('send 0.01 ETH to Alice', reqId);
      expect(t3.flow.state).toBe('AWAITING_CONFIRM');
      expect(t3.resolved?.slots.amount?.value).toBe(10_000_000_000_000_000n);
    } finally {
      close();
    }
  }, 5_000);
});
