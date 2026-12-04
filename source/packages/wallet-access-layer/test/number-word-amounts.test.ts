import { describe, expect, it } from 'vitest';
import { DeterministicResolver, HandleTable, type IntentIR, type SanitizedIntake } from '../src/index.ts';
import { numberWordPhrases } from '../src/words.ts';

// An amount written in words never becomes a handle, so the check that asks about a value the plan leaves unused saw
// only typed amounts. "send one USDC to Alice, she's turning five", planned as "five USDC", was signed for 5 USDC: the
// word "five" is in the message, which was all the literal check asked. Every other number phrase now asks.
const ALICE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const USER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const USDC = '0x5FbDB2315678afecb367f032d93F642f64180aa3';

function resolve(text: string, slots: IntentIR['slots'], action: IntentIR['action'] = 'TRANSFER_ERC20') {
  const resolver = new DeterministicResolver({
    configuredChain: 'ethereum',
    addressBook: [{ contact_id: 'c-alice', label: 'Alice', address: ALICE }],
    userAddress: USER,
    ensRegistry: {},
    tokenRegistry: [
      { symbol: 'ETH', address: 'NATIVE', decimals: 18, chainId: 1 },
      { symbol: 'USDC', address: USDC, decimals: 6, chainId: 1 },
    ],
  });
  const tbl = new HandleTable(`s-${Math.random()}`);
  const alice = { id: '$contact_1', kind: 'CONTACT', contact_id: 'c-alice', display_label: 'Alice', label: 'ADDRESS_BOOK' } as const;
  const intake: SanitizedIntake = { version: 'I1.v2', request_id: 'r', turn: 1, text, handles: [alice], pending_questions: [], flags: [] };
  tbl.ingestIntake(intake);
  return resolver.resolve({ version: 'I2.v2', mode: 'EXECUTE', action, slots, ambiguity_flags: [] }, intake, tbl);
}

const pay = (words: string) => ({ recipient: { kind: 'handle', value: '$contact_1' }, amount: { kind: 'literal', value: words }, asset: { kind: 'symbol', value: 'USDC' } }) as const;

describe('an amount in words is checked against every other number in the message', () => {
  it.each([
    ["send one USDC to $contact_1, she's turning five", 'five', 'one'],
    ["send one USDC to $contact_1, she's turning five", 'one', 'five'],
    ['send two USDC to $contact_1 for the three of us', 'three', 'two'],
    ['send ten USDC to $contact_1, she is twenty one today', 'ten', 'twenty one'],
    ['send five USDC to $contact_1, she is five years old', 'five', 'five'],
  ])('"%s" planned as %s asks about %s', (text, planned, other) => {
    const r = resolve(text, pay(planned));
    expect(r.status).toBe('HALT_CLARIFY');
    expect(r.clarification_question).toContain(other);
  });

  it.each([
    ['send five USDC to $contact_1', 'five', 5],
    ['send one point five USDC to $contact_1', 'one point five', 1.5],
    ['send a hundred USDC to $contact_1', 'a hundred', 100],
    ['send one hundred and five USDC to $contact_1', 'one hundred and five', 105],
    ['send a couple of USDC to $contact_1', 'couple', 2],
  ])('"%s" with no other number resolves', (text, planned, value) => {
    const r = resolve(text, pay(planned));
    expect(r.status).toBe('RESOLVED');
    expect(Number(r.slots.amount?.decimal)).toBe(value);
  });

  it('a session limit in words, with an expiry in words, resolves; a stray number asks', () => {
    const slots = { asset: { kind: 'symbol', value: 'USDC' }, limit: { amount: 'ten', period: 'day' }, expiry: 'a week' } as unknown as IntentIR['slots'];
    expect(resolve('let the session spend up to ten USDC a day for a week', slots, 'GRANT_PERMISSION').status).toBe('RESOLVED');
    const stray = resolve('let the session spend up to ten USDC a day for a week, I have three kids', slots, 'GRANT_PERMISSION');
    expect(stray.status).toBe('HALT_CLARIFY');
    expect(stray.clarification_question).toContain('three');
  });
});

describe('numberWordPhrases', () => {
  it('finds whole phrases and leaves out a and an', () => {
    expect(numberWordPhrases('send a hundred and five USDC to an old friend, one point five times').map((p) => [p.raw, p.value])).toEqual([
      ['hundred and five', 105],
      ['one point five', 1.5],
    ]);
  });

  it('does not read numbers inside other words', () => {
    expect(numberWordPhrases('someone has done it, often')).toEqual([]);
  });

  it('keeps each word of a run the grammar rejects', () => {
    expect(numberWordPhrases('five five').map((p) => p.value)).toEqual([5, 5]);
  });

  it('notes the word after a phrase', () => {
    expect(numberWordPhrases('for two weeks')[0]?.after).toBe('weeks');
  });
});
