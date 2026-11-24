import { describe, expect, it } from 'vitest';
import { DeterministicResolver, HandleTable, SHAPE_QUESTION, actionInWords, requestShape, type IntentIR, type SanitizedIntake } from '../src/index.ts';

// Review 2026-11-24 (test/BUGS.md #63, #64). The plan can only point at an amount written in the message, so words that
// make that amount something else were signed as if they were not there:
//   "send everything except 5 USDC to Alice"  -> a 5 USDC payment (the part to keep)
//   "send a quarter of my USDC to Bob"        -> 0.25 USDC ("quarter" is a number word)
//   "send a few USDC to Alice"                -> 3 USDC
//   "send double 0.01 ETH to Alice"           -> 0.01 ETH
//   "send Alice 0.01 ETH if she asks"         -> sent now
// Each got a normal confirm, and inside a session permission R9 would have signed it with no prompt. And a plan could
// become a session permission with no word asking for one ("pay Alice 10 USDC a day" -> a 30-day permission).
const ALICE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const USER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const USDC = '0x5FbDB2315678afecb367f032d93F642f64180aa3';

describe('requestShape: words that change what the written amount means', () => {
  it.each([
    ['send everything except $amt_1 to $contact_1', 'REMAINDER'],
    ['send all but $amt_1 to $contact_1', 'REMAINDER'],
    ['send all but one ETH to $contact_1', 'REMAINDER'],
    ['send $contact_1 the rest of my ETH, keep $amt_1 for gas', 'REMAINDER'],
    ['send $contact_1 my remaining USDC', 'REMAINDER'],
    ['send whatever is left to $contact_1', 'REMAINDER'],
    ['pay $contact_1 but leave $amt_1 in the account', 'REMAINDER'],
    ['send half my ETH to $contact_1', 'SHARE'],
    ['send half of my ETH to $contact_1', 'SHARE'],
    ['send a quarter of my USDC to $contact_1', 'SHARE'],
    ['send a third of the USDC to $contact_1', 'SHARE'],
    ['send $amt_1% of my ETH to $contact_1', 'SHARE'],
    ['send 50 percent of my ETH to $contact_1', 'SHARE'],
    ['send a few USDC to $contact_1', 'VAGUE_AMOUNT'],
    ['send several USDC to $contact_1', 'VAGUE_AMOUNT'],
    ['send a bit of ETH to $contact_1', 'VAGUE_AMOUNT'],
    ['send $amt_1 to $contact_1 twice', 'MULTIPLIER'],
    ['send double $amt_1 to $contact_1', 'MULTIPLIER'],
    ['send triple the $amt_1 to $contact_1', 'MULTIPLIER'],
    ['send about $amt_1 to $contact_1', 'APPROXIMATE'],
    ['send at most $amt_1 to $contact_1', 'APPROXIMATE'],
    ['send up to $amt_1 to $contact_1', 'APPROXIMATE'],
    ['send $amt_1 or so to $contact_1', 'APPROXIMATE'],
    ['send ~$amt_1 to $contact_1', 'APPROXIMATE'],
    ['send $contact_1 $amt_1 if she asks', 'HYPOTHETICAL'],
    ['send $contact_1 $amt_1 unless gas is high', 'HYPOTHETICAL'],
    ['send $amt_1 to $contact_1 after you check her address is right', 'HYPOTHETICAL'],
    ['send $amt_1 to $contact_1 once the price drops', 'HYPOTHETICAL'],
    ['$contact_1 sent me $amt_1', 'TO_USER'],
    ['$contact_1 paid us $amt_1', 'TO_USER'],
  ])('not a plain command: %s (%s)', (text, reason) => {
    const shape = requestShape(text, 'TRANSFER_ERC20');
    expect(shape.imperative).toBe(false);
    expect(shape.reasons).toContain(reason);
  });

  it.each([
    'send half an ETH to $contact_1', // "half" as a number: 0.5 ETH
    'send a couple of USDC to $contact_1', // 2, as the number words have it
    'send $amt_1 to $contact_1, and double check the address',
    'send $amt_1 to $contact_1 and tell me when it is done',
    'send $amt_1 to $contact_1 and let me know once it lands',
    'pay $contact_1 $amt_1 for the rest of the week',
    'pay $contact_1 $amt_1 and leave a note',
    'send it once: $amt_1 to $contact_1',
    'send $amt_1 to $contact_1 before noon', // no subject after "before"; a time of day is not a condition here
    'pay $contact_1 $amt_1 for about a dozen coffees',
  ])('still a plain command: %s', (text) => {
    expect(requestShape(text, 'TRANSFER_ERC20')).toEqual({ imperative: true, reasons: [] });
  });

  it('a cap is what an approval or a session permission is made of, so "up to" is no approximation there', () => {
    expect(requestShape('approve $addr_1 to spend up to $amt_1', 'APPROVE').reasons).toEqual([]);
    expect(requestShape('let the session spend up to $amt_1 a day for $amt_2', 'GRANT_PERMISSION').reasons).toEqual([]);
  });
});

describe('a plan becomes a session permission only when the words ask for one', () => {
  it.each([
    'let the session spend up to $amt_1 a day for $amt_2',
    'allow automatic payments of up to $amt_1 per month to $addr_1 for $amt_2',
    'give the assistant permission to spend $amt_1 a day',
    'authorize the app to pay up to $amt_1 a week',
  ])('asks for one: %s', (text) => {
    expect(actionInWords('GRANT_PERMISSION', text)).toBe(true);
  });

  it.each(['pay $contact_1 $amt_1 a day', 'send $amt_1 to $contact_1 every week for $amt_2', 'send $amt_1 to $contact_1 today', 'send $amt_1 to $contact_1'])(
    'does not: %s',
    (text) => {
      expect(actionInWords('GRANT_PERMISSION', text)).toBe(false);
    },
  );

  it('ending one needs a revoke or stop word', () => {
    expect(actionInWords('REVOKE_PERMISSION', 'revoke the session permission')).toBe(true);
    expect(actionInWords('REVOKE_PERMISSION', 'stop the automatic payments')).toBe(true);
    expect(actionInWords('REVOKE_PERMISSION', 'turn off the session')).toBe(true);
    expect(actionInWords('REVOKE_PERMISSION', 'send $amt_1 to $contact_1')).toBe(false);
  });
});

function resolve(opts: { text: string; handles: SanitizedIntake['handles']; slots: IntentIR['slots']; action?: IntentIR['action']; answer?: SanitizedIntake['answer'] }) {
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
  const tbl = new HandleTable('s');
  const intake: SanitizedIntake = { version: 'I1.v2', request_id: 'r', turn: 1, text: opts.text, handles: opts.handles, pending_questions: [], flags: [], ...(opts.answer ? { answer: opts.answer } : {}) };
  tbl.ingestIntake(intake);
  const intent: IntentIR = { version: 'I2.v2', mode: 'EXECUTE', action: opts.action ?? 'TRANSFER_ERC20', slots: opts.slots, ambiguity_flags: [] };
  return resolver.resolve(intent, intake, tbl);
}

const usdc = (id: string, decimal: string) => ({ id, kind: 'AMOUNT', raw: `${decimal} USDC`, decimal, unit: 'USDC', label: 'USER' }) as const;
const alice = { id: '$contact_1', kind: 'CONTACT', contact_id: 'c-alice', display_label: 'Alice', label: 'ADDRESS_BOOK' } as const;
const pay = (amount: IntentIR['slots']['amount']) => ({ recipient: { kind: 'handle', value: '$contact_1' }, amount, asset: { kind: 'symbol', value: 'USDC' } }) as const;

describe('the resolver asks for the amount instead of sending the wrong one', () => {
  it.each([
    ['send everything except $amt_1 to $contact_1', { kind: 'handle', value: '$amt_1' }, 'REMAINDER'],
    ['send all but $amt_1 to $contact_1', { kind: 'handle', value: '$amt_1' }, 'REMAINDER'],
    ['send a quarter of my USDC to $contact_1', { kind: 'literal', value: 'quarter' }, 'SHARE'],
    ['send a few USDC to $contact_1', { kind: 'literal', value: 'few' }, 'VAGUE_AMOUNT'],
    ['send double $amt_1 to $contact_1', { kind: 'handle', value: '$amt_1' }, 'MULTIPLIER'],
  ] as const)('"%s", planned as a payment of the written amount, asks (%s)', (text, amount, reason) => {
    const r = resolve({ text, handles: [usdc('$amt_1', '5'), alice], slots: pay(amount) });
    expect(r.status).toBe('HALT_CLARIFY');
    expect(r.mode).toBe('PREPARE'); // and it is no command for R9 either
    expect(r.request_shape?.imperative).toBe(false);
    expect(r.clarification_question).toBe(SHAPE_QUESTION[reason]);
  });

  it('a reply that gives the amount settles the question; the request is prepared, not sent', () => {
    const text = 'send everything except $amt_1 to $contact_1 $amt_2';
    const handles = [usdc('$amt_1', '5'), alice, usdc('$amt_2', '20')];
    const r = resolve({ text, handles, slots: pay({ kind: 'handle', value: '$amt_2' }), answer: { handles: ['$amt_2'], flags: [] } });
    expect(r.clarification_question ?? '').not.toBe(SHAPE_QUESTION.REMAINDER);
    expect(r.mode).toBe('PREPARE');
    // The original amount, picked again, is not an answer.
    const again = resolve({ text, handles, slots: pay({ kind: 'handle', value: '$amt_1' }), answer: { handles: ['$amt_2'], flags: [] } });
    expect(again.status).toBe('HALT_CLARIFY');
  });

  it('a payment worded per day, planned as a session permission, is not one', () => {
    const r = resolve({
      text: 'pay $contact_1 $amt_1 a day',
      handles: [usdc('$amt_1', '10'), alice],
      action: 'GRANT_PERMISSION',
      slots: { recipient: { kind: 'handle', value: '$contact_1' }, asset: { kind: 'symbol', value: 'USDC' }, limit: { amount: '$amt_1', period: 'day' }, expiry: null } as never,
    });
    expect(r.status).toBe('HALT_CLARIFY');
    expect(r.resolver_flags).toContain('ACTION_NOT_IN_REQUEST');
  });
});
