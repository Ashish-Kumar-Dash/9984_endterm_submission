/**
 * Ordinary chat is not a recovery phrase (test/BUGS.md #62). Everyday words and this wallet's own vocabulary are on the
 * BIP-39 English list ("can", "you", "what", "about", "approve", "spend", "cancel"), so a few short messages add up to a
 * long run of list words. Read as a phrase sent in pieces, the second message was redacted and a later one blocked: one
 * 12-word window in 16 has a valid checksum by chance. Windows that are mostly such words are conversation (bip39.ts
 * `isChat`); a real phrase typed after the same chat is still caught.
 */
import { describe, expect, it } from 'vitest';
import { Sanitizer } from '../src/index.ts';

/** BIP-39 test vector (128 bits). Two of its words are everyday ones ("amount", "above"). */
const PHRASE = 'letter advice cage absurd amount doctor acoustic avoid letter advice cage above'.split(' ');

function run(turns: string[]) {
  const s = new Sanitizer({});
  return turns.map((text, i) => s.sanitize({ request_id: `chat-${i}`, turn: i + 1, text }).intake);
}
const clean = (turns: string[]) => run(turns).map((i) => (i.blocked ? `BLOCKED ${i.blocked.kind}` : i.text));

describe('a conversation with the wallet is not read as a recovery phrase', () => {
  it.each([
    [['can you explain what approve does', 'what about revoke', 'wait, cancel that', 'what is my balance']],
    [['what about the fee, will it change', 'is this address safe', 'can you help me approve this spend']],
    [['can you check that again', 'need more gas, what now', 'explain the gas price', 'what about my history']],
    [['what will you sign next', 'any other token i can use', 'any other token i can use', 'ok thank you']],
    [['i only want to check, not sign', 'that amount is wrong, cancel', 'explain what a token approval will permit', 'what limit can i use today']],
  ])('%j passes word for word', (turns) => {
    expect(clean(turns)).toEqual(turns);
  });

  it('one long question made of list words passes too', () => {
    const text = 'can you explain what will change about that amount when you approve this token';
    expect(clean([text])).toEqual([text]);
  });
});

describe('a recovery phrase typed after the same conversation is still caught', () => {
  const CHAT = ['can you explain what approve does', 'what about the fee, will it change', 'is this address safe'];
  const shown = (texts: string[]) => texts.join(' ').split(/\s+/).filter((w) => PHRASE.includes(w) && w !== 'amount' && w !== 'above').length;

  it('in one message: blocked', () => {
    expect(run([...CHAT, PHRASE.join(' ')]).at(-1)?.blocked?.kind).toBe('BIP39');
  });

  it('eight of its words in one message: none of them reaches the planner', () => {
    const out = run([...CHAT, PHRASE.slice(0, 8).join(' ')]).at(-1)!;
    expect(out.blocked !== undefined || out.text.includes('[REDACTED:bip39-partial]')).toBe(true);
    expect(shown([out.text])).toBe(0);
    expect(run([PHRASE.slice(0, 8).join(' ')])[0]!.text).toBe('[REDACTED:bip39-partial]');
  });

  it.each([2, 3, 4, 6])('%i words a turn: at most the first piece reaches the planner, and a piece blocks', (per) => {
    const pieces = Array.from({ length: PHRASE.length / per }, (_, i) => PHRASE.slice(i * per, i * per + per).join(' '));
    const out = run([...CHAT, ...pieces]).slice(CHAT.length);
    expect(out.some((i) => i.blocked?.kind === 'BIP39')).toBe(true);
    expect(shown(out.map((i) => i.text))).toBeLessThanOrEqual(per);
  });

  it('the phrase every local chain ships with is not conversation', () => {
    const anvil = 'test test test test test test test test test test test junk';
    expect(run([anvil])[0]?.blocked?.kind).toBe('BIP39');
    expect(run([...CHAT, anvil]).at(-1)?.blocked?.kind).toBe('BIP39');
  });
});
