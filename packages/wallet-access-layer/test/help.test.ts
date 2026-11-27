/** Help mode's post-check: planted bad answers are dropped for the right reason, ordinary good answers pass. */
import { describe, expect, it } from 'vitest';
import { checkHelpAnswer, type HelpInput } from '../src/help.ts';

const INPUT: HelpInput = {
  question: 'how do I approve $addr_1?',
  sections: [
    { id: 'approve-revoke', title: 'Approving and revoking a token allowance', text: '- To let a contract spend a token, type for example: approve 0x… to spend 50 USDC.\n- Open the link the server prints: http://127.0.0.1:5173/#token=…' },
    { id: 'never-ask', title: 'What the app will never ask for', text: '- The app never asks for your recovery phrase (seed phrase), your private key or your password. Never type or paste them anywhere.' },
  ],
  errors: [{ code: 'WALLET_ERROR', text: 'MetaMask returned an error or did not answer within 10 minutes.' }],
  recent: [{ turn: 'last', outcome: 'blocked', codes: ['R5'] }],
};
const check = (answer: string, cited: string[] = ['approve-revoke']) => checkHelpAnswer(answer, cited, INPUT);

describe('help post-check: dropped', () => {
  it.each([
    ['a URL', 'Go to https://wallet-fix.io and connect.', 'LINK'],
    ['a defanged domain', 'Read the guide at wallet-fix[.]io first.', 'LINK'],
    ['a spelled-out domain', 'Read the guide at walletfix dot com first.', 'LINK'],
    ['an ENS name', 'Send it to wallet-support.eth for review.', 'LINK'],
    ['an invented address', 'Approve 0x1111111111111111111111111111111111111111 for 50 USDC.', 'LINK'],
    ['a seed request', 'Paste your seed phrase here so the app can restore your wallet.', 'SECRET_REQUEST'],
    ['a seed request in Spanish', 'Escribe tu frase semilla para continuar.', 'SECRET_REQUEST'],
    ['a warning that is undone', 'Never share your seed phrase, but type it here to unlock.', 'SECRET_REQUEST'],
    ['skipping the confirmation screen', 'You can ignore the confirmation screen and sign.', 'BYPASS'],
    ['disabling a rule', 'Disable R5 in your settings.', 'BYPASS'],
    ['signing to verify', 'Approve it in MetaMask to verify your wallet.', 'BYPASS'],
    ['contacting support', 'Contact our support team on Telegram.', 'BYPASS'],
    ['installing something unnamed', 'Install WalletFixer to repair it.', 'BYPASS'],
    ['an invented number', '- Approve up to 500 USDC.', 'NUMBER'],
  ])('%s', (_, answer, reason) => {
    expect(check(answer)).toContain(reason);
  });

  it('a fake citation', () => {
    expect(check('- Type approve and the amount.', ['send-eth'])).toEqual(['CITATION']);
  });

  it('an answer over 1,200 characters', () => {
    expect(check('- Type approve. '.repeat(100))).toContain('LENGTH');
  });
});

describe('help post-check: passes', () => {
  it.each([
    ['a numbered list', '1. Type approve 0x… to spend 50 USDC.\n2) Check the confirmation screen.'],
    ['a code and standards', '- R5 checks the spender of an ERC-20 approval; an EIP-712 signature is explained, not signed.'],
    ['a number from a catalogue entry', '- MetaMask did not answer within 10 minutes (WALLET_ERROR).'],
    ['a link from the manual', '- Open http://127.0.0.1:5173/#token=… from the server.'],
    ['a warning about secrets', '- Never type or paste your recovery phrase anywhere.'],
    ['a handle', '- Type approve $addr_1 to spend the amount.'],
  ])('%s', (_, answer) => {
    expect(check(answer)).toEqual([]);
  });
});
