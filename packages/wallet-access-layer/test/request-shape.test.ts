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
    'can you send $amt_1 to $contact_1?',
    'Could you please pay $contact_1 $amt_1?',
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
    ['send $amt_1 to $contact_1?', 'QUESTION'],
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
  ] as const)('not a command: %s', (text, reason) => {
    const shape = requestShape(text, 'TRANSFER_ERC20');
    expect(shape.imperative).toBe(false);
    expect(shape.reasons).toContain(reason);
  });

  it('a date in a permission request is part of the request, not a deferral', () => {
    expect(requestShape('let it pay $amt_1 a week until next month', 'GRANT_PERMISSION').reasons).not.toContain('DEFERRED');
    expect(requestShape('send $amt_1 to $contact_1 next month', 'TRANSFER_NATIVE').reasons).toContain('DEFERRED');
  });
});
