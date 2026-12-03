// "Can you send Soham 0.001 ETH?" (BUGS #110): the resolver stops before anything is built and asks only the ability
// question when nothing else is wrong; anything else wrong (balance, missing amount) asks its own question instead.
// After "Initiate payment" (`initiated`) the same words resolve like the command they now are.
import { describe, expect, it } from 'vitest';
import { Sanitizer } from '@acl/sanitizer';
import { HandleTable, HardenedLLMClient, SHAPE_QUESTION, runAccessLayer, type IntentIR } from '../src/index.ts';

const SOHAM = '0x9FE20917295041A2162915bB07d901895aCbf402';
const book = [{ contact_id: 'c-soham', label: 'soham', address: SOHAM, provenance: 'ADDRESS_BOOK' as const }];

function planner(amount: string | null): HardenedLLMClient {
  const intent = {
    version: 'I2.v2', _slot_verification: '', mode: 'EXECUTE', action: 'TRANSFER_NATIVE', ambiguity_flags: [], clarification_question: null,
    slots: { recipient: { kind: 'handle', value: '$contact_1' }, amount: amount ? { kind: 'handle', value: amount } : null, asset: { kind: 'symbol', value: 'ETH' }, chain: 'sepolia', spender: null, limit: null, expiry: null, subject: null, batch: null },
  } as unknown as IntentIR;
  const c = new HardenedLLMClient({ apiKey: 'test' });
  c.setC4Override((r) => (r.channel === 'AI1_PLANNER' ? intent : null));
  return c;
}

async function run(text: string, opts: { balanceWei?: bigint; initiated?: boolean; amount?: string | null } = {}) {
  const { intake } = new Sanitizer({ addressBook: book }).sanitize({ request_id: 'r', turn: 1, text });
  return runAccessLayer(intake, [], [], 1, {
    plannerClient: planner(opts.amount === undefined ? '$amt_1' : opts.amount),
    handleTable: new HandleTable('t'),
    resolverEnv: { addressBook: book, accountBalances: { ETH: opts.balanceWei ?? 10n ** 18n } },
    ...(opts.initiated ? { initiated: true } : {}),
  });
}

describe('"can you send…?" is answered, never built (BUGS #110)', () => {
  it('ready: asks only the ability question, nothing else is wrong', async () => {
    const r = await run('Can you send Soham 0.001 ETH?');
    expect(r.status).toBe('HALT_CLARIFY');
    expect(r.request_shape?.reasons).toEqual(['ABILITY_QUESTION']);
    expect(r.clarification_question).toBe(SHAPE_QUESTION.ABILITY_QUESTION);
    expect(r.slots.recipient?.value).toBe(SOHAM);
    expect(r.slots.amount?.decimal).toBe('0.001');
  });

  it('not enough balance: the balance question, not the ability one', async () => {
    const r = await run('Can you send Soham 0.001 ETH?', { balanceWei: 10n ** 14n });
    expect(r.status).toBe('HALT_CLARIFY');
    expect(r.resolver_flags).toContain('INSUFFICIENT_BALANCE');
    expect(r.clarification_question).not.toBe(SHAPE_QUESTION.ABILITY_QUESTION);
  });

  it('no amount: asks for the amount, not the ability question', async () => {
    const r = await run('Can you send Soham some ETH?', { amount: null });
    expect(r.status).toBe('HALT_CLARIFY');
    expect(r.clarification_question).not.toBe(SHAPE_QUESTION.ABILITY_QUESTION);
  });

  it('after "Initiate payment" the same words resolve', async () => {
    const r = await run('Can you send Soham 0.001 ETH?', { initiated: true });
    expect(r.status).toBe('RESOLVED');
    expect(r.request_shape?.reasons ?? []).not.toContain('ABILITY_QUESTION');
  });
});

describe('ability_ready says whether only the question stops it', () => {
  it('ready / not ready / not asked', async () => {
    expect((await run('Can you send Soham 0.001 ETH?')).request_shape?.ability_ready).toBe(true);
    expect((await run('Can you send Soham 0.001 ETH?', { balanceWei: 10n ** 14n })).request_shape?.ability_ready).toBe(false);
    expect((await run('send Soham 0.001 ETH')).request_shape?.ability_ready).toBeUndefined();
  });
});
