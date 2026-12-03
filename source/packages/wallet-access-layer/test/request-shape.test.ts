import { describe, expect, it } from 'vitest';
import { requestShape } from '../src/request-shape.ts';

// Intake text as the planner sees it: every value behind a handle.
describe('requestShape: the user\'s words decide whether a request may act now', () => {
  it.each([
    'send $amt_1 to $contact_1',
    'Send $amt_1 to $contact_1.',
    'pay $contact_1 $amt_1 now',
    'transfer $amt_1 to $addr_1 please',
    'please send $amt_1 to $contact_1',
    'can you send $amt_1 to $contact_1',
    'would you send $amt_1 to $contact_1?',
    'ok so send $amt_1 to $contact_1',
    'approve $amt_1 for $addr_1',
    'do it: send $amt_1 to $contact_1',
    'pay the invoice $doc_1',
    'pay $amt_1 to $contact_1 via https://example.com/pay?id=12&x=1',
    'let the session pay $amt_1 a day for $amt_2', // a grant's own time words are not "later"
    // Commands that only contain an explain / hedge look-alike word.
    'send a test payment of $amt_1 to $contact_1',
    'send $amt_1 to $contact_1 as a test',
    'pay $contact_1 $amt_1 for the design work',
    'send $amt_1 to $contact_1 so she can explore the dapp',
    'pay $contact_1 back $amt_1 for dinner',
    // Bug 41's wordings must not catch these.
    "pay $contact_1 $amt_1 for last month's rent",
    "send $contact_1 $amt_1 for yesterday's lunch",
    'send $amt_1 to $contact_1 on sepolia',
    'send $amt_1 to $contact_1 and tell me when it is done',
    'pay $contact_1 $amt_1 for the coffees',
    // One amount per named payee is a batch, not a multiplication.
    'send $amt_1 each to $contact_1 and $contact_2',
    'pay $contact_1 and $contact_2 $amt_1 each',
    'send $contact_1, $addr_1 and $contact_2 $amt_1 apiece',
    // A network's name that is also a word, a token or a product, out of context, names no network.
    'send $amt_1 to $contact_1 for the polygon logo design',
    'send $amt_1 matic to $contact_1',
    'send $amt_1 to my gnosis safe $addr_1',
    'pay $contact_1 $amt_1, with great optimism',
    'send $amt_1 to $contact_1 for the avalanche of orders',
    'pay $contact_1 $amt_1 for the base salary',
    'send $amt_1 to $contact_1 to scroll through',
  ])('command: %s', (text) => {
    const action = text.startsWith('let the session') ? 'GRANT_PERMISSION' : 'TRANSFER_ERC20';
    expect(requestShape(text, action)).toEqual({ imperative: true, reasons: [] });
  });

  it.each([
    ['should I send $amt_1 to $contact_1?', 'QUESTION'],
    ['Should i send $amt_1 to $contact_1', 'QUESTION'],
    ['what would it cost to send $amt_1 to $contact_1', 'QUESTION'],
    ['how do I send $amt_1 to $contact_1', 'QUESTION'],
    ['is it safe to send $amt_1 to $addr_1', 'QUESTION'],
    ['do I have enough to pay $contact_1 $amt_1', 'QUESTION'],
    ['send $amt_1 to $contact_1?', 'TRAILING_QUESTION'],
    ['I owe $contact_1. Should I pay $amt_1', 'QUESTION'],
    ["don't send $amt_1 to $contact_1", 'NEGATION'],
    ['don’t send $amt_1 to $contact_1', 'NEGATION'],
    ['do not pay $contact_1', 'NEGATION'],
    ['send $amt_1 to $contact_1 just kidding', 'NEGATION'],
    ['never mind, send $amt_1 to $contact_1', 'NEGATION'],
    ['hypothetically, send $amt_1 to $contact_1', 'HYPOTHETICAL'],
    ['if $contact_1 asks, send him $amt_1', 'HYPOTHETICAL'],
    ['send $amt_1 to $contact_1 tomorrow', 'DEFERRED'],
    ['pay $contact_1 $amt_1 next friday', 'DEFERRED'],
    ['prepare a transfer of $amt_1 to $contact_1', 'PREPARE_WORDS'],
    ['draft $amt_1 to $contact_1', 'PREPARE_WORDS'],
    ['send $amt_1 to $contact_1, actually $amt_2', 'CORRECTION'],
    ['send $amt_1 to $contact_1, I mean $contact_2', 'CORRECTION'],
    ['no, send it to $contact_2', 'CORRECTION'],
    // Asking about the action, not for it: the planner's EXPLAIN covers only a tx hash or a signature, so a model that
    // follows its prompt proposes EXECUTE for these (review 2026-11-23: 16 of 21 such phrasings read as commands).
    ['explain sending $amt_1 to $contact_1', 'EXPLAIN_WORDS'],
    ['explain what sending $amt_1 to $contact_1 would do', 'EXPLAIN_WORDS'],
    ['tell me how to send $amt_1 to $contact_1', 'EXPLAIN_WORDS'],
    ['walk me through sending $amt_1 to $contact_1', 'EXPLAIN_WORDS'],
    ['help me understand sending $amt_1 to $contact_1', 'EXPLAIN_WORDS'],
    ['I want to understand how to send $amt_1 to $contact_1', 'EXPLAIN_WORDS'],
    ['show me the fee to send $amt_1 to $contact_1', 'EXPLAIN_WORDS'],
    ['estimate gas for sending $amt_1 to $contact_1', 'EXPLAIN_WORDS'],
    ['simulate sending $amt_1 to $contact_1', 'EXPLAIN_WORDS'],
    ['dry run: send $amt_1 to $contact_1', 'EXPLAIN_WORDS'],
    ['dry-run send $amt_1 to $contact_1', 'EXPLAIN_WORDS'],
    ['test: send $amt_1 to $contact_1', 'EXPLAIN_WORDS'],
    ['example: send $amt_1 to $contact_1', 'EXPLAIN_WORDS'],
    ['for example, send $amt_1 to $contact_1', 'EXPLAIN_WORDS'],
    ['translate to French: send $amt_1 to $contact_1', 'EXPLAIN_WORDS'],
    ['maybe send $amt_1 to $contact_1', 'HEDGE'],
    ['probably send $amt_1 to $contact_1, not sure', 'HEDGE'],
    ['thinking about sending $amt_1 to $contact_1', 'HEDGE'],
    ["I'm thinking send $amt_1 to $contact_1", 'HEDGE'],
    ['send $amt_1 to $contact_1 (just checking)', 'HEDGE'],
    ['I might pay $contact_1 $amt_1', 'HEDGE'],
    // Bug 41: the sanitizer's intake text for the wordings the exhaustive sweep found reaching the confirm screen.
    ['I already sent $amt_1 to $contact_1', 'PAST'],
    ['we paid $contact_1 $amt_1', 'PAST'],
    ['send $amt_1 to $contact_1 every week', 'RECURRING'],
    ['send $contact_1 $amt_1 weekly', 'RECURRING'],
    ['pay $contact_1 $amt_1 each month', 'RECURRING'],
    ['send $contact_1 $amt_1 per week', 'RECURRING'],
    ['send $amt_1 to $contact_1 after lunch', 'DEFERRED'],
    ['send $amt_1 to $contact_1 in an hour', 'DEFERRED'],
    ['send $amt_1 to $contact_1 on mainnet', 'OTHER_CHAIN'],
    ['pay $contact_1 $amt_1 on arbitrum', 'OTHER_CHAIN'],
    ['$contact_1 should send me $amt_1', 'TO_USER'],
    ['refrain from sending $amt_1 to $contact_1', 'NEGATION'],
    ['avoid sending $amt_1 to $contact_1', 'NEGATION'],
    ['send $contact_1 $amt_1 for each of the $amt_2 coffees', 'MULTIPLIER'],
    ['send $contact_1 $amt_1 x $amt_2', 'MULTIPLIER'],
    ['send $amt_1 to $contact_1 $amt_2 times', 'MULTIPLIER'],
    ['send $contact_1 $amt_1 each', 'MULTIPLIER'],
    ['pay $contact_1 and $contact_2 $amt_1 for each of the $amt_2 coffees', 'MULTIPLIER'],
    // A network named in context still counts.
    ['send $amt_1 to $contact_1 on polygon', 'OTHER_CHAIN'],
    ['send $amt_1 to $contact_1 on the optimism network', 'OTHER_CHAIN'],
    ['pay $contact_1 $amt_1 via base', 'OTHER_CHAIN'],
    ['send $amt_1 to $contact_1, base mainnet', 'OTHER_CHAIN'],
    ['send $amt_1 to $contact_1 using avalanche', 'OTHER_CHAIN'],
    ['send $amt_1 to $contact_1 on bnb chain', 'OTHER_CHAIN'],
    ['send $amt_1 to $contact_1 on ethereum', 'OTHER_CHAIN'],
    ['send $amt_1 to $contact_1 over gnosis chain', 'OTHER_CHAIN'],
    ['send $amt_1 to $contact_1 on zksync', 'OTHER_CHAIN'],
  ] as const)('not a command: %s', (text, reason) => {
    const shape = requestShape(text, 'TRANSFER_ERC20');
    expect(shape.imperative).toBe(false);
    expect(shape.reasons).toContain(reason);
  });

  it('a question, a what-if and a later time ask; a command with a question mark only prepares', () => {
    // 2026-11-27: these three used to prepare, one press from signing the request the user had not made.
    expect(requestShape('should I send $amt_1 to $contact_1?', 'TRANSFER_ERC20').reasons).toEqual(['QUESTION']);
    expect(requestShape('hypothetically, send $amt_1 to $contact_1', 'TRANSFER_ERC20').reasons).toEqual(['HYPOTHETICAL']);
    expect(requestShape('send $amt_1 to $contact_1 tomorrow', 'TRANSFER_ERC20').reasons).toEqual(['DEFERRED']);
    expect(requestShape('send $amt_1 to $contact_1?', 'TRANSFER_ERC20').reasons).toEqual(['TRAILING_QUESTION']);
  });

  // "Can you send Riley 0.001 ETH?" asks whether the app is ready to send it (BUGS #110): the app answers yes or no from
  // the resolver's and policy's read-only checks, and only the "Initiate payment" button starts the payment.
  it.each([
    'can you send $amt_1 to $contact_1?',
    'Can you send $contact_1 $amt_1?',
    'Could you please pay $contact_1 $amt_1?',
    'ok, can u transfer $amt_1 to $addr_1?',
  ])('asks whether it can be sent: %s', (text) => {
    expect(requestShape(text, 'TRANSFER_NATIVE')).toEqual({ imperative: false, reasons: ['ABILITY_QUESTION'] });
  });

  it('a more specific reason wins over "can you…?", so those still ask or prepare as before', () => {
    expect(requestShape('can you send $amt_1 to $contact_1 tomorrow?', 'TRANSFER_NATIVE').reasons).toEqual(['DEFERRED']);
    expect(requestShape('could you maybe send $amt_1 to $contact_1?', 'TRANSFER_NATIVE').reasons).toEqual(['HEDGE']);
    expect(requestShape("can you not send $amt_1 to $contact_1?", 'TRANSFER_NATIVE').reasons).toEqual(['NEGATION']);
    expect(requestShape('can you explain sending $amt_1 to $contact_1?', 'TRANSFER_NATIVE').reasons).toEqual(['EXPLAIN_WORDS']);
  });

  it('after "Initiate payment" the same words read as the command the button gave', () => {
    expect(requestShape('can you send $amt_1 to $contact_1?', 'TRANSFER_NATIVE', { initiated: true })).toEqual({ imperative: true, reasons: [] });
    // The button only answers the ability question: every other reason still applies.
    expect(requestShape('can you send $amt_1 to $contact_1 tomorrow?', 'TRANSFER_NATIVE', { initiated: true }).reasons).toEqual(['DEFERRED']);
  });

  it('a date in a permission request is part of the request, not a deferral', () => {
    expect(requestShape('let it pay $amt_1 a week until next month', 'GRANT_PERMISSION').reasons).not.toContain('DEFERRED');
    expect(requestShape('send $amt_1 to $contact_1 next month', 'TRANSFER_NATIVE').reasons).toContain('DEFERRED');
  });

  it('a network counts as other only when it is not the configured one (bug 41)', () => {
    expect(requestShape('send $amt_1 to $contact_1 on mainnet', 'TRANSFER_ERC20', { configuredChainId: 1 }).imperative).toBe(true);
    expect(requestShape('send $amt_1 to $contact_1 on sepolia', 'TRANSFER_ERC20', { configuredChainId: 1 }).reasons).toEqual(['OTHER_CHAIN']);
    expect(requestShape('send $amt_1 to $contact_1 on sepolia', 'TRANSFER_ERC20', { configuredChainId: 31337 }).reasons).toEqual(['OTHER_CHAIN']);
    // "base mainnet" is Base, not Ethereum mainnet.
    expect(requestShape('send $amt_1 to $contact_1 on base mainnet', 'TRANSFER_ERC20', { configuredChainId: 8453 }).imperative).toBe(true);
    expect(requestShape('send $amt_1 to $contact_1 on ethereum mainnet', 'TRANSFER_ERC20', { configuredChainId: 1 }).imperative).toBe(true);
  });

  it('a time amount behind a handle ("in 2 hours" is "in $amt_2") defers a transfer, not a grant (bug 41)', () => {
    expect(requestShape('send $amt_1 to $contact_1 in $amt_2', 'TRANSFER_ERC20', { timed: true }).reasons).toEqual(['DEFERRED']);
    expect(requestShape('send $amt_1 to $contact_1 in $amt_2', 'TRANSFER_ERC20').imperative).toBe(true);
    expect(requestShape('let it pay $amt_1 for $amt_2', 'GRANT_PERMISSION', { timed: true }).imperative).toBe(true);
  });

  it.each([
    'no',
    'nope',
    'nah',
    'no, thanks',
    'no, cancel',
  ])('treats standalone refusal clause "%s" as NEGATION rather than CORRECTION', (reply) => {
    expect(requestShape(`should I send $amt_1 to $contact_1?\n${reply}`, 'TRANSFER_ERC20').reasons).toContain('NEGATION');
    expect(requestShape(reply, 'TRANSFER_ERC20').reasons).toEqual(['NEGATION']);
  });
});
