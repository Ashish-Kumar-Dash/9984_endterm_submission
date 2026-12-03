import { describe, expect, it } from 'vitest';
import { accountQuestion, balanceQuestion } from '../src/balance-question.ts';
import { balanceReply } from '../app/balance-answer.ts';

describe('accountQuestion: the connected address and other people\'s balances, without the model', () => {
  it.each(['what is my wallet address?', "what's my address", 'show me my address', 'my address', 'What is my account address?'])('"%s" asks for the own address', (q) => {
    expect(accountQuestion(q)).toBe('ADDRESS');
  });
  it.each(["what is bob's balance", "what's alice's usdc balance?", 'how much does bob have', "show me bob's balance"])('"%s" asks for someone else\'s balance', (q) => {
    expect(accountQuestion(q)).toBe('OTHERS_BALANCE');
  });
  it.each([
    'send 0.1 ETH to my address',
    'send to my address',
    'what is the address of 0xabc',
    'how do I change my address?',
    'what is my balance',
    "what is my usdc balance",
    'pay bob',
  ])('"%s" is not an account question', (q) => {
    expect(accountQuestion(q)).toBeNull();
  });
  it('never overlaps the balance question', () => {
    for (const q of ['what is my wallet address?', "what is bob's balance"]) expect(balanceQuestion(q, ['USDC'])).toBeNull();
  });
});

describe('balanceReply for account questions', () => {
  const base = { rows: [], failed: false, network: 'anvil' };
  it('shows the full connected address and says nothing was read or signed', () => {
    const r = balanceReply({ ...base, account: '0x1111111111111111111111111111111111111111', kind: 'ADDRESS' });
    expect(r.lines).toEqual(['0x1111111111111111111111111111111111111111']);
    expect(r.note).toMatch(/No model saw this question, and nothing was signed/);
  });
  it('asks to connect when no account is connected', () => {
    expect(balanceReply({ ...base, account: null, kind: 'ADDRESS' }).note).toMatch(/Connect a wallet first/);
  });
  it("answers another person's balance honestly, with no number", () => {
    const r = balanceReply({ ...base, account: '0x1111111111111111111111111111111111111111', kind: 'OTHERS_BALANCE' });
    expect(r.lines).toEqual([]);
    expect(r.note).toMatch(/reads only your own connected account/);
  });
});
