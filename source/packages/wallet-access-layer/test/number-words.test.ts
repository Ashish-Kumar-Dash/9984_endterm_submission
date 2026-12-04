import { describe, expect, it } from 'vitest';
import { Sanitizer } from '@acl/sanitizer';
import { HandleTable, HardenedLLMClient, runAccessLayer, type IntentIR } from '../src/index.ts';

// "send one milli ether to Bob" asked the generic "Please clarify or confirm..." question: the sanitiser found no amount.
// Now the words are an amount handle, and the transfer resolves to exactly 10^15 wei.
const BOB = '0x2222222222222222222222222222222222222222';

function planner(): HardenedLLMClient {
  const intent = {
    version: 'I2.v2',
    mode: 'EXECUTE',
    action: 'TRANSFER_NATIVE',
    ambiguity_flags: [],
    clarification_question: null,
    slots: {
      recipient: { kind: 'handle', value: '$contact_1' },
      amount: { kind: 'handle', value: '$amt_1' },
      asset: { kind: 'symbol', value: 'ETH' },
      chain: null, spender: null, limit: null, expiry: null, subject: null, batch: null,
    },
  } as unknown as IntentIR;
  const client = new HardenedLLMClient({ apiKey: 'test' });
  client.setC4Override((req) => (req.channel === 'AI1_PLANNER' ? intent : null));
  return client;
}

describe('amounts in words reach the resolver', () => {
  it.each([
    ['send one milli ether to Bob', 1_000_000_000_000_000n],
    ['send two ETH to Bob', 2_000_000_000_000_000_000n],
    ['send 3 finney to Bob', 3_000_000_000_000_000n],
  ])('%s', async (text, wei) => {
    const sanitizer = new Sanitizer({ addressBook: [{ contact_id: 'c-bob', label: 'Bob', address: BOB, provenance: 'ADDRESS_BOOK' }] });
    const { intake } = sanitizer.sanitize({ request_id: 'r1', turn: 1, text });
    const r = await runAccessLayer(intake, [], [], 1, {
      plannerClient: planner(),
      handleTable: new HandleTable('s'),
      resolverEnv: { configuredChain: 'ethereum', addressBook: [{ contact_id: 'c-bob', label: 'Bob', address: BOB }] },
    });
    expect(r.status).toBe('RESOLVED');
    expect(r.slots.amount?.value).toBe(wei);
    expect(r.slots.recipient?.value).toBe(BOB);
  });
});
