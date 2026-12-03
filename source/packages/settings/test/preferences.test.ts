import { describe, expect, it } from 'vitest';
import { ADDR } from '@acl/interfaces';
import {
  compileGrammar, compileMessages, compileOptions, draftFrom, extractValues, namesContact, plainWords, toEnforced,
  type ModelAnswer, type PreferenceContact, type PreferenceToken, type StoredPreference,
} from '../src/index.ts';

const MORGAN = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';
const CONTACTS: PreferenceContact[] = [
  { contact_id: 'alice', label: 'Alice', address: ADDR.alice },
  { contact_id: 'morgan-2', label: 'Morgan 2', address: MORGAN },
  { contact_id: 'morgan-22', label: 'Morgan 22', address: ADDR.vendor },
];
const TOKENS: PreferenceToken[] = [
  { token: 'ETH', symbol: 'ETH', decimals: 18 },
  { token: ADDR.usdc, symbol: 'USDC', decimals: 6 },
];

/** Runs steps 1-3 with a scripted model answer, as the server does with the real one. */
function compile(sentence: string, answer: (o: ReturnType<typeof compileOptions>) => ModelAnswer) {
  const ex = extractValues(sentence, CONTACTS);
  const o = compileOptions(ex, CONTACTS, TOKENS);
  const parsed = compileGrammar(o).parse(answer(o));
  return draftFrom(sentence, parsed, o, ex, CONTACTS, TOKENS);
}

describe('extractValues: code finds the values, never the model', () => {
  it('does not read the 2 in "Morgan 2" as an amount', () => {
    expect(extractValues('never pay morgan 2 any eth', CONTACTS).amounts).toEqual([]);
    expect(extractValues('never pay Morgan 2 more than 0.5 ETH', CONTACTS).amounts).toEqual(['0.5']);
  });
  it('reads _ in a name as a space, as the sanitiser does: "Morgan 2" names Morgan_2', () => {
    const contacts = [{ ...CONTACTS[1]!, label: 'Morgan_2' }];
    expect(extractValues('never pay morgan 2 any eth', contacts).amounts).toEqual([]);
    expect(extractValues('never pay Morgan_2 more than 0.5 ETH', contacts).amounts).toEqual(['0.5']);
    expect(namesContact('smith, bob', 'Bob_Smith')).toBe(true);
  });
  it('removes the longer name first, so "Morgan 22" leaves no 2 behind', () => {
    expect(extractValues('block morgan 22', CONTACTS).amounts).toEqual([]);
  });
  it('finds addresses (checksummed) and keeps their digits out of the amounts', () => {
    const ex = extractValues(`never send anything to ${MORGAN.toLowerCase()} above 3 usdc`, CONTACTS);
    expect(ex.addresses).toEqual([MORGAN]);
    expect(ex.amounts).toEqual(['3']);
  });
  it('reads "0.5eth" and "1.25 ETH" but not a digit glued to a name', () => {
    expect(extractValues('over 0.5eth or 1.25 ETH, not morgan2', CONTACTS).amounts).toEqual(['0.5', '1.25']);
  });
});

describe('the output grammar only offers what code built', () => {
  it('rejects a counterparty, token or amount that is not an option', () => {
    const o = compileOptions(extractValues('never pay alice', CONTACTS), CONTACTS, TOKENS);
    const g = compileGrammar(o);
    expect(() => g.parse({ rules: [{ effect: 'BLOCK', counterparty: ADDR.attacker, asset: 'ETH', above: 'NONE' }] })).toThrow();
    expect(() => g.parse({ rules: [{ effect: 'BLOCK', counterparty: 'contact_1', asset: 'WBTC', above: 'NONE' }] })).toThrow();
    expect(() => g.parse({ rules: [{ effect: 'BLOCK', counterparty: 'contact_1', asset: 'ETH', above: '1000' }] })).toThrow();
    expect(() => g.parse({ rules: [{ effect: 'ALLOW', counterparty: 'contact_1', asset: 'ETH', above: 'NONE' }] })).toThrow();
  });
  it('gives the model names and option ids, never a contact address', () => {
    const ex = extractValues('never pay alice', CONTACTS);
    const msgs = compileMessages('never pay alice', compileOptions(ex, CONTACTS, TOKENS), ex, CONTACTS);
    const all = msgs.map((m) => m.content).join('\n');
    expect(all).toContain('contact_1: contact named "Alice"');
    expect(all).not.toContain(ADDR.alice);
  });
});

describe('twists of words become the same structured rule', () => {
  // What a model reading each sentence is expected to pick; the deterministic part then must agree on the rule.
  const neverMorganEth = (o: ReturnType<typeof compileOptions>): ModelAnswer => {
    expect(o.counterparty).toContain('contact_2');
    return { rules: [{ effect: 'BLOCK', counterparty: 'contact_2', asset: 'ETH', above: 'NONE' }] };
  };
  for (const sentence of ['never pay morgan 2 any eth', "don't let Morgan2 have any ether", 'morgan 2 gets no ETH, ever', 'Block all ethereum payments to MORGAN 2']) {
    it(sentence, () => {
      const d = compile(sentence, neverMorganEth);
      expect(d.problems).toEqual([]);
      expect(d.rules).toHaveLength(1);
      expect(d.rules[0]!.rule).toEqual({ effect: 'BLOCK', counterparty: { kind: 'CONTACT', contact_id: 'morgan-2', label: 'Morgan 2', address: MORGAN }, asset: 'ETH', above: null });
      expect(d.rules[0]!.warnings).toEqual([]);
      expect(d.rules[0]!.plain).toBe('Never send any ETH to Morgan 2 (0x90F7…b906).');
    });
  }

  it('"never pay alice or bob": one rule per person', () => {
    const contacts = [...CONTACTS, { contact_id: 'bob', label: 'Bob', address: ADDR.vendor }];
    const ex = extractValues('never pay alice or bob any eth', contacts);
    const o = compileOptions(ex, contacts, TOKENS);
    const d = draftFrom('never pay alice or bob any eth', { rules: [{ effect: 'BLOCK', counterparty: 'contact_1', asset: 'ETH', above: 'NONE' }, { effect: 'BLOCK', counterparty: 'contact_4', asset: 'ETH', above: 'NONE' }] }, o, ex, contacts, TOKENS);
    expect(d.rules.map((r) => r.rule.counterparty.kind === 'CONTACT' && r.rule.counterparty.label)).toEqual(['Alice', 'Bob']);
  });

  it('"ask me twice for anything over 0.5 eth" is a confirm-twice threshold for anyone', () => {
    const d = compile('ask me twice for anything over 0.5 eth', () => ({ rules: [{ effect: 'CONFIRM_TWICE', counterparty: 'ANYONE', asset: 'ETH', above: 'amount_1' }] }));
    expect(d.rules[0]!.rule).toEqual({ effect: 'CONFIRM_TWICE', counterparty: { kind: 'ANYONE' }, asset: 'ETH', above: '0.5' });
    expect(d.rules[0]!.plain).toBe('Ask twice before sending more than 0.5 ETH in one payment to anyone.');
  });
});

describe('code checks the model\'s picks against the sentence', () => {
  it('warns when the model picks a contact the sentence does not name', () => {
    const d = compile('never pay morgan 2 any eth', () => ({ rules: [{ effect: 'BLOCK', counterparty: 'contact_1', asset: 'ETH', above: 'NONE' }] }));
    expect(d.rules[0]!.warnings.join(' ')).toContain('does not name Alice');
    expect(d.problems.join(' ')).toContain('names Morgan 2, but no rule');
  });
  it('warns when the token is not in the sentence', () => {
    const d = compile('never pay alice', () => ({ rules: [{ effect: 'BLOCK', counterparty: 'contact_1', asset: 'USDC', above: 'NONE' }] }));
    expect(d.rules[0]!.warnings.join(' ')).toContain('does not name USDC');
  });
  it('drops an amount with no token instead of guessing one', () => {
    const d = compile('never send more than 100 to alice', () => ({ rules: [{ effect: 'BLOCK', counterparty: 'contact_1', asset: 'ANY', above: 'amount_1' }] }));
    expect(d.rules).toEqual([]);
    expect(d.problems.join(' ')).toContain('has no token');
  });
  it('drops an amount with more decimals than the token has', () => {
    const d = compile('never send more than 0.0000001 usdc to alice', () => ({ rules: [{ effect: 'BLOCK', counterparty: 'contact_1', asset: 'USDC', above: 'amount_1' }] }));
    expect(d.rules).toEqual([]);
  });
  it('says so when nothing could be understood', () => {
    expect(compile('what a nice day', () => ({ rules: [] })).problems).toHaveLength(1);
  });
  it('flags a rule that blocks every payment', () => {
    expect(compile('never pay anyone', () => ({ rules: [{ effect: 'BLOCK', counterparty: 'ANYONE', asset: 'ANY', above: 'NONE' }] })).rules[0]!.warnings).toContain('This blocks every payment and approval.');
  });
  it('matches contacts loosely but not by accident', () => {
    expect(namesContact("Alice's rent", 'Alice')).toBe(true);
    expect(namesContact('smith, bob', 'Bob Smith')).toBe(true);
    expect(namesContact('never pay bob', 'Alice')).toBe(false);
  });
});

describe('toEnforced: what R18 reads', () => {
  const stored = (rule: StoredPreference['rule']): StoredPreference => ({ id: 'p1', text: 'x', rule, added_at: '2026-11-17T00:00:00Z' });
  it('converts the threshold to base units of the token', () => {
    expect(toEnforced(stored({ effect: 'BLOCK', counterparty: { kind: 'ANYONE' }, asset: 'USDC', above: '2.5' }), TOKENS, CONTACTS)).toEqual({ id: 'p1', effect: 'BLOCK', counterparties: null, token: ADDR.usdc, above: '2500000' });
  });
  it('covers the accepted address and the contact\'s current one', () => {
    const moved = [{ ...CONTACTS[0]!, address: ADDR.vendor }];
    const e = toEnforced(stored({ effect: 'BLOCK', counterparty: { kind: 'CONTACT', contact_id: 'alice', label: 'Alice', address: ADDR.alice }, asset: 'ETH', above: null }), TOKENS, moved);
    expect(e?.counterparties).toEqual([ADDR.alice, ADDR.vendor]);
    expect(e?.token).toBe('ETH');
  });
  it('keeps blocking a contact that was deleted', () => {
    const e = toEnforced(stored({ effect: 'BLOCK', counterparty: { kind: 'CONTACT', contact_id: 'gone', label: 'Gone', address: ADDR.alice }, asset: 'ANY', above: null }), TOKENS, []);
    expect(e?.counterparties).toEqual([ADDR.alice]);
  });
  it('is inactive for a token this network does not have', () => {
    expect(toEnforced(stored({ effect: 'BLOCK', counterparty: { kind: 'ANYONE' }, asset: 'DAI', above: null }), TOKENS, CONTACTS)).toBeNull();
  });
  it('plain words never come from the model', () => {
    expect(plainWords({ effect: 'BLOCK', counterparty: { kind: 'ADDRESS', address: MORGAN }, asset: 'USDC', above: null })).toBe(`Never send any USDC to ${MORGAN}. Token approvals count as payments.`);
  });
});
