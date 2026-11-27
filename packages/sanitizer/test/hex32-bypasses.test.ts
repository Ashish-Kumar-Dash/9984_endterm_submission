// Regression: private-key leak bypasses in the 32-byte hex classifier (hex32.ts).
import { describe, expect, it } from 'vitest';
import { makeSanitizer, run, TEST_KEY as K, TX_HASH as H } from './helpers.ts';

const U = '59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'; // valid key of an unknown account
const g = (s: string, n: number) => s.match(new RegExp(`.{1,${n}}`, 'g'))!.join(' ');
const hexOf = (t: string) => t.toLowerCase().replace(/[^0-9a-f]/g, '');

describe('a hex-looking word or number next to a grouped key', () => {
  it.each([
    ['"note 12:" before', `note 12: ${g(K, 4)}`],
    ['"add" before', `add ${g(K, 4)}`],
    ['"dead" before', `dead ${g(K, 4)}`],
    ['"add" after', `${g(K, 4)} add`],
    ['"dead" on both sides', `dead ${g(K, 4)} dead`],
    ['"add" before 2-digit groups (33 groups)', `add ${g(K, 2)}`],
  ])('%s: the known account key is blocked', (_n, text) => {
    expect(run(makeSanitizer(), text).intake.blocked?.kind).toBe('PRIVATE_KEY');
  });
  it('an unknown key is redacted and asked about', () => {
    const { intake } = run(makeSanitizer(), `add ${g(U, 4)}`);
    expect(intake.pending_questions).toHaveLength(1);
    expect(hexOf(intake.text)).not.toContain(U.slice(0, 8));
  });
});

it('a long run of 4-digit groups is scanned quickly (each 64-digit window costs a key derivation)', () => {
  const t = performance.now();
  run(makeSanitizer(), 'abcd '.repeat(10000));
  expect(performance.now() - t).toBeLessThan(1500);
});

describe('key cues in identifiers', () => {
  it.each(['privateKey', 'secretKey', 'signing_key', 'wallet_key', 'PrivKey'])('tx hash, then %s = <unknown key>: blocked', (cue) => {
    expect(run(makeSanitizer(), `tx hash 0x${H} and ${cue} = 0x${U}`).intake.blocked?.kind).toBe('PRIVATE_KEY');
  });
  it.each(['keyboard', 'monkey'])('"%s" is not a key cue', (word) => {
    expect(run(makeSanitizer(), `my ${word} 0x${U}`).intake.pending_questions).toHaveLength(1);
  });
});

describe('a hash cue covers only the value it introduces', () => {
  it('tx hash 0x<H> and also 0x<U>: U is asked about, not a $hash', () => {
    const { intake } = run(makeSanitizer(), `tx hash 0x${H} and also 0x${U}`);
    expect(intake.handles.filter((h) => h.kind === 'TX_HASH')).toHaveLength(1);
    expect(intake.pending_questions).toHaveLength(1);
  });
  it('a plain list after the cue stays public', () => {
    const { intake } = run(makeSanitizer(), `tx hashes: 0x${H}, 0x${U}`);
    expect(intake.handles.filter((h) => h.kind === 'TX_HASH')).toHaveLength(2);
    expect(intake.pending_questions).toEqual([]);
  });
});

describe('an explorer /tx/ cue needs a URL', () => {
  it('https://etherscan.io/tx/<U> is a $hash', () => {
    expect(run(makeSanitizer(), `see https://etherscan.io/tx/0x${U}`).intake.pending_questions).toEqual([]);
  });
  it('a bare /tx/<U> is asked about', () => {
    expect(run(makeSanitizer(), `/tx/${U}`).intake.pending_questions).toHaveLength(1);
  });
});
