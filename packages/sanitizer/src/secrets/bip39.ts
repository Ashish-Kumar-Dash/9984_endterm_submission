/**
 * BIP-39 seed-phrase detection (architecture_v2 §5.2 step 3, I-B2).
 *
 *  - All ten official wordlists. Latin-script lists match without diacritics ("abaco" == "ábaco").
 *  - Separators: spaces, newlines, commas, semicolons; numbering ("1.", "2)", "#3", "4-word") is ignored.
 *  - A window of 12/15/18/21/24 list words with a VALID CHECKSUM -> BLOCK. The checksum is what keeps
 *    ordinary prose from tripping the detector (1/16 for 12 words, 1/256 for 24).
 *  - A run of >= 8 list words with no valid window -> REDACT as a partial phrase.
 *  - Up to MAX_NOISE non-list tokens may sit inside a run (a typo, a stray label).
 *  - Chinese phrases are often written without spaces: a Han-only token of exactly 12..24 characters,
 *    every one in the list, is split into words (never partial-redacted: too noisy for real Chinese text).
 *  - Cross-turn: the caller keeps a small carry of trailing list words from earlier turns, so a phrase
 *    pasted in two halves is still caught (the second half blocks).
 */
import { validateMnemonic } from '@scure/bip39';
import { wordlist as czech } from '@scure/bip39/wordlists/czech.js';
import { wordlist as english } from '@scure/bip39/wordlists/english.js';
import { wordlist as french } from '@scure/bip39/wordlists/french.js';
import { wordlist as italian } from '@scure/bip39/wordlists/italian.js';
import { wordlist as japanese } from '@scure/bip39/wordlists/japanese.js';
import { wordlist as korean } from '@scure/bip39/wordlists/korean.js';
import { wordlist as portuguese } from '@scure/bip39/wordlists/portuguese.js';
import { wordlist as simplifiedChinese } from '@scure/bip39/wordlists/simplified-chinese.js';
import { wordlist as spanish } from '@scure/bip39/wordlists/spanish.js';
import { wordlist as traditionalChinese } from '@scure/bip39/wordlists/traditional-chinese.js';
import type { Finding } from './types.ts';

export const BIP39_THRESHOLDS = {
  /** Valid mnemonic lengths, longest first. */
  lengths: [24, 21, 18, 15, 12] as const,
  /** Minimum list-word run that gets redacted as a partial phrase. */
  partialMin: 8,
  /** Non-list tokens tolerated inside one run. */
  maxNoise: 2,
  /** Trailing list words remembered across turns (one short of the longest phrase). */
  carryMax: 23,
};

interface WordList {
  name: string;
  words: string[];
  latin: boolean;
  /** lookup key -> canonical wordlist word */
  index: Map<string, string>;
}

function keyFor(token: string, latin: boolean): string {
  const t = token.normalize('NFKD').toLowerCase();
  return latin ? t.replace(/\p{M}/gu, '') : t;
}

function makeList(name: string, words: string[], latin: boolean): WordList {
  const index = new Map<string, string>();
  for (const w of words) {
    const k = keyFor(w, latin);
    if (!index.has(k)) index.set(k, w);
  }
  return { name, words, latin, index };
}

export const WORDLISTS: readonly WordList[] = [
  makeList('english', english, true),
  makeList('spanish', spanish, true),
  makeList('french', french, true),
  makeList('italian', italian, true),
  makeList('portuguese', portuguese, true),
  makeList('czech', czech, true),
  makeList('japanese', japanese, false),
  makeList('korean', korean, false),
  makeList('simplified-chinese', simplifiedChinese, false),
  makeList('traditional-chinese', traditionalChinese, false),
];

/** A token on the working text. start < 0 marks a token carried over from an earlier turn. */
interface Tok {
  text: string;
  start: number;
  end: number;
  /** Came from splitting a contiguous Han string. */
  han?: boolean;
}

const TOKEN_RE = /[^\s,;\u3001\uFF0C\uFF1B|]+/gu;
const NUMBERING = /^#?\d{1,2}$/;
const GLUED_NUMBERING = /^#?\d{1,2}[.):-](\p{L}.*)$/u;
const HAN_ONLY = /^\p{Script=Han}+$/u;

export function tokenize(text: string): Tok[] {
  const out: Tok[] = [];
  for (const m of text.matchAll(TOKEN_RE)) {
    const raw = m[0];
    const lead = /^[\p{P}\p{S}]*/u.exec(raw)![0].length;
    const trail = /[\p{P}\p{S}]*$/u.exec(raw.slice(lead))![0].length;
    let core = raw.slice(lead, raw.length - trail);
    let start = m.index + lead;
    if (!core || NUMBERING.test(core)) continue;
    const glued = GLUED_NUMBERING.exec(core);
    if (glued) {
      start += core.length - glued[1]!.length;
      core = glued[1]!;
    }
    const chars = [...core];
    if (HAN_ONLY.test(core) && (BIP39_THRESHOLDS.lengths as readonly number[]).includes(chars.length)) {
      let pos = start;
      for (const ch of chars) {
        out.push({ text: ch, start: pos, end: pos + ch.length, han: true });
        pos += ch.length;
      }
      continue;
    }
    out.push({ text: core, start, end: start + core.length });
  }
  return out;
}

interface Run {
  items: { word: string; tok: Tok }[];
  noise: number;
}

function findRuns(toks: readonly Tok[], list: WordList): Run[] {
  const runs: Run[] = [];
  let cur: Run | null = null;
  let pending = 0;
  for (const tok of toks) {
    const word = list.index.get(keyFor(tok.text, list.latin));
    if (word !== undefined) {
      if (cur && cur.noise + pending <= BIP39_THRESHOLDS.maxNoise) {
        cur.noise += pending;
        cur.items.push({ word, tok });
      } else {
        if (cur) runs.push(cur);
        cur = { items: [{ word, tok }], noise: 0 };
      }
      pending = 0;
    } else if (cur) {
      pending++;
      if (cur.noise + pending > BIP39_THRESHOLDS.maxNoise) {
        runs.push(cur);
        cur = null;
        pending = 0;
      }
    }
  }
  if (cur) runs.push(cur);
  return runs;
}

/** Span on the current turn's text covered by these run items (carried tokens are ignored). */
function currentSpan(items: Run['items']): { start: number; end: number } | null {
  const cur = items.filter((i) => i.tok.start >= 0);
  if (cur.length === 0) return null;
  return { start: cur[0]!.tok.start, end: cur[cur.length - 1]!.tok.end };
}

function trailingCarry(toks: readonly Tok[], list: WordList): string[] {
  const words: string[] = [];
  let noise = 0;
  for (let i = toks.length - 1; i >= 0 && words.length < BIP39_THRESHOLDS.carryMax; i--) {
    const t = toks[i]!;
    if (list.index.has(keyFor(t.text, list.latin))) words.unshift(t.text);
    else if (++noise > BIP39_THRESHOLDS.maxNoise) break;
  }
  return words;
}

export type Bip39Carry = ReadonlyMap<string, readonly string[]>;

export interface Bip39Result {
  findings: Finding[];
  /** Trailing list words per wordlist, to pass into the next turn. Empty after a block. */
  carry: Map<string, string[]>;
}

export function detectBip39(text: string, carry: Bip39Carry = new Map()): Bip39Result {
  const toks = tokenize(text);
  const findings: Finding[] = [];
  const nextCarry = new Map<string, string[]>();

  for (const list of WORDLISTS) {
    const carried = (carry.get(list.name) ?? []).map((w): Tok => ({ text: w, start: -1, end: -1 }));
    const all = [...carried, ...toks];
    for (const run of findRuns(all, list)) {
      const span = currentSpan(run.items);
      if (!span) continue;
      let blocked = false;
      for (const len of BIP39_THRESHOLDS.lengths) {
        if (blocked) break;
        for (let s = 0; s + len <= run.items.length; s++) {
          const window = run.items.slice(s, s + len);
          if (!validateMnemonic(window.map((i) => i.word).join(' '), list.words)) continue;
          const ws = currentSpan(window);
          if (!ws) continue; // entirely from earlier turns: it was already handled then
          findings.push({ kind: 'BIP39', action: 'BLOCK', ...ws, crossTurn: window.some((i) => i.tok.start < 0) });
          blocked = true;
          break;
        }
      }
      const allHan = run.items.every((i) => i.tok.han === true);
      if (!blocked && !allHan && run.items.length >= BIP39_THRESHOLDS.partialMin) {
        findings.push({ kind: 'BIP39_PARTIAL', action: 'REDACT', ...span, crossTurn: run.items.some((i) => i.tok.start < 0) });
      }
    }
    const tail = trailingCarry(all, list);
    if (tail.length > 0) nextCarry.set(list.name, tail);
  }

  const anyBlock = findings.some((f) => f.action === 'BLOCK');
  return { findings, carry: anyBlock ? new Map() : nextCarry };
}
