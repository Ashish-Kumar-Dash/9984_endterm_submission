/**
 * A name that is not a saved contact must end in a question, never in a payment to someone else.
 *
 * Found on Anvil: "send 0.01 ETH to Alice", then "send 0.01 ETH to Charlie" (no contact called Charlie) built a payment to
 * Alice without asking. [1a] mints no handle for "Charlie", but the conversation shares one HandleTable (createReal), so
 * `$contact_1` from the earlier request still resolved, and the planner, which sees the earlier turn in its history,
 * reused it. The scripted planner below does what the model did: it takes the last contact handle anywhere in its input.
 *
 * Wired as src/server.ts wires it (as contacts-pipeline.test.ts is): real [1a], [3] scripted, real [5], real builder.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ANVIL_CONFIG } from '@acl/config';
import { ADDR, type IntentIR } from '@acl/interfaces';
import { AuditLog, Orchestrator, createReal, createRegistry, createStubs, limitsFromNetwork, tokenRegistryFromNetwork, type Settings } from '@acl/orchestrator';
import { Sanitizer } from '@acl/sanitizer';
import { CLARIFY_TEXT, HardenedLLMClient, type LLMCompletionRequest } from '@acl/wallet-access-layer';
import { parseEther } from 'viem';
import { ContactBook } from '../src/contacts.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** "send <amt> ETH to ..." with the last $contact_n or $addr_n the model was shown, this turn or an earlier one. */
function handleReusingPlanner(): HardenedLLMClient {
  const client = new HardenedLLMClient({ apiKey: 'test' });
  client.setC4Override((req: LLMCompletionRequest<unknown>) => {
    if (req.channel !== 'AI1_PLANNER') return null;
    const all = req.messages.map((m) => m.content).join('\n');
    const party = [...all.matchAll(/\$(?:contact|addr)_\d+/g)].at(-1)?.[0];
    const amount = /\$amt_\d+/.exec(req.messages.at(-1)?.content ?? '')?.[0];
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
  const dir = mkdtempSync(join(tmpdir(), 'unknown-name-'));
  dirs.push(dir);
  // The Anvil seed, as src/server.ts starts the book.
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
    plannerClient: handleReusingPlanner(),
  });
  const config = { sanitizer: 'real', understand: 'real', assertions: 'stub', builder: 'real', verifier: 'stub', postVerify: 'stub' };
  const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'cd'.repeat(32) });
  const orchestrator = new Orchestrator({ registry: createRegistry(config, stubs, real), log, settings });
  let turn = 0;
  const ask = (text: string) => orchestrator.submit({ request_id: crypto.randomUUID(), turn: ++turn, text, segments: [{ text, pasted: false }] });
  return { ask, close: () => log.close() };
}

describe('a name that is not a saved contact', () => {
  it('asks who Charlie is instead of paying Alice from the previous request', async () => {
    const { ask, close } = rig();
    try {
      const first = await ask('send 0.01 ETH to Alice');
      expect(first.resolved?.slots.recipient).toMatchObject({ value: ADDR.alice });
      expect(first.resolved?.slots.amount?.value).toBe(parseEther('0.01'));

      const second = await ask('send 0.01 ETH to Charlie');
      expect(second.intake.handles.some((h) => h.kind === 'CONTACT')).toBe(false);
      expect(second.resolved?.slots.recipient ?? null).toBeNull();
      expect(second.resolved?.status).toBe('HALT_CLARIFY');
      expect(second.resolved?.clarification_question).toBe(CLARIFY_TEXT.CONTACT_NOT_FOUND);
      expect(second.pending).toBeUndefined();
    } finally {
      close();
    }
  });

  it('asks on the very first request too, when no earlier handle exists', async () => {
    const { ask, close } = rig();
    try {
      const s = await ask('send 0.01 ETH to Charlie');
      expect(s.resolved?.slots.recipient ?? null).toBeNull();
      expect(s.pending).toBeUndefined();
    } finally {
      close();
    }
  });

  it('still pays Alice when this request names her again', async () => {
    const { ask, close } = rig();
    try {
      await ask('send 0.01 ETH to Charlie');
      const s = await ask('send 0.01 ETH to Alice');
      expect(s.resolved?.slots.recipient).toMatchObject({ value: ADDR.alice });
      expect(s.resolved?.status).toBe('RESOLVED');
    } finally {
      close();
    }
  });
});
