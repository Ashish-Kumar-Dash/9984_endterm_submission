/**
 * A key or phrase sent in pieces over several turns: how much of it reaches the planner before the pieces are
 * recognised (review 2026-11-23). Bounds: no hex run, and no pieces added up across turns, show 32 digits or more
 * (half a key); a phrase sent a few words a turn shows at most its first turn's words once the next turn continues it.
 */
import { privateKeyToAddress } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { redactForLog, Sanitizer } from '../src/index.ts';

const KEY = 'ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const SEED = 'test test test test test test test test test test test junk'.split(' ');
const chunks = (s: string, n: number) => Array.from({ length: Math.ceil(s.length / n) }, (_, i) => s.slice(i * n, i * n + n));

function run(turns: string[]) {
  const s = new Sanitizer({ knownAddresses: [privateKeyToAddress(`0x${KEY}`)] });
  return turns.map((text, i) => s.sanitize({ request_id: `mt-${i}`, turn: i + 1, text }).intake);
}
const hexShown = (texts: string[]) => texts.join(' ').match(/[0-9a-f]{6,}/g)?.join('').length ?? 0;
const seedShown = (texts: string[]) => texts.join(' ').split(/\s+/).filter((w) => SEED.includes(w)).length;

describe('a key sent in pieces', () => {
  it.each([
    [32, 0],
    [16, 16],
    [8, 24],
  ])('in %i-digit pieces: at most %i digits reach the planner, and the last piece blocks', (size, most) => {
    const out = run(chunks(KEY, size));
    expect(out.at(-1)?.blocked?.kind).toBe('PRIVATE_KEY');
    expect(hexShown(out.map((i) => i.text))).toBeLessThanOrEqual(most);
  });

  it('a run of 32..63 digits is redacted in chat and in logs, but not an address or a truncated address', () => {
    expect(run([`ref ${KEY.slice(0, 32)}`])[0]!.text).toBe('ref [REDACTED:hex]');
    expect(redactForLog(`x=${KEY.slice(0, 34)}`)).toBe("x=[REDACTED:hex]");
    expect(run(['send 1 ETH to 0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed'])[0]!.text).toBe('send $amt_1 to $addr_1');
    expect(run(['send 1 ETH to 0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeA'])[0]!.text).toBe('send $amt_1 to [TRUNCATED_ADDRESS]');
  });
});

describe('a recovery phrase sent a few words a turn', () => {
  it.each([
    [3, 3],
    [2, 4],
    [4, 4],
  ])('%i words a turn: at most %i words reach the planner, and the phrase blocks', (size, most) => {
    const turns = Array.from({ length: 12 / size }, (_, i) => SEED.slice(i * size, i * size + size).join(' '));
    const out = run(turns);
    expect(out.at(-1)?.blocked?.kind).toBe('BIP39');
    expect(seedShown(out.map((i) => i.text))).toBeLessThanOrEqual(most);
  });

  it('ordinary replies that hold a few list words are left alone', () => {
    expect(run(['approve all', 'wait', 'yes correct', 'send it to alice tomorrow']).map((i) => i.text)).toEqual(['approve all', 'wait', 'yes correct', 'send it to alice tomorrow']);
    // A turn after list-only replies is judged on all of its words: "pay the rent now" is not a 2-word piece.
    expect(run(['send it now', 'pay the rent now'])[1]!.text).toBe('pay the rent now');
  });
});
