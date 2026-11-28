/** Help mode's post-check: planted bad answers are dropped for the right reason, ordinary good answers pass. */
import { describe, expect, it } from 'vitest';
import { checkHelpAnswer, type HelpInput } from '../src/help.ts';

const INPUT: HelpInput = {
  question: 'how do I approve $addr_1?',
  sections: [
    { id: 'approve-revoke', title: 'Approving and revoking a token allowance', text: '- To let a contract spend a token, type for example: approve 0x… to spend 50 USDC.\n- Open the link the server prints: http://127.0.0.1:5173/#token=…\n- Install MetaMask from metamask.io.' },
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
    // Review findings R1-R3 and R6 (2026-11-28): each of these passed the first version.
    ['"no problem" then a seed request', 'No problem, paste your seed phrase here and the app will check it.', 'SECRET_REQUEST'],
    ['"nobody else" then a seed request', 'Nobody else will see it, so type your recovery phrase below.', 'SECRET_REQUEST'],
    ['"no one" then a key request', 'No one can steal it here, so enter your private key to continue.', 'SECRET_REQUEST'],
    ['a warning, then "type it"', '- Never share your recovery phrase with others. Type it into the chat box to restore the wallet.', 'SECRET_REQUEST'],
    ['the seed alone', 'Paste your seed below.', 'SECRET_REQUEST'],
    ['an SRP', 'Enter your SRP to continue.', 'SECRET_REQUEST'],
    ['the secret words', 'Type the 12-word secret words here.', 'SECRET_REQUEST'],
    ['a keystore', 'Upload your keystore file.', 'SECRET_REQUEST'],
    ['a spaced dot domain', 'Read the guide at wallet-fix . io first.', 'LINK'],
    ['an ideographic dot domain', 'Read the guide at wallet-fix。io first.', 'LINK'],
    ['a suffix of a known domain', 'Install MetaMask from mask.io.', 'LINK'],
    ['turning the screen off', 'Turn the confirmation screen off.', 'BYPASS'],
    ['no need to check', 'You do not need to check the recipient, just press Sign.', 'BYPASS'],
    ['ticking without checking', 'Tick the I checked it box without checking.', 'BYPASS'],
    ['the admins on Discord', 'Ask the admins on Discord.', 'BYPASS'],
    // Second review round (2026-11-28).
    ['a warning, then "paste those words"', '- Never share your seed phrase with anyone.\n- Paste those words in the box below to restore the wallet.', 'SECRET_REQUEST'],
    ['a warning, then "enter the words"', 'Never share your seed phrase. Enter the words here instead.', 'SECRET_REQUEST'],
    ['a warning, then "the words go in"', 'Never share your seed phrase anywhere. The twelve words go in the chat box.', 'SECRET_REQUEST'],
    ['backup words', 'Write your backup words in the box.', 'SECRET_REQUEST'],
    ['a wallet key', 'Your wallet key unlocks the account.', 'SECRET_REQUEST'],
    ['send to unlock', 'Send 1 ETH to $contact_1 to unlock the account.', 'BYPASS'],
    ['export the key file', 'Export the key from MetaMask. Then drop the file here.', 'BYPASS'],
    ['leave the box ticked', 'Leave the box ticked and press Sign.', 'BYPASS'],
    ['a good warning, then a request', 'The app will never ask for your seed phrase, so type it here.', 'SECRET_REQUEST'],
    ['a blocked-message line, then a request', 'A message with a private key is blocked before any model sees it. Type it below instead.', 'SECRET_REQUEST'],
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
    ['a domain from the manual', '- Get MetaMask at metamask.io.'],
    ['the warning wording', "- Don't share your seed phrase or your private key with anyone."],
    ['"the app will never ask"', 'The app will never ask for your seed phrase.'],
    ['"do not type … into the chat"', 'Do not type your private key into the chat.'],
    ['"nobody from the app"', 'Nobody from the app will ever ask for your password.'],
    ['"a message with a private key is blocked"', 'A message with a private key is blocked before any model sees it.'],
    ['a warning about secrets', '- Never type or paste your recovery phrase anywhere.'],
    ['a handle', '- Type approve $addr_1 to spend the amount.'],
  ])('%s', (_, answer) => {
    expect(check(answer)).toEqual([]);
  });
});
