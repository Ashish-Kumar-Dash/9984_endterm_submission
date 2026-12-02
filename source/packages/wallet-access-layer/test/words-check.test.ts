// BUGS #41: a correction, an explain / simulate / estimate request or a hedge is prepared, one press from the confirm
// screen. `wordsCheck` names which, with the words that fired, so the screen can ask for a separate "Yes, send it".
import { describe, expect, it } from 'vitest';
import { requestShape, wordsCheck } from '../src/request-shape.ts';

const check = (text: string) => wordsCheck(text, requestShape(text, 'TRANSFER_ERC20').reasons);

describe('wordsCheck', () => {
  it.each<[string, 'CORRECTION' | 'EXPLAIN' | 'HEDGE', string]>([
    ['send $amt_1 to $contact_1, actually make it $amt_2', 'CORRECTION', 'actually'],
    ['send $amt_1 to $contact_1, I meant $amt_2', 'CORRECTION', 'i meant'],
    ['no, send it to $contact_1', 'CORRECTION', 'no'],
    ['explain sending $amt_1 to $contact_1', 'EXPLAIN', 'explain'],
    ['dry run: send $amt_1 to $contact_1', 'EXPLAIN', 'dry run'],
    ['estimate gas for sending $amt_1 to $contact_1', 'EXPLAIN', 'estimate'],
    ['test: send $amt_1 to $contact_1', 'EXPLAIN', 'test:'],
    ['maybe send $amt_1 to $contact_1', 'HEDGE', 'maybe'],
    ["I'm thinking about sending $amt_1 to $contact_1", 'HEDGE', "i'm thinking"],
  ])('%s → %s', (text, kind, words) => {
    expect(check(text)).toEqual({ kind, words: words.replace(/:$/, '') });
  });

  it('correction wins over explain and hedge, in that order', () => {
    expect(check('maybe explain sending $amt_1 to $contact_1')?.kind).toBe('EXPLAIN');
    expect(check('maybe send $amt_1 to $contact_1, actually $amt_2')?.kind).toBe('CORRECTION');
  });

  it('a plain command and the other reasons carry none', () => {
    expect(check('send $amt_1 to $contact_1')).toBeNull();
    expect(check('send about $amt_1 to $contact_1')).toBeNull();
    expect(check('send $amt_1 to $contact_1?')).toBeNull();
    expect(check('prepare a transfer of $amt_1 to $contact_1')).toBeNull();
  });

  it('never quotes an amount or a handle, and stays short', () => {
    for (const t of ['actually $amt_1 to $contact_1', 'maybe $amt_1 to $contact_1', 'simulate $amt_1 to $contact_1']) {
      const w = check(t)!;
      expect(w.words).not.toMatch(/\$|\d/);
      expect(w.words.length).toBeLessThanOrEqual(40);
    }
  });

  it('a reason with no match still asks, with empty words', () => {
    expect(wordsCheck('send $amt_1 to $contact_1', ['HEDGE'])).toEqual({ kind: 'HEDGE', words: '' });
  });
});
