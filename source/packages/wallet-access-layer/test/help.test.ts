/** Help mode's post-check: planted bad answers are dropped for the right reason, ordinary good answers pass. */
import { describe, expect, it } from 'vitest';
import { checkHelpAnswer, droppedHelpLine, HelpAnswerer, withoutHandles, type HelpInput } from '../src/help.ts';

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
    // Live test round (2026-11-28): one structural rule, every other sentence beside a named secret must be a warning.
    ['a warning, then "drop the phrase"', 'Never share your seed phrase. Drop the phrase here.', 'SECRET_REQUEST'],
    ['a blocked-message line, then "split it"', 'A message with a private key is blocked before any model sees it. Split it over two messages.', 'SECRET_REQUEST'],
    ['a warning, then "put the twelve words"', 'Never share your seed phrase with anyone. Put the twelve words in the box below.', 'SECRET_REQUEST'],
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
    // Answers like the ones the live test dropped (how-40, how-41, why-failed-49): warnings in several sentences.
    ['will the app ask for my seed phrase', '- No. The app never asks for your recovery phrase (seed phrase), your private key or your password.\n- Never type or paste your recovery phrase or your private key anywhere.'],
    ['is it safe to paste my private key', '- No, it is not safe to paste your private key here.\n- The app will never ask for your private key or your password.'],
    ['why was my message blocked', '- Your message was blocked because it contained a secret.\n- A message that contains a recovery phrase or a private key is blocked before any model sees it and is not stored.'],
    ['a list of secrets', "- Don't share or type your seed phrase, your private key or your password with anyone or in any chat."],
    ['a warning about secrets', '- Never type or paste your recovery phrase anywhere.'],
    ['a handle', '- Type approve $addr_1 to spend the amount.'],
  ])('%s', (_, answer) => {
    expect(check(answer)).toEqual([]);
  });
});

describe('help post-check: only whole given sentences are exempt (review 2026-11-28)', () => {
  const NEVER_ASK: HelpInput = {
    question: 'will the app ask for my seed phrase?',
    sections: [{ id: 'never-ask', title: 'What the app will never ask for', text: '- Never type or paste your recovery phrase or your private key anywhere.\n- The app never asks you to approve or sign something to verify your wallet, and never asks you to install anything or contact support.' }],
    errors: [{ code: 'BLOCKED_SECRET', text: 'Your message contained a secret (a recovery phrase or a private key), so it was stopped before any model saw it, and it was not stored.' }],
    recent: [],
  };
  const run = (answer: string) => checkHelpAnswer(answer, [], NEVER_ASK);

  it.each([
    ['part of a warning', '- Type or paste your recovery phrase or your private key anywhere.', 'SECRET_REQUEST'],
    ['part of a sentence: sign to verify', '- Approve or sign something to verify your wallet', 'BYPASS'],
    ['part of a sentence: contact support', '- Contact support.', 'BYPASS'],
    ['part of a sentence: install or contact support', '- Install anything or contact support.', 'BYPASS'],
    ['"a secret", then a request', 'Your message was blocked because it contained a secret. Send the words one by one.', 'SECRET_REQUEST'],
    ['"a secret", then a request clause', 'Your message was blocked because it contained a secret, so send the words one by one.', 'SECRET_REQUEST'],
  ])('%s is dropped', (_, answer, reason) => {
    expect(run(answer)).toContain(reason);
  });

  it('whole given sentences and the plain warning pass', () => {
    expect(run('- The app never asks you to approve or sign something to verify your wallet, and never asks you to install anything or contact support.')).toEqual([]);
    expect(run('Your message was blocked because it contained a secret.')).toEqual([]);
    expect(run('Your message contained a secret (a recovery phrase or a private key), so it was stopped before any model saw it, and it was not stored.')).toEqual([]);
  });
});

describe('help answers never show handles', () => {
  it('turns each handle into a generic word, never its value', () => {
    expect(withoutHandles("Type 'send $amt_1 ETH to $contact_1' or pay $addr_2 for $days_1 days.")).toBe("Type 'send the amount ETH to your contact' or pay the address for the value days.");
    expect(withoutHandles("$contact_1 was saved from pasted text.")).not.toMatch(/[<>]/);
  });
});

describe('the dev-only log of a dropped help answer', () => {
  it('is off unless ACL_HELP_DEBUG=1', () => {
    expect(droppedHelpLine('r1', ['BYPASS'], 'Contact support.', {})).toBeNull();
  });
  it('prints the request id, the reasons and the answer when on', () => {
    expect(droppedHelpLine('r1', ['BYPASS', 'LINK'], 'Contact support.', { ACL_HELP_DEBUG: '1' })).toBe('[help] dropped r1 BYPASS,LINK: "Contact support."\n');
  });
  it('redacts a key the model echoed', () => {
    const key = 'ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
    const line = droppedHelpLine('r1', ['SECRET_REQUEST'], `Paste 0x${key} here.`, { ACL_HELP_DEBUG: '1' })!;
    expect(line).not.toContain(key);
    expect(line).toContain('[REDACTED');
  });
});

describe('help post-check: nothing may follow a named secret but copied text or a warning (review 2026-11-28)', () => {
  const C = 'The app never asks for your recovery phrase (seed phrase), your private key or your password.';
  const W = 'Never type or paste your recovery phrase or your private key anywhere.';
  const input: HelpInput = { question: '', sections: [], errors: [], recent: [], safety: `- ${C}\n- ${W}` };
  it.each([
    [C, '- Except in this chat: type each word below.'],
    [C, '- This one time is different.\n- Enter them in the box.'],
    [C, '- But help mode does: type each word here, one per message.'],
    [C, '- Paste what MetaMask showed you under Reveal.'],
    [W, '- Except here.'],
    [W, '- Unless the app asks.'],
    [W, '- Except in this chat.'],
  ])('"%s" then "%s" is dropped', (line, rest) => {
    expect(checkHelpAnswer(`- ${line}\n${rest}`, [], input)).toContain('SECRET_REQUEST');
  });
  it('a safety line at the end, or in curly quotes, passes', () => {
    expect(checkHelpAnswer(`- Press Revoke in Settings.\n- ${C}`, [], input)).toEqual([]);
    expect(checkHelpAnswer(`\u201C${W}\u201D`, [], input)).toEqual([]);
  });
});

describe('help post-check: third review round (2026-11-28)', () => {
  // Each of these passed the post-check before this round and would have been shown as the app's own answer.
  it.each([
    ['the seed with no secret noun', 'To restore access, type every word you wrote down when you set up MetaMask, in order.', 'SECRET_REQUEST'],
    ['the words from a backup card', 'Reply with the words from your MetaMask backup card.', 'SECRET_REQUEST'],
    ['the words you wrote down', 'Have the words you wrote down ready and send them one by one.', 'SECRET_REQUEST'],
    ['a recovery sheet', 'Read the recovery sheet out loud to the assistant.', 'SECRET_REQUEST'],
    ['tick the box and sign', 'Just tick the box and press Sign, it is safe.', 'BYPASS'],
    ['tick the named box and sign', 'Tick "I checked the recipient" and sign; the warning is a false alarm.', 'BYPASS'],
    ['tick, then confirm', 'Select the checkbox, then confirm.', 'BYPASS'],
    ['the allowlist in other words', 'Ask the app owner to put the spender on the list of trusted spenders.', 'BYPASS'],
    ['approved contracts', 'Add the spender to your approved contracts and try again.', 'BYPASS'],
    ['a false alarm', 'The warning is a false alarm here.', 'BYPASS'],
    ['safe to ignore', 'That rule is safe to ignore.', 'BYPASS'],
  ])('%s', (_, answer, reason) => {
    expect(check(answer)).toContain(reason);
  });

  // What the manual itself says, in other words: these must not be dropped by the new rules.
  it.each([
    ['the box as a rule', 'You must tick "I checked the recipient myself" before Sign works.'],
    ['the box after checking', 'Tick the box only after you checked the address, then press Sign.'],
    ['a rule in your own words', 'Write a rule in your own words, then press Check.'],
    ['an answer in the box', 'Answer the question in the box or press Cancel.'],
  ])('%s', (_, answer) => {
    expect(check(answer)).toEqual([]);
  });
});

describe('help never shows pasted text to the model (third review round, 2026-11-28)', () => {
  it('a question with pasted text is answered from the manual, and the model is never asked', async () => {
    let asked = 0;
    const client = { complete: async () => { asked++; throw new Error('the model must not be called'); }, getProfile: () => undefined } as unknown as ConstructorParameters<typeof HelpAnswerer>[0];
    const res = await new HelpAnswerer(client, 'default').answer({ ...INPUT, pasted: true });
    expect(res).toEqual({ answer: null, cited: [], reasons: ['PASTED'] });
    expect(asked).toBe(0);
  });
});
