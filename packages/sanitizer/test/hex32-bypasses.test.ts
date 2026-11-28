// Regression: private-key leak bypasses in the 32-byte hex classifier (hex32.ts).
import { describe, expect, it, vi } from 'vitest';
import { hex32Ref } from '../src/index.ts';
import { ALICE, makeSanitizer, run, TEST_KEY as K, TX_HASH as H } from './helpers.ts';

const derivations = vi.hoisted(() => ({ n: 0 }));
vi.mock('viem/accounts', async (importOriginal) => {
  const m = await importOriginal<typeof import('viem/accounts')>();
  return { ...m, privateKeyToAddress: (k: `0x${string}`) => (derivations.n++, m.privateKeyToAddress(k)) };
});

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

it.each([
  ['4-digit groups', 'abcd '.repeat(10000)],
  ['runs of 33 2-digit groups', Array.from({ length: 600 }, (_, k) => `${Array.from({ length: 33 }, (_, i) => ((k * 33 + i) * 37 % 256).toString(16).padStart(2, 'a')).join(' ')} zz`).join('')],
])('a long run of %s costs a bounded number of key derivations', (_n, text) => {
  const s = makeSanitizer();
  derivations.n = 0;
  run(s, text);
  expect(derivations.n).toBeGreaterThan(0);
  expect(derivations.n).toBeLessThan(1000);
});

describe('a word or number inside a key written in groups', () => {
  const half = (key: string, mid: string) => `${g(key.slice(0, 32), 4)} ${mid} ${g(key.slice(32), 4)}`;
  it.each(['add', '12', '2024'])('"%s" in the middle: the known account key is blocked', (mid) => {
    expect(run(makeSanitizer(), half(K, mid)).intake.blocked?.kind).toBe('PRIVATE_KEY');
  });
  it('three odd-length words inside: the known account key is blocked', () => {
    const text = '4c08 83a6 9102 add 937d 6231 471b 5dbb bad 6204 fe51 2961 fed 7082 792a e468 d01a 3f36 2318';
    expect(run(makeSanitizer(), text).intake.blocked?.kind).toBe('PRIVATE_KEY');
  });
  it('an unknown key with a word in the middle is redacted', () => {
    expect(hexOf(run(makeSanitizer(), half(U, 'add')).intake.text)).not.toContain(U.slice(0, 8));
  });
  it('a list of amounts with a number in the middle is not redacted', () => {
    const text = `${'1000 '.repeat(8)}12 ${'2000 '.repeat(8)}`.trim();
    expect(run(makeSanitizer(), text).intake.text).not.toContain('REDACTED');
  });
});

describe('a grouped possible key is never kept as a hash', () => {
  it('tx hash <unknown key in 4-digit groups>: redacted and asked about', () => {
    const { intake } = run(makeSanitizer(), `tx hash ${g(U, 4)}`);
    expect(intake.pending_questions).toHaveLength(1);
    expect(hexOf(intake.text)).not.toContain(U.slice(0, 8));
  });
  it('confirmed as a hash: still redacted', () => {
    const { intake } = run(makeSanitizer(), `tx hash ${g(U, 4)}`, 1, new Set([hex32Ref(U)]));
    expect(hexOf(intake.text)).not.toContain(U.slice(0, 8));
  });
});

it('a known address followed by a 24-digit ref keeps its handle', () => {
  const { intake } = run(makeSanitizer(), `send 1 eth to ${ALICE.address} ref abcdef123456789012345678`);
  expect(intake.handles).toContainEqual(expect.objectContaining({ kind: 'ADDRESS', value: ALICE.address }));
});

it('an unknown key completed in a later turn is flagged CROSS_TURN_SECRET', () => {
  const s = makeSanitizer();
  run(s, `first ${U.slice(0, 40)}`, 1);
  const { intake } = run(s, U.slice(40), 2);
  expect(intake.pending_questions).toHaveLength(1);
  expect(intake.flags).toContain('CROSS_TURN_SECRET');
});

it('an unknown key split 40 + 24 in one message leaves no address handle', () => {
  const { intake } = run(makeSanitizer(), `first ${U.slice(0, 40)} and then ${U.slice(40)}`);
  expect(intake.handles.filter((h) => h.kind === 'ADDRESS')).toEqual([]);
  expect(hexOf(intake.text)).not.toContain(U.slice(0, 8));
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
