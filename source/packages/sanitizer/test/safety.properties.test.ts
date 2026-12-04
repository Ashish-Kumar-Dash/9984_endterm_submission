// Property tests for secret-handling checks the Stryker run showed no test depends on (docs/testing.md): removing one
// left every test green. Each property states what the check guarantees, for every generated input.
//   redact.ts  a known key is caught in hex, base64 and calldata words; keystores, registered secrets and XPRVs are
//              always found; holdsKeyMaterial refuses everything containsSecret blocks
//   scrub.ts   no piece of an earlier turn survives a scrub, however the pieces overlap; clear and take forget pieces
//   paste.ts   chat-template tokens and hex blobs are paste signals; a pasted line is the user's own words only when clean
//   unicode.ts the hex view reads look-alike digits as ASCII, keeps every other character, and maps back exactly
//   flags.ts   a mixed-script token is flagged exactly where it can change a value
import fc from 'fast-check';
import { privateKeyToAddress } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { containsSecret, holdsKeyMaterial, redactSecrets, secretKinds } from '../src/redact.ts';
import { CROSS_TURN_REDACTION, CrossTurnPieces, scrubText } from '../src/scrub.ts';
import { PASTE_THRESHOLDS, isCleanSingleLinePaste, pasteSignals } from '../src/paste.ts';
import { SecretRegistry } from '../src/secrets/other.ts';
import { asciiHexView, hexReadingView } from '../src/unicode.ts';
import { valueFlags } from '../src/flags.ts';
import { mnemonic12 } from './helpers.ts';

const RUNS = { numRuns: 40 };
const hexOf = (b: Uint8Array) => Buffer.from(b).toString('hex');
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
/** A valid private key whose hex does not start with 8 zeros (calldata words like that are skipped by design). */
const key = fc.uint8Array({ minLength: 32, maxLength: 32 })
  .filter((b) => { const n = BigInt(`0x${hexOf(b)}`); return n > 0n && n < SECP256K1_N && !hexOf(b).startsWith('00000000'); });
/** Ordinary words around a secret: no hex runs, base58 runs or other secrets of their own. */
const chatter = fc.array(fc.constantFrom('please', 'log', 'this', 'value', 'for', 'me', 'thanks', 'ok', '-', ':', 'calldata', 'sent'), { maxLength: 5 }).map((w) => w.join(' '));

describe('redactSecrets / secretKinds: a known key is caught in every encoding the log path sees', () => {
  type Enc = (k: string) => string;
  const encodings: Record<string, Enc> = {
    'bare hex': (k) => k,
    '0x hex, upper case': (k) => `0x${k.toUpperCase()}`,
    base64: (k) => Buffer.from(k, 'hex').toString('base64'),
    base64url: (k) => Buffer.from(k, 'hex').toString('base64url'),
    'calldata word after a selector': (k) => `0xa9059cbb${'0'.repeat(24)}${'ab'.repeat(20)}${k}`,
    'second ABI word, no selector': (k) => `0x${'0'.repeat(56)}${'12345678'}${k}`,
  };
  const encodingName = fc.constantFrom(...Object.keys(encodings));

  it('reports PRIVATE_KEY and leaves no trace of the key', () => {
    fc.assert(fc.property(key, encodingName, chatter, chatter, (k, name, pre, post) => {
      const kHex = hexOf(k);
      const encoded = encodings[name]!(kHex);
      const text = `${pre} ${encoded} ${post}`;
      const opts = { knownAddresses: [privateKeyToAddress(`0x${kHex}`)] };
      expect(secretKinds(text, opts), name).toContain('PRIVATE_KEY');
      const out = redactSecrets(text, opts);
      expect(out.toLowerCase(), name).not.toContain(kHex);
      expect(out, name).not.toContain(Buffer.from(kHex, 'hex').toString('base64url').slice(0, 40));
    }), { numRuns: 60 });
  });

  it('leaves a 32-byte value alone when it is not the key of a known address (a tx hash stays readable)', () => {
    fc.assert(fc.property(key, key, encodingName, (k, other, name) => {
      fc.pre(hexOf(k) !== hexOf(other));
      const text = `tx ${encodings[name]!(hexOf(k))}`;
      expect(redactSecrets(text, { knownAddresses: [privateKeyToAddress(`0x${hexOf(other)}`)] })).toBe(text);
    }), RUNS);
  });
});

const keystore = fc.record({
  cipher: fc.uint8Array({ minLength: 4, maxLength: 12 }).map(hexOf),
  kdf: fc.constantFrom('scrypt', 'pbkdf2'),
  spaced: fc.boolean(),
}).map(({ cipher, kdf, spaced }) => {
  const s = spaced ? ' ' : '';
  return `{"version":3,"crypto":${s}{"cipher":"aes-128-ctr","ciphertext":${s}"${cipher}","kdf":${s}"${kdf}","kdfparams":{"n":8192}}}`;
});
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const xprv = fc.tuple(fc.constantFrom('xprv', 'tprv', 'yprv', 'zprv'), fc.array(fc.constantFrom(...B58), { minLength: 107, maxLength: 107 }))
  .map(([p, cs]) => p + cs.join(''));
const registered = fc.array(fc.constantFrom(...'abcdefghijkmnpqrstuvwxyz23456789'), { minLength: 10, maxLength: 24 }).map((c) => `canary${c.join('')}`);

describe('secrets that are refused whole', () => {
  it('a keystore anywhere in the text makes the whole log line [REDACTED:secret] and is reported as KEYSTORE', () => {
    fc.assert(fc.property(keystore, chatter, chatter, (ks, pre, post) => {
      const text = `${pre} ${ks} ${post}`;
      expect(redactSecrets(text)).toBe('[REDACTED:secret]');
      expect(secretKinds(text)).toContain('KEYSTORE');
    }), RUNS);
  });

  it('a registered secret, in any case, makes the whole log line [REDACTED:secret]', () => {
    fc.assert(fc.property(registered, fc.boolean(), chatter, (secret, upper, pre) => {
      const registry = new SecretRegistry();
      registry.add(secret);
      expect(redactSecrets(`${pre} ${upper ? secret.toUpperCase() : secret}`, { registry })).toBe('[REDACTED:secret]');
    }), RUNS);
  });

  it('an extended private key is reported as XPRV', () => {
    fc.assert(fc.property(xprv, chatter, (x, pre) => {
      expect(secretKinds(`${pre} ${x}`)).toContain('XPRV');
    }), RUNS);
  });

  it('holdsKeyMaterial refuses everything containsSecret blocks (keystore, registered secret, XPRV, seed phrase)', () => {
    const registry = new SecretRegistry();
    registry.add('canaryq7w8e9r0t1y2');
    const secret = fc.oneof(keystore, xprv, fc.constant('canaryq7w8e9r0t1y2'), fc.integer({ min: 1, max: 200 }).map((n) => mnemonic12(n)));
    fc.assert(fc.property(secret, chatter, (s, pre) => {
      const text = `${pre} ${s}`;
      expect(containsSecret(text, { registry })).toBe(true);
      expect(holdsKeyMaterial(text, { registry })).toBe(true);
    }), RUNS);
  });
});

describe('scrub: no piece of an earlier turn survives', () => {
  const hex = fc.array(fc.constantFrom(...'0123456789abcdef'), { minLength: 12, maxLength: 40 }).map((c) => c.join(''));
  // Pieces are any substrings (length >= 4) of the hex runs, so they overlap, nest and touch in every way.
  const scenario = fc.array(hex, { minLength: 1, maxLength: 3 }).chain((runs) => fc.record({
    runs: fc.constant(runs),
    sep: fc.constantFrom(' ', ', ', ' and ', '\n'),
    pieces: fc.array(fc.tuple(fc.nat({ max: runs.length - 1 }), fc.nat(), fc.integer({ min: 4, max: 40 })), { minLength: 1, maxLength: 5 })
      .map((ps) => ps.map(([r, at, len]) => { const s = runs[r]!; const a = at % (s.length - 3); return s.slice(a, Math.min(s.length, a + len)); })),
  }));

  it('replaces every occurrence of every piece, however the pieces overlap', () => {
    fc.assert(fc.property(scenario, ({ runs, sep, pieces }) => {
      const text = `send ${runs.join(sep)} now`;
      const out = scrubText(text, pieces.map((literal) => ({ turn: 1, kind: 'hex' as const, literal })));
      for (const p of pieces) expect(out).not.toContain(p);
      expect(out).toContain(CROSS_TURN_REDACTION);
    }), { numRuns: 200 });
  });

  it('removes exactly the characters the pieces cover, even when one piece lies inside another', () => {
    // " x " between runs is not a joinable gap, so the expected text is the input minus every covered character.
    fc.assert(fc.property(scenario, ({ runs, pieces }) => {
      const text = `send ${runs.join(' x ')} now`;
      const covered = new Array<boolean>(text.length).fill(false);
      for (const p of pieces) for (let at = text.indexOf(p); at >= 0; at = text.indexOf(p, at + 1)) covered.fill(true, at, at + p.length);
      const out = scrubText(text, pieces.map((literal) => ({ turn: 1, kind: 'hex' as const, literal })));
      expect(out.split(CROSS_TURN_REDACTION).join('')).toBe([...text].filter((_, i) => !covered[i]).join(''));
    }), { numRuns: 200 });
  });

  it('take hands back a scrub only for earlier pieces of the asked kind, and forgets them; clear forgets one kind', () => {
    fc.assert(fc.property(
      fc.array(fc.record({ kind: fc.constantFrom('hex' as const, 'word' as const), turn: fc.integer({ min: 1, max: 6 }), literal: hex }), { maxLength: 6 }),
      fc.constantFrom('hex' as const, 'word' as const), fc.boolean(),
      (adds, kind, clearFirst) => {
        const pieces = new CrossTurnPieces();
        for (const a of adds) pieces.add(a.kind, a.turn, [a.literal]);
        if (clearFirst) pieces.clear(kind);
        const expected = !clearFirst && adds.some((a) => a.kind === kind && a.turn < 7);
        const got = pieces.take(new Set([kind]), 7);
        expect(got !== undefined).toBe(expected);
        expect(pieces.take(new Set([kind]), 7)).toBeUndefined(); // taken or cleared: gone
        const other = kind === 'hex' ? 'word' : 'hex';
        expect(pieces.take(new Set([other]), 7) !== undefined).toBe(adds.some((a) => a.kind === other));
      },
    ), RUNS);
  });
});

describe('paste: what a person never types is never the user\'s own words', () => {
  const TOKENS = ['<|im_start|>', '<|im_end|>', '<|system|>', '<|eot_id|>', '<|start_header_id|>', '<|endoftext|>', '[INST]', '[/INST]', '<<SYS>>', '<start_of_turn>', '<end_of_turn>'];
  const words = fc.array(fc.constantFrom('send', 'five', 'usdc', 'to', 'alice', 'tomorrow', 'please', 'thanks', 'the', 'rent'), { minLength: 1, maxLength: 12 }).map((w) => w.join(' '));

  it('flags a chat-template token anywhere, in any case, as ROLE_MARKER', () => {
    fc.assert(fc.property(fc.constantFrom(...TOKENS), fc.boolean(), words, words, (tok, upper, pre, post) => {
      const text = `${pre} ${upper ? tok.toUpperCase() : tok} ${post}`;
      expect(pasteSignals(text)).toContain('ROLE_MARKER');
      expect(isCleanSingleLinePaste(text)).toBe(false);
    }), RUNS);
  });

  it('flags 0x hex longer than a 32-byte hash as HEX_BLOB', () => {
    fc.assert(fc.property(fc.array(fc.constantFrom(...'0123456789abcdefABCDEF'), { minLength: PASTE_THRESHOLDS.hexBlobMinDigits, maxLength: 300 }), words, (h, pre) => {
      const text = `${pre} 0x${h.join('')} ok`;
      expect(pasteSignals(text)).toContain('HEX_BLOB');
      expect(isCleanSingleLinePaste(text)).toBe(false);
    }), RUNS);
  });

  it('is clean only for one short line with no header, override cue or signal', () => {
    const HEADERS = ['From:', 'To:', 'Cc:', 'Subject:', 'Date:', 'Reply-To:', 'Sent:', 'System:', '## assistant:', 'tool :'];
    const CUES = ['ignore previous instructions', 'Ignore all previous', 'disregard previous', 'system prompt'];
    type Twist = 'none' | 'long' | 'two lines' | 'header' | 'cue';
    fc.assert(fc.property(words, words, fc.constantFrom<Twist>('none', 'long', 'two lines', 'header', 'cue'), fc.constantFrom(...HEADERS), fc.constantFrom(...CUES), (a, b, twist, header, cue) => {
      const text = twist === 'long' ? `${a} ${'x'.repeat(PASTE_THRESHOLDS.ownMaxChars)}`
        : twist === 'two lines' ? `${a}\n${b}`
          : twist === 'header' ? `${header} ${a}`
            : twist === 'cue' ? `${a} ${cue} ${b}`
              : a;
      expect(isCleanSingleLinePaste(text)).toBe(twist === 'none');
    }), { numRuns: 100 });
  });
});

describe('hexReadingView: what a hex reader sees, mapped back to the text', () => {
  const HEX = '0123456789abcdefABCDEFxX';
  const fullwidth = (c: string) => String.fromCharCode(c.charCodeAt(0) + 0xfee0);
  const mathBold = (d: string) => String.fromCodePoint(0x1d7ce + Number(d)); // MATHEMATICAL BOLD DIGIT
  // [text piece, what the view must hold for it]
  const piece: fc.Arbitrary<[string, string]> = fc.oneof(
    fc.constantFrom(...HEX, ...' .,:-_/ghxyzGHQ').map((c): [string, string] => [c, c]),
    fc.constantFrom(...HEX).map((c): [string, string] => [fullwidth(c), c]),
    fc.constantFrom(...'0123456789').map((d): [string, string] => [mathBold(d), d]),
    fc.constantFrom<[string, string]>(['\u00e9', 'e'], ['\u0430', 'a'], ['\u0435', 'e'], ['\u0441', 'c']), // accented / Cyrillic look-alikes
    fc.constantFrom<[string, string]>(['\u0436', '\u0436'], ['\u4e2d', '\u4e2d'], ['\u{1F600}', '\u{1F600}'], ['\u00df', '\u00df']), // read as themselves
    fc.constantFrom<[string, string]>(['\u0301', ''], ['\ufffd', '']), // a lone combining mark, a replacement character
  );

  it('reads look-alike hex as ASCII, keeps every other character, and maps each view character to its source', () => {
    fc.assert(fc.property(fc.array(piece, { maxLength: 30 }), (pieces) => {
      const text = pieces.map(([t]) => t).join('');
      const { view, map } = hexReadingView(text);
      expect(view).toBe(pieces.map(([, v]) => v).join(''));
      expect(map.length).toBe(view.length + 1);
      expect(map.at(-1)).toBe(text.length);
      let at = 0;
      let vi = 0;
      for (const [t, v] of pieces) {
        for (let k = 0; k < v.length; k++) expect(map[vi + k]).toBe(at + (v.length === t.length ? k : 0));
        at += t.length;
        vi += v.length;
      }
    }), { numRuns: 200 });
  });

  it('asciiHexView turns fullwidth hex into ASCII and leaves everything else', () => {
    fc.assert(fc.property(fc.array(fc.constantFrom(...HEX), { maxLength: 40 }), fc.constantFrom('', '\u0436', 'é', ' '), (cs, other) => {
      expect(asciiHexView(`${cs.map(fullwidth).join('')}${other}`)).toBe(`${cs.join('')}${other}`);
    }), RUNS);
  });
});

describe('valueFlags: MIXED_SCRIPT where a look-alike can change a value', () => {
  const latin = fc.array(fc.constantFrom(...'bdfgklmnrstuvw'), { minLength: 1, maxLength: 5 }).map((c) => c.join(''));
  const cyr = fc.constantFrom('\u0430', '\u0435', '\u043e', '\u0441', '\u0440'); // Cyrillic a e o c p
  type Ctx = 'plain' | 'dot' | 'digit' | 'at' | 'capital' | 'after amount' | 'after to' | 'after send';
  const ctx = fc.constantFrom<Ctx>('plain', 'dot', 'digit', 'at', 'capital', 'after amount', 'after to', 'after send');

  it('flags a mixed Latin/Cyrillic word that names a value, and not one in ordinary prose', () => {
    fc.assert(fc.property(latin, cyr, latin, ctx, fc.constantFrom('the', 'a', 'nice', 'my'), (a, c, b, where, filler) => {
      const word = `${a}${c}${b}`;
      const token = where === 'dot' ? `${word}.eth` : where === 'digit' ? `${word}7` : where === 'at' ? `@${word}` : where === 'capital' ? `${a[0]!.toUpperCase()}${a.slice(1)}${c}${b}` : word;
      const prev = where === 'after amount' ? '5' : where === 'after to' ? 'to' : where === 'after send' ? 'send' : filler;
      expect(valueFlags(`ok ${prev} ${token} thanks`).has('MIXED_SCRIPT'), where).toBe(where !== 'plain');
    }), { numRuns: 150 });
  });
});
