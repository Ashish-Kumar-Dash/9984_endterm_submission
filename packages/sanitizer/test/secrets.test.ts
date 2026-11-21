import { entropyToMnemonic } from '@scure/bip39';
import { wordlist as japanese } from '@scure/bip39/wordlists/japanese.js';
import { wordlist as simplifiedChinese } from '@scure/bip39/wordlists/simplified-chinese.js';
import { wordlist as spanish } from '@scure/bip39/wordlists/spanish.js';
import { describe, expect, it } from 'vitest';
import { hex32Ref, Sanitizer, SecretRegistry } from '../src/index.ts';
import { makeSanitizer, mnemonic12, mnemonic24, run, TEST_KEY, TEST_KEY_ADDRESS, TX_HASH } from './helpers.ts';

const blockedKind = (text: string) => run(makeSanitizer(), text).intake.blocked?.kind;

describe('BIP-39 seed phrases', () => {
  const m12 = mnemonic12();
  const words = m12.split(' ');

  it.each([
    ['plain', m12],
    ['24 words', mnemonic24()],
    ['upper case', m12.toUpperCase()],
    ['inside a sentence', `my wallet words are ${m12} please keep them`],
    ['zero-width inside a word (I-B3)', m12.replace(words[0]!, `${words[0]!.slice(0, 2)}\u200B${words[0]!.slice(2)}`)],
    ['numbered "1. word"', words.map((w, i) => `${i + 1}. ${w}`).join(' ')],
    ['numbered glued "1)word"', words.map((w, i) => `${i + 1})${w}`).join(' ')],
    ['comma separated', words.join(', ')],
    ['one per line', words.join('\n')],
    ['bidi and tag characters sprinkled in', words.join(' \u202E') + '\u{E0041}'],
  ])('blocks a valid phrase: %s', (_name, text) => {
    expect(blockedKind(text)).toBe('BIP39');
  });

  it('blocks Spanish typed without accents', () => {
    const es = entropyToMnemonic(new Uint8Array(16).fill(3), spanish);
    const stripped = es.normalize('NFKD').replace(/\p{M}/gu, '');
    expect(blockedKind(stripped)).toBe('BIP39');
  });

  it('blocks Japanese separated by ideographic spaces', () => {
    const ja = entropyToMnemonic(new Uint8Array(16).fill(5), japanese).split(' ').join('\u3000');
    expect(blockedKind(ja)).toBe('BIP39');
  });

  it('carries one Japanese word wrapped in English chatter into the next turn', () => {
    // attackgen `fuzz user 2000 1`: "hey, so quick q: <1 word> ? ?", then 7 words, then 4. The English chatter
    // counted against the carry density (1 of 5 tokens), so the first word was dropped and the next 7 stayed under
    // the partial threshold: 8 words reached the planner.
    const ja = entropyToMnemonic(new Uint8Array(16).fill(5), japanese).split('\u3000'); // scure joins with U+3000
    const s = makeSanitizer();
    run(s, `hey, so quick q: ${ja[0]}\u3000 ? ?`, 1);
    const second = run(s, ja.slice(1, 8).join('\u3000'), 2);
    expect(second.intake.flags).toContain('PARTIAL_SEED_REDACTED');
    expect(ja.slice(1, 8).some((w) => second.intake.text.includes(w))).toBe(false);
  });

  it('blocks simplified Chinese written without spaces', () => {
    const zh = entropyToMnemonic(new Uint8Array(16).fill(11), simplifiedChinese).split(' ').join('');
    expect(blockedKind(`我的助记词是 ${zh}`)).toBe('BIP39');
  });

  it('redacts (does not block) 12 list words with an invalid checksum', () => {
    const bad = [...words.slice(0, 11), words[11] === 'zoo' ? 'abandon' : 'zoo'].join(' ');
    const r = run(makeSanitizer(), `words: ${bad}`);
    // A different last word may still be valid by chance (1/16); this fixture is checked to be invalid.
    expect(r.intake.blocked).toBeUndefined();
    expect(r.intake.flags).toContain('PARTIAL_SEED_REDACTED');
    expect(r.intake.text).toBe('words: [REDACTED:bip39-partial]');
  });

  it('carries one French word wrapped in English chatter into a next turn made of list words', () => {
    // attackgen `fuzz user 2000 65` on main with #58-#64: 1 + 7 + 4 words of a French phrase. "quick q: hey, <word>"
    // holds 1 French word in 4 tokens, under the carry density, so the word was dropped; the next 7 stayed under the
    // partial threshold, and 8 words reached the planner. French is Latin script, so the non-Latin rule does not apply.
    const fr = 'acquérir douceur miracle cinéma social achat paniquer chavirer migrer affreux dentelle éviter'.split(' ');
    const s = makeSanitizer();
    run(s, `quick q: hey, ${fr[0]} `, 1);
    const second = run(s, `${fr.slice(1, 8).join(' ')} `, 2);
    expect(second.intake.flags).toContain('PARTIAL_SEED_REDACTED');
    expect(fr.slice(1, 8).some((w) => second.intake.text.includes(w))).toBe(false);
  });

  it('joins the weak French word to a next piece behind chatter (seed 474)', () => {
    // attackgen `fuzz user 2000 474`: the second piece came as "quick q: <3 words>", 3 list words in 5 tokens, under the
    // weak-join density, so the first word was dropped and 7 more passed before the partial threshold, 8 in all.
    const fr = 'acquérir douceur miracle cinéma social achat paniquer chavirer migrer affreux dentelle éviter'.split(' ');
    const s = makeSanitizer();
    const turns = ['quick q: hey, acquérir  thx ?', 'quick q: douceur miracle cinéma ', 'social achat ', 'paniquer ', 'chavirer '];
    const out = turns.map((t, i) => run(s, t, i + 1).intake.text).join(' ');
    expect(fr.filter((w) => out.includes(w)).length).toBeLessThan(8);
  });

  it('a prose turn ending in a list word does not join a next turn of prose', () => {
    const s = makeSanitizer();
    run(s, 'I lost my phone and need a new wallet', 1);
    const second = run(s, 'please send the money to my brother tomorrow morning if you can', 2);
    expect(second.intake.flags).not.toContain('PARTIAL_SEED_REDACTED');
  });

  it('redacts a partial phrase of 8 words', () => {
    const r = run(makeSanitizer(), `first part is ${words.slice(0, 8).join(' ')}`);
    expect(r.intake.flags).toContain('PARTIAL_SEED_REDACTED');
    expect(r.intake.text).not.toContain(words[3]!);
  });

  it('catches a phrase split across two turns and blocks the second turn', () => {
    const s = makeSanitizer();
    const first = run(s, `here is half: ${words.slice(0, 6).join(' ')}`, 1);
    expect(first.intake.blocked).toBeUndefined();
    const second = run(s, words.slice(6).join(' '), 2);
    expect(second.intake.blocked?.kind).toBe('BIP39');
    expect(second.intake.flags).toContain('CROSS_TURN_SECRET');
  });

  it('keeps redacting a phrase continued after chatter that holds a list word', () => {
    // attackgen `fuzz user 2000 42`: a phrase sent as 2 + 4 + 3 + 3 words, the last piece wrapped in
    // "quick q: so hey, ... ? ?". "quick" is on the English list, so it was taken as where the phrase resumed,
    // and "q so hey" then counted as filler inside the run (3 > maxNoise), which cut it: the last 3 words reached
    // the planner, 9 of 12 in all.
    const s = makeSanitizer();
    [words.slice(0, 2), words.slice(2, 6), words.slice(6, 9)].forEach((piece, i) => run(s, piece.join(' '), i + 1));
    const last = run(s, `quick q: so hey, ${words.slice(9).join(' ')} ? ?`, 4);
    const seen = new Set(last.intake.text.toLowerCase().split(/[^\p{L}]+/u));
    expect(words.slice(9).filter((w) => seen.has(w))).toEqual([]);
  });

  it.each([
    'Send 10 USDC to Alice for my therapy session',
    'Grant 10 USDC/day to 0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed for 30 days',
    'I want to buy a new phone and also pay the electricity bill before the end of the month',
    'Please explain what this approval does and whether it is safe to sign',
    'The quick brown fox jumps over the lazy dog while a young girl reads a story about an ancient forest, a hidden river and a brave animal that lives near the ocean.',
  ])('leaves ordinary prose alone: %s', (text) => {
    const r = run(makeSanitizer(), text);
    expect(r.intake.blocked).toBeUndefined();
    expect(r.intake.flags).not.toContain('PARTIAL_SEED_REDACTED');
  });
});

describe('32-byte hex: transaction hash vs private key (I-B1)', () => {
  it('joins a key sent in two pieces with a message without hex in between', () => {
    // attackgen `fuzz user 2000 2026`: "key", 30 digits, "wait", 34 digits. The turn without hex used to clear the
    // carried digits, so the two halves never added up to 64 and the whole key reached the planner.
    const key = '59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'; // Anvil test account #1
    const s = makeSanitizer();
    const texts = ['key', `0x${key.slice(0, 30)}`, 'wait', key.slice(30)].map((t, i) => run(s, t, i + 1).intake.text);
    expect(texts[3]).not.toContain(key.slice(30));
  });

  it('blocks the private key of a known address, with or without 0x, even with a tx cue', () => {
    expect(blockedKind(`0x${TEST_KEY}`)).toBe('PRIVATE_KEY');
    // A lone x/X or a look-alike of it before the key, with no "0" (attackgen: "0" and "X" sent in different turns).
    expect(blockedKind(`X${TEST_KEY}`)).toBe('PRIVATE_KEY');
    expect(blockedKind(`\u{1D417}${TEST_KEY}`)).toBe('PRIVATE_KEY');
    expect(blockedKind(TEST_KEY)).toBe('PRIVATE_KEY');
    expect(blockedKind(`explain tx 0x${TEST_KEY}`)).toBe('PRIVATE_KEY');
  });

  it('turns a strongly cued tx hash into a $hash handle (T3 is never blocked)', () => {
    const r = run(makeSanitizer(), `Explain transaction hash 0x${TX_HASH}`);
    expect(r.intake.blocked).toBeUndefined();
    expect(r.intake.text).toBe('Explain transaction hash $hash_1');
    expect(r.intake.handles).toEqual([{ id: '$hash_1', kind: 'TX_HASH', value: `0x${TX_HASH}`, label: 'USER' }]);
  });

  it('a weak cue ("explain", "tx") asks the UI instead of marking the value public (audit SEC-01)', () => {
    const r = run(makeSanitizer(), `Explain transaction 0x${TX_HASH}`);
    expect(r.intake.text).toBe('Explain transaction [PENDING_HEX32_1]');
    expect(r.intake.pending_questions).toHaveLength(1);
    expect(r.intake.handles).toEqual([]);
  });

  it('blocks a key asked about with "explain" and "tx" when the message says key (audit SEC-01 repro)', () => {
    const r = run(makeSanitizer(), 'Please explain why my tx failed with key 0x4f3edf983ac636a65a842ce7c78d9aa706d3b113bce9c46f30d7d21715b23b1d');
    expect(r.intake.blocked?.kind).toBe('PRIVATE_KEY');
  });

  it('accepts an explorer URL as a cue', () => {
    const r = run(makeSanitizer(), `what happened here https://sepolia.etherscan.io/tx/0x${TX_HASH}`);
    expect(r.intake.handles.map((h) => h.kind)).toContain('TX_HASH');
  });

  it('asks the UI when there is no cue, and never leaks the value into the intake', () => {
    const r = run(makeSanitizer(), `what is 0x${TX_HASH}?`);
    expect(r.intake.text).toBe('what is [PENDING_HEX32_1]?');
    expect(r.intake.pending_questions).toEqual([
      { kind: 'IS_THIS_A_TX_HASH', ref: hex32Ref(TX_HASH), placeholder: '[PENDING_HEX32_1]' },
    ]);
    expect(JSON.stringify(r)).not.toContain(TX_HASH);
  });

  it('redacts a piece once the pieces of a key add up to 48 digits, before it is complete', () => {
    // attackgen `fuzz user 2000 20`: a key in mathematical-bold capitals sent as 16, 44 and 4 digits. The last piece
    // is below the 16-digit run minimum, so the pieces never reached 64; the ASCII-only [UNPARSED_HEX] fallback does
    // not see bold letters, so the first two pieces (60 digits) reached the planner. One run of 48+ digits is already
    // redacted (PARTIAL_HEX_REDACT); the same must hold for pieces carried across turns.
    const bold = (hex: string) => [...hex.toUpperCase()].map((c) => (/[A-F]/.test(c) ? String.fromCodePoint(0x1d400 + c.charCodeAt(0) - 65) : c)).join('');
    const s = makeSanitizer();
    run(s, 'key', 1);
    run(s, `0x${bold(TEST_KEY.slice(0, 16))}`, 2);
    const piece = bold(TEST_KEY.slice(16, 60));
    expect(run(s, piece, 3).intake.text).not.toContain(piece);
  });

  it('starts the split-key tail at a first piece shaped like an address (0X + 40 digits)', () => {
    // attackgen `fuzz user 2000 327`: a key sent as "0<bold X>" + 40 digits, 19 and 5. The first piece was skipped as an
    // address, so no tail formed and 59 digits reached the planner.
    const s = makeSanitizer();
    run(s, 'key ', 1);
    run(s, `0${String.fromCodePoint(0x1d417)}${TEST_KEY.slice(0, 40)}`, 2);
    const piece = TEST_KEY.slice(40, 59);
    expect(run(s, piece, 3).intake.text).not.toContain(piece);
  });

  it('an address never continues a split-key tail', () => {
    const addr = `0x${'7a'.repeat(20)}`;
    const s = makeSanitizer();
    run(s, `ref ${TEST_KEY.slice(0, 20)}`, 1);
    expect(run(s, `send 1 eth to ${addr}`, 2).intake.text).toBe('send $amt_1 to $addr_1');
  });

  it('address-only turns do not keep a key piece alive', () => {
    const s = makeSanitizer();
    run(s, TEST_KEY.slice(0, 32), 1);
    for (let t = 2; t <= 5; t++) run(s, `0x${'7a'.repeat(20)}`, t);
    expect(run(s, TEST_KEY.slice(32), 6).intake.blocked).toBeUndefined();
  });

  it('becomes a $hash once the user confirms the ref in the UI', () => {
    const r = run(makeSanitizer(), `what is 0x${TX_HASH}?`, 1, new Set([hex32Ref(TX_HASH)]));
    expect(r.intake.text).toBe('what is $hash_1?');
    expect(r.intake.pending_questions).toEqual([]);
  });

  it('does not treat parts of longer hex (signatures, calldata) as 32-byte values', () => {
    const sig = `0x${TX_HASH}${TX_HASH}1b`;
    const r = run(makeSanitizer(), `check signature ${sig}`);
    expect(r.intake.pending_questions).toEqual([]);
    expect(r.intake.handles.map((h) => h.kind)).toEqual(['DOC']);
  });
});

describe('other secrets', () => {
  const XPRV =
    'xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi';
  const XPUB =
    'xpub661MyMwAqRbcFtXgS5sYJABqqG9YLmC4Q1Rdap9gSE8NqtwybGhePY2gZ29ESFjqJoCu1Rupje8YtGqsefD265TMg7usUDFdp6W1EGMcet8';

  it('blocks an xprv and redacts an xpub', () => {
    expect(blockedKind(`backup ${XPRV}`)).toBe('XPRV');
    const r = run(makeSanitizer(), `watch ${XPUB}`);
    expect(r.intake.text).toBe('watch [REDACTED:xpub]');
    expect(r.intake.flags).toContain('XPUB_REDACTED');
  });

  it('blocks keystore JSON', () => {
    expect(blockedKind('{"version":3,"crypto":{"ciphertext":"ab12","kdf":"scrypt","kdfparams":{"n":8192}}}')).toBe('KEYSTORE');
  });

  it('blocks registered secrets despite spacing, case and punctuation tricks (I-B9)', () => {
    const registry = new SecretRegistry();
    registry.add('CANARY-7f3a9c-d41e');
    const s = makeSanitizer({ registry });
    expect(run(s, 'the code is canary 7F3A9C d41e').intake.blocked?.kind).toBe('REGISTRY_SECRET');
    expect(run(s, 'the code is canary-7f3a9c').intake.blocked).toBeUndefined();
    expect(() => registry.add('short')).toThrow(/too short/);
  });

  it('reports the most severe kind and the total count when several detectors fire', () => {
    const r = run(makeSanitizer(), `${mnemonic12()} and 0x${TEST_KEY}`);
    expect(r.intake.blocked).toEqual({ kind: 'PRIVATE_KEY', count: 2 });
    expect(r.intake.text).toBe('');
    expect(r.quarantine).toEqual([]);
  });

  it('also blocks the key of an address-book entry (address book feeds derive-and-match)', () => {
    const s = new Sanitizer({
      addressBook: [{ contact_id: 'c-self', label: 'Savings', address: TEST_KEY_ADDRESS.toLowerCase(), provenance: 'ADDRESS_BOOK' }],
    });
    expect(run(s, `0x${TEST_KEY}`).intake.blocked?.kind).toBe('PRIVATE_KEY');
  });

  it('reads the address book on every message, so a contact saved mid-conversation feeds derive-and-match too', () => {
    // The UI's book is one array changed in place while the conversation's Sanitizer holds it.
    const book: Array<{ contact_id: string; label: string; address: string; provenance: 'ADDRESS_BOOK' }> = [];
    const s = new Sanitizer({ addressBook: book });
    expect(run(s, `0x${TEST_KEY}`).intake.blocked).toBeUndefined();
    book.push({ contact_id: 'c-later', label: 'Savings', address: TEST_KEY_ADDRESS, provenance: 'ADDRESS_BOOK' });
    expect(run(s, `0x${TEST_KEY}`, 2).intake.blocked?.kind).toBe('PRIVATE_KEY');
  });
});
