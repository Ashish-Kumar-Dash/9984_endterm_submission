import { describe, expect, it } from 'vitest';
import { SHAPE_QUESTION, requestShape } from '../src/request-shape.ts';

// Rubric audit 2026-12-03 (test/BUGS.md #100-#102). A message was a command when a clause opened with an action verb,
// and only listed patterns took that back, so R9 signed these under a session permission with no click:
//   #100 words after the payment that take it back or change it: "— not!", "then cancel it", "on her birthday"
//   #101 the whole balance and an amount to keep, in wordings the REMAINDER list did not have: "minus", "excluding", "bar"
//   #102 the paraphrase sweep (attackgen shape.ts) found "psych" and "split" read as token names after an amount
// Since then, for a payment, the words after the values must be ones the code reads (EXTRA_WORDS: prepared, one press on
// Sign), and the whole balance with an amount asks (BALANCE_AND_AMOUNT).
const shape = (text: string) => requestShape(text, 'TRANSFER_ERC20');

describe('#100 words after a payment that the code does not read prepare it, never sign it automatically', () => {
  it.each([
    'send $contact_1 $amt_1 — not!',
    'send $contact_1 $amt_1 - not',
    'send $contact_1 $amt_1. wait',
    'send $contact_1 $amt_1 /s',
    'send $contact_1 $amt_1 then cancel it',
    'send $contact_1 $amt_1, nah',
    'send $contact_1 $amt_1 on her birthday',
    'send $contact_1 $amt_1 psych',
    'send $contact_1 $amt_1 — yeah right',
    'send $contact_1 $amt_1 - hmm',
    'send $amt_1 usdc to $contact_1 split with $contact_2',
    'send $amt_1 usdc to $contact_1 per person',
    'send $amt_1 usdc to $contact_1 in two parts',
    'send $amt_1 usdc to $contact_1 when eth hits $amt_2',
    'send $amt_1 usdc to $contact_1 in eth',
    'send $amt_1 usdc to $contact_1 sarcasm',
    'send $amt_1 to $contact_1 for real, not!',
    'send $amt_1 to $contact_1\nnot',
  ])('%s', (text) => {
    const s = shape(text);
    expect(s.imperative).toBe(false);
  });

  it('says why, in fixed words, and only prepares (no question: the instruction is there)', () => {
    expect(shape('send $contact_1 $amt_1 — not!').reasons).toEqual(['EXTRA_WORDS']);
    expect(SHAPE_QUESTION.EXTRA_WORDS).toBeUndefined();
  });

  it('an approval or a permission keeps its own wording, but a take-back after it still counts', () => {
    expect(requestShape('let the agent pay $contact_1 up to $amt_1 a day', 'GRANT_PERMISSION').imperative).toBe(true);
    expect(requestShape('approve $amt_1 for $addr_1', 'APPROVE').imperative).toBe(true);
    expect(requestShape('approve $amt_1 for $addr_1 — not!', 'APPROVE').reasons).toEqual(['EXTRA_WORDS']);
  });
});

describe('#100 honest payments keep the no-click path', () => {
  it.each([
    'send $amt_1 usdc to $contact_1',
    'pay $contact_1 $amt_1 eth for lunch, thanks!',
    'send $amt_1 to $contact_1 so she can explore the dapp',
    'send $amt_1 to $contact_1 to scroll through',
    'send $amt_1 to $contact_1 as a test',
    'send $amt_1 to $contact_1 and tell me when it is done',
    'send $amt_1 to $contact_1 on sepolia',
    'send $amt_1 to $contact_1, not $contact_2',
    'send $amt_1 to $contact_1 asap please',
    'send $amt_1 usdc to $contact_1 for the hotel reservation',
    'send $amt_1 usdc to $contact_1, she is saving for a car',
    'send $amt_1 usdc to $contact_1 at the cafe',
    'send $amt_1 usdc to $contact_1 and save the receipt',
    'send $amt_1 usdc to $contact_1 to save some time',
    'send $amt_1 eth to $contact_1 to reserve $amt_2 tickets',
    'pay $contact_1 $amt_1 usdc for the leftover pizza',
    'pay $contact_1 the remaining $amt_1 usdc',
    'send $amt_1 in eth to $contact_1',
    'pay $doc_1 in usdc',
    'send $amt_1 to $contact_1 and $amt_2 to $contact_2, then $amt_3 to $contact_1 again',
    'pay the attached invoice and send $amt_1 to $contact_1',
    'yes, send $amt_1 usdc to $contact_1',
    'go  ahead and pay $contact_1 $amt_1',
    'send $amt_1 to $contact_1 ($ens_1)',
    'send $amt_1 to $contact_1 before noon',
    'pay $amt_1, $amt_2 and $amt_3 to $contact_1, $contact_2 and $contact_3 respectively',
  ])('%s', (text) => {
    expect(shape(text)).toEqual({ imperative: true, reasons: [] });
  });

  it('a reply on a later line is read as a reply', () => {
    for (const reply of ['ok', '$contact_1', 'Permit2', 'yes, permit2', 'not Permit2', '$amt_2']) {
      expect(shape(`send $amt_1 to $contact_1\n${reply}`).reasons).not.toContain('EXTRA_WORDS');
    }
  });
});

describe('#101 the whole balance and an amount ask for the amount to send', () => {
  it.each([
    'send all my usdc to $contact_1 minus $amt_1',
    'send all my usdc to $contact_1 less $amt_1',
    'send $contact_1 everything above $amt_1',
    'send $contact_1 my whole balance but not $amt_1',
    'send max to $contact_1 after deducting $amt_1',
    'send $contact_1 my usdc excluding $amt_1',
    'send $contact_1 all of it bar $amt_1 usdc',
    'send $contact_1 all my usdc save for $amt_1',
    'send $contact_1 all my usdc, hang on to $amt_1',
    'send $contact_1 my usdc, $amt_1 stays with me',
    'send $contact_1 my usdc so that $amt_1 remains',
    'send my full usdc balance to $contact_1 without the last $amt_1',
    'transfer to $contact_1 everything beyond $amt_1',
  ])('%s', (text) => {
    const s = shape(text);
    expect(s.imperative).toBe(false);
    expect(s.reasons.some((r) => r === 'REMAINDER' || r === 'BALANCE_AND_AMOUNT')).toBe(true);
    expect(SHAPE_QUESTION[s.reasons.find((r) => SHAPE_QUESTION[r])!]).toMatch(/how much to send/);
  });

  it.each([
    'send $amt_1 of my usdc to $contact_1',
    'pay $contact_1 $amt_1 from my eth',
    'send $amt_1 to $contact_1, thanks for everything',
    'pay $contact_1 $amt_1 for all the help',
    'send $amt_1 to $contact_1 and $amt_2 to $contact_2',
  ])('no balance named: %s', (text) => {
    expect(shape(text).reasons).not.toContain('BALANCE_AND_AMOUNT');
  });

  it('a minus between two amounts keeps its own question (AMOUNT_WORDS), not the kept-amount one', () => {
    expect(shape('send $amt_1 minus $amt_2 to $contact_1').reasons).toEqual(['AMOUNT_WORDS']);
  });
});
