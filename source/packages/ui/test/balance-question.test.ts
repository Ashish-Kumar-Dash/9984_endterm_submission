import { describe, expect, it } from 'vitest';
import { balanceQuestion } from '../src/balance-question.ts';
import { balanceReply } from '../app/balance-answer.ts';

const SYMBOLS = ['USDC', 'WETH'];

describe('balanceQuestion (to-do 5)', () => {
  it.each([
    ['what is my USDC balance?', ['USDC']],
    ["what's my usdc balance", ['USDC']],
    ['What’s my ETH balance?', ['ETH']],
    ['show me my WETH balance', ['WETH']],
    ['what is my balance in USDC?', ['USDC']],
    ['USDC balance?', ['USDC']],
    ['how much USDC do I have?', ['USDC']],
    ['how much ether do I have left', ['ETH']],
    ['how much ETH is in my wallet?', ['ETH']],
  ])('reads %j as a question about %j', (text, assets) => {
    expect(balanceQuestion(text, SYMBOLS)).toEqual({ assets });
  });

  it.each(['what is my balance?', 'my balance', 'balance?', 'check my wallet balance', 'show my balances', 'how much do I have?', 'please show my token balances', 'what are my balances right now?'])(
    'reads %j as a question about every asset',
    (text) => {
      expect(balanceQuestion(text, SYMBOLS)).toEqual({ assets: null });
    },
  );

  it.each([
    // How-to questions stay with help.
    'how do I check my balance?',
    'how can I see my USDC balance?',
    'where is my balance shown?',
    'why is my balance low?',
    'what does balance mean?',
    // Anything with a number, an address or a command is not a balance question.
    'send 5 USDC to Bob',
    'what is my balance after sending 5 USDC?',
    'what is my balance at 0x1234567890abcdef1234567890abcdef12345678?',
    'show my balance to bob',
    // A word that is not a token the app reads.
    'what is my bank balance?',
    'what is my DAI balance?',
    'what is my USDC WETH balance?',
    '',
  ])('leaves %j to the pipeline', (text) => {
    expect(balanceQuestion(text, SYMBOLS)).toBeNull();
  });
});

describe('balanceReply', () => {
  const base = { account: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8', failed: false, network: 'Foundry Anvil Local' };

  it('shows each amount exactly, never rounded', () => {
    const r = balanceReply({ ...base, rows: [{ symbol: 'ETH', decimals: 18, amount: '1234567890123456789' }, { symbol: 'USDC', decimals: 6, amount: '12500000' }] });
    expect(r.lines).toEqual(['1.234567890123456789 ETH', '12.5 USDC']);
    expect(r.note).toContain('0x7099…79C8');
    expect(r.note).toContain('No model saw this question');
  });

  it('says when a token could not be read', () => {
    expect(balanceReply({ ...base, rows: [{ symbol: 'WETH', decimals: 18, amount: null }] }).lines).toEqual(['WETH could not be read']);
  });

  it('asks for a wallet when none is connected, and says when the node did not answer', () => {
    expect(balanceReply({ ...base, account: null, rows: null }).note).toMatch(/Connect a wallet/);
    expect(balanceReply({ ...base, rows: null, failed: true }).note).toMatch(/could not be read/);
  });
});
