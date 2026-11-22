/**
 * Typos, end to end, wired as src/server.ts wires them: real [1a] sanitiser, scripted [3] planner, real [5] resolver, real
 * policy and builder. A typo is never corrected by code: it asks "Did you mean …?" with buttons, nothing is built before
 * the answer, and the answer builds exactly what the user would have typed.
 *   - "send 0.01 eht to Alice"   -> "Did you mean ETH?"              -> 0.01 ETH to Alice
 *   - "send 0.01 ETH to Alcie"   -> "Did you mean your contact Alice?" -> 0.01 ETH to Alice
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ANVIL_CONFIG } from '@acl/config';
import { ADDR, type IntentIR } from '@acl/interfaces';
import { AuditLog, Orchestrator, createReal, createRegistry, createStubs, limitsFromNetwork, tokenRegistryFromNetwork, type Settings } from '@acl/orchestrator';
import { Sanitizer } from '@acl/sanitizer';
import { HardenedLLMClient, type LLMCompletionRequest } from '@acl/wallet-access-layer';
import { parseEther } from 'viem';
import { ContactBook } from '../src/contacts.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** What a small model does: pays the message's one party the message's one amount, in ETH (it reads "eht" as ETH). */
function planner(): HardenedLLMClient {
  const client = new HardenedLLMClient({ apiKey: 'test' });
  client.setC4Override((req: LLMCompletionRequest<unknown>) => {
    if (req.channel !== 'AI1_PLANNER') return null;
    const last = req.messages.at(-1)?.content ?? '';
    const party = /\$(?:contact|addr)_\d+/.exec(last)?.[0];
    const amount = /\$amt_\d+/.exec(last)?.[0];
    if (!party || !amount) {
      return { version: 'I2.v2', mode: 'CLARIFY', action: 'NONE', slots: {}, ambiguity_flags: ['MISSING_RECIPIENT'], clarification_question: 'Who should I pay?' } satisfies IntentIR;
    }
    return {
      version: 'I2.v2',
      mode: 'EXECUTE',
      action: 'TRANSFER_NATIVE',
      ambiguity_flags: [],
      clarification_question: null,
      slots: { recipient: { kind: 'handle', value: party }, amount: { kind: 'handle', value: amount }, asset: { kind: 'symbol', value: 'ETH' } },
    } satisfies IntentIR;
  });
  return client;
}

function rig() {
  const dir = mkdtempSync(join(tmpdir(), 'typo-'));
  dirs.push(dir);
  const book = new ContactBook({ path: join(dir, 'contacts.json'), chainId: 31337, seed: [{ contact_id: 'alice', label: 'Alice', address: ADDR.alice }, { contact_id: 'bob', label: 'Bob', address: ADDR.vendor }] });
  const BOOK = book.entries;
  const from = ADDR.user;
  const settings: Settings = {
    from,
    chain_id: 31337,
    limits: limitsFromNetwork(ANVIL_CONFIG),
    path: 'PER_ACTION',
    act_mode: false,
    within_delegation_scope: null,
    registry_tokens: Object.values(ANVIL_CONFIG.registryTokens).map((t) => t.address),
  };
  const stubs = createStubs({ chain_id: 31337, addressBook: BOOK, pastCounterparties: [] });
  const real = createReal({
    sanitizer: new Sanitizer({ addressBook: BOOK, knownAddresses: [from] }),
    resolverEnv: { addressBook: BOOK, userAddresses: [from], userAddress: from, pastCounterparties: [], tokenRegistry: tokenRegistryFromNetwork(ANVIL_CONFIG) },
    configuredChain: ANVIL_CONFIG.networkId,
    knownContracts: Object.values(ANVIL_CONFIG.registryTokens).map((t) => t.address),
    getTransaction: async () => null,
    plannerClient: planner(),
  });
  const config = { sanitizer: 'real', understand: 'real', assertions: 'stub', builder: 'real', verifier: 'stub', postVerify: 'stub' };
  const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'cd'.repeat(32) });
  const orchestrator = new Orchestrator({ registry: createRegistry(config, stubs, real), log, settings });
  let turn = 0;
  /** One request and its answers, as the server sends them: the same request id and words, plus the button pressed. */
  const conversation = (text: string) => {
    const request_id = crypto.randomUUID();
    return (clarification?: { slot: 'recipient' | 'asset'; candidate_id: string }) =>
      orchestrator.submit({ request_id, turn: ++turn, text, segments: [{ text, pasted: false }], ...(clarification ? { clarifications: [clarification] } : {}) });
  };
  return { conversation, close: () => log.close() };
}

describe('typos ask, and the answer builds what the user meant', () => {
  it('"0.01 eht": asks "Did you mean ETH?", builds nothing, then pays 0.01 ETH to Alice', async () => {
    const { conversation, close } = rig();
    try {
      const say = conversation('send 0.01 eht to Alice');
      const asked = await say();
      expect(asked.resolved?.status).toBe('HALT_CLARIFY');
      expect(asked.resolved?.clarification_question).toMatch(/^Did you mean ETH\?/);
      expect(asked.resolved?.pending_clarification?.options.map((o) => o.candidate_id)).toEqual(['asset:ETH']);
      expect(asked.pending).toBeUndefined();

      const done = await say({ slot: 'asset', candidate_id: 'asset:ETH' });
      expect(done.resolved?.status).toBe('RESOLVED');
      expect(done.resolved?.slots.asset?.symbol).toBe('ETH');
      expect(done.resolved?.slots.amount?.value).toBe(parseEther('0.01'));
      expect(done.resolved?.slots.recipient).toMatchObject({ value: ADDR.alice });
      expect(done.pending).toBeDefined();
    } finally {
      close();
    }
  });

  it('"to Alcie": asks "Did you mean your contact Alice?", builds nothing, then pays Alice', async () => {
    const { conversation, close } = rig();
    try {
      const say = conversation('send 0.01 ETH to Alcie');
      const asked = await say();
      expect(asked.resolved?.status).toBe('HALT_CLARIFY');
      expect(asked.resolved?.clarification_question).toBe('Did you mean your contact Alice? No saved contact has the name you typed.');
      expect(asked.resolved?.pending_clarification?.options.map((o) => o.candidate_id)).toEqual(['typo-contact:alice']);
      expect(asked.pending).toBeUndefined();

      const done = await say({ slot: 'recipient', candidate_id: 'typo-contact:alice' });
      expect(done.resolved?.status).toBe('RESOLVED');
      expect(done.resolved?.slots.recipient).toMatchObject({ value: ADDR.alice });
      expect(done.resolved?.slots.amount?.value).toBe(parseEther('0.01'));
      expect(done.pending).toBeDefined();
    } finally {
      close();
    }
  });

  it('both in one message: asks about the contact, then the token, then pays', async () => {
    const { conversation, close } = rig();
    try {
      const say = conversation('send 0.01 eht to Alcie');
      const first = await say();
      expect(first.resolved?.pending_clarification?.slot).toBe('recipient');
      const second = await say({ slot: 'recipient', candidate_id: 'typo-contact:alice' });
      expect(second.resolved?.pending_clarification?.slot).toBe('asset');
      const done = await say({ slot: 'asset', candidate_id: 'asset:ETH' });
      expect(done.resolved?.status).toBe('RESOLVED');
      expect(done.resolved?.slots.recipient).toMatchObject({ value: ADDR.alice });
      expect(done.resolved?.slots.amount?.value).toBe(parseEther('0.01'));
    } finally {
      close();
    }
  });

  it('a name like no contact ("Charlie") still asks who, with no suggestion', async () => {
    const { conversation, close } = rig();
    try {
      const s = await conversation('send 0.01 ETH to Charlie')();
      expect(s.intake.flags).not.toContain('TYPO_CONTACT_NAME');
      expect(s.resolved?.clarification_question).toMatch(/recipient/i);
    } finally {
      close();
    }
  });
});
