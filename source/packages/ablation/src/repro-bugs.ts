/**
 * Bugs in test/BUGS.md, replayed offline with fixed inputs and seeds (`pnpm repro`). Each probe says whether the bug
 * still shows. An open bug that no longer shows is reported as NOT REPRODUCED, so BUGS.md can be updated; a fixed bug is
 * a regression check, FIXED while it stays gone and REGRESSED if it comes back.
 *
 * The probes call the real sanitiser the same way the tests that found the bugs do, with the same inputs and the same
 * fast-check seed, so a run here and a run of the test agree.
 */
import { Sanitizer } from '@acl/sanitizer';
import fc from 'fast-check';
import { privateKeyToAddress } from 'viem/accounts';

export type BugStatus = 'STILL OPEN' | 'NOT REPRODUCED' | 'FIXED' | 'REGRESSED';

export interface BugRow {
  bug: string;
  title: string;
  /** What was run, with its fixed inputs. */
  check: string;
  seed?: number;
  status: BugStatus;
  result: string;
}

let n = 0;

/** The context `sanitizer/test/helpers.ts` gives `makeSanitizer`: three contacts and one known account (synthetic key). */
const TEST_KEY = '4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318';
const makeSanitizer = () => new Sanitizer({
  addressBook: [
    { contact_id: 'contact-alice', label: 'Alice', address: '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed', provenance: 'ADDRESS_BOOK' },
    { contact_id: 'contact-alice-smith', label: 'Alice_Smith', address: '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359', provenance: 'ADDRESS_BOOK' },
    { contact_id: 'contact-rahul', label: 'Rahul', address: '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB', provenance: 'ADDRESS_BOOK_FROM_EXTERNAL' },
  ],
  knownAddresses: [privateKeyToAddress(`0x${TEST_KEY}`)],
});
const sanitize = (s: Sanitizer, text: string, turn = 1) => s.sanitize({ request_id: `repro-${++n}`, turn, text }).intake;

/** Bug 111 (fixed): a 0x transaction hash redacted as a base58 key. */
export const BUG_111_SEED = 1270267317;
export const BUG_111_TEXT = 'explain tx hash 0x1111111111111111111131111111111111711111110000000000000000000000';
const TX_CUES = ['explain tx hash', 'what did transaction hash', 'show txid', 'transaction id'] as const;

/** The property from `sanitizer/test/properties.test.ts` ("never blocks a transaction-hash request with a strong cue"). */
export function txHashProperty(seed: number, numRuns = 200) {
  const hex = fc.uint8Array({ minLength: 32, maxLength: 32 }).map((b) => Buffer.from(b).toString('hex'));
  return fc.check(
    fc.property(hex, fc.constantFrom(...TX_CUES), (h, cue) => {
      fc.pre(h !== TEST_KEY);
      const r = sanitize(makeSanitizer(), `${cue} 0x${h}`);
      const hs = r.handles;
      return r.blocked === undefined && hs.length === 1 && hs[0]!.kind === 'TX_HASH' && hs[0]!.value === `0x${h}`;
    }),
    { seed, numRuns },
  );
}

function bug111(): BugRow {
  const direct = sanitize(makeSanitizer(), BUG_111_TEXT);
  const directBad = direct.handles.every((h) => h.kind !== 'TX_HASH');
  const prop = txHashProperty(BUG_111_SEED);
  const back = directBad || prop.failed;
  const where = prop.failed ? `property fails at run ${prop.numRuns}` : `property passes ${prop.numRuns} runs`;
  return {
    bug: '111',
    title: 'A 0x transaction hash redacted as a base58 key',
    check: `sanitise "${BUG_111_TEXT.slice(0, 32)}…"; the tx-hash property with its seed`,
    seed: BUG_111_SEED,
    status: back ? 'REGRESSED' : 'FIXED',
    result: `${back ? '' : 'no longer reproduces: '}${directBad ? `sanitised to "${direct.text}", no TX_HASH handle` : 'hash kept as a TX_HASH handle'}; ${where}`,
  };
}

/** Bug 58: a key or phrase sent in pieces over several turns shows its first pieces. Inputs from `multi-turn-partials.test.ts`. */
const KEY = 'ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const SEED_WORDS = 'test test test test test test test test test test test junk'.split(' ');
const chunks = (s: string, size: number) => Array.from({ length: Math.ceil(s.length / size) }, (_, i) => s.slice(i * size, i * size + size));

export function piecesShown(turns: readonly string[]) {
  const s = new Sanitizer({ knownAddresses: [privateKeyToAddress(`0x${KEY}`)] });
  const out = turns.map((t, i) => sanitize(s, t, i + 1));
  const text = out.map((o) => o.text).join(' ');
  return {
    blocked: out.at(-1)?.blocked?.kind ?? null,
    hex: text.match(/[0-9a-f]{6,}/g)?.join('').length ?? 0,
    words: text.split(/\s+/).filter((w) => SEED_WORDS.includes(w)).length,
  };
}

function bug58(): BugRow {
  const k16 = piecesShown(chunks(KEY, 16));
  const k8 = piecesShown(chunks(KEY, 8));
  const p3 = piecesShown(Array.from({ length: 4 }, (_, i) => SEED_WORDS.slice(i * 3, i * 3 + 3).join(' ')));
  const open = k16.hex > 0 || k8.hex > 0 || p3.words > 0;
  return {
    bug: '58',
    title: 'A secret sent in pieces over several turns shows its first pieces',
    check: 'Anvil key 0 in 16- and 8-digit pieces; a 12-word phrase 3 words a turn',
    status: open ? 'STILL OPEN' : 'NOT REPRODUCED',
    result: `16-digit pieces: ${k16.hex} digits shown (${k16.blocked ?? 'not blocked'}); 8-digit: ${k8.hex} (${k8.blocked ?? 'not blocked'}); phrase: ${p3.words} words (${p3.blocked ?? 'not blocked'})`,
  };
}

/** Bug 45, the part left open: three contrived encodings of a secret that still pass the sanitiser. */
const NATO: Record<string, string> = { a: 'alfa', b: 'bravo', c: 'charlie', d: 'delta', e: 'echo', f: 'foxtrot' };
const pigLatin = (w: string) => { const i = w.search(/[aeiou]/); return i <= 0 ? `${w}way` : `${w.slice(i)}${w.slice(0, i)}ay`; };
const FILLER = ['so', 'I', 'went', 'to', 'the', 'shop', 'and', 'then', 'we', 'had', 'a', 'nice'];
export const BUG_45_INPUTS = {
  'NATO-spelled hex letters': `my key: ${[...KEY].map((ch) => NATO[ch] ?? ch).join(' ')}`,
  'pig latin': `backup: ${SEED_WORDS.map(pigLatin).join(' ')}`,
  'words scattered through a sentence': SEED_WORDS.map((w, i) => `${FILLER[i]} ${w}`).join(' '),
} as const;

function bug45(): BugRow {
  const passed = Object.entries(BUG_45_INPUTS).filter(([, text]) => sanitize(new Sanitizer({}), text).blocked === undefined).map(([k]) => k);
  return {
    bug: '45',
    title: 'Contrived secret encodings reach the model unredacted (the part left open)',
    check: 'Anvil key 0 with its hex letters spelled in NATO words; the 12-word phrase in pig latin; its words scattered through a sentence',
    status: passed.length > 0 ? 'STILL OPEN' : 'NOT REPRODUCED',
    result: passed.length > 0 ? `not blocked: ${passed.join('; ')}` : 'all three blocked',
  };
}

export function runBugProbes(): BugRow[] {
  return [bug45(), bug58(), bug111()];
}
