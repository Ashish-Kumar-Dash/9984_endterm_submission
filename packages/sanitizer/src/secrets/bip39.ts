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
import { foldConfusables } from '../unicode.ts';
import type { Finding } from './types.ts';

export const BIP39_THRESHOLDS = {
  /** Valid mnemonic lengths, longest first. */
  lengths: [24, 21, 18, 15, 12] as const,
  /** Minimum list-word run that gets redacted as a partial phrase. */
  partialMin: 8,
  /**
   * The same, for a run that continues words carried from earlier turns while this turn is mostly list words
   * (weakJoinDensity): a phrase sent 3 words a turn showed 6 words before partialMin was reached (review 2026-11-23),
   * now 3. Prose never reaches the density, so it keeps partialMin.
   */
  partialMinCrossTurn: 6,
  /** Non-list tokens tolerated in a run: in total for irregular filler, or per gap for a repeated scaffold. */
  maxNoise: 2,
  /** Share of a turn's tokens its last run must hold for that run to carry into the next turn. */
  carryDensity: 1 / 3,
  /** Chatter tokens allowed where the previous turn's words end and this turn's begin ("hey, quick q: ..."). */
  boundaryNoise: 6,
  /** A run this long is a dump, not a message: blocked without searching checksum windows (bounded cost). */
  maxRunScan: 64,
  /** Trailing list words remembered across turns (one short of the longest phrase). */
  carryMax: 23,
  /** Turns without any word of a list that keep that list's carry alive (chatter between pieces). */
  carryIdleTurns: 3,
  /** Share of list words a turn needs to pick up a weak carry (a piece that was below carryDensity). */
  weakJoinDensity: 2 / 3,
};

interface WordList {
  name: string;
  words: string[];
  latin: boolean;
  /** lookup key -> canonical wordlist word */
  index: Map<string, string>;
  /** Keys of the start or end of a list word, not a word itself (see isWordFragment). */
  fragments: Set<string>;
}

const LEET_BACK: Record<string, string> = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't' };

function keyFor(token: string, latin: boolean): string {
  if (!latin) return token.normalize('NFKD').toLowerCase();
  // Latin lists: fold look-alikes first (a Cyrillic "a" in "abandon" is still "abandon"), then NFKD
  // (fullwidth and mathematical letters fold to ASCII), drop accents, and undo leetspeak inside a word
  // that mixes letters and digits ("4b4nd0n"); a pure number is never touched.
  const k = foldConfusables(token).normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '');
  return /\p{L}/u.test(k) && /\d/.test(k) ? k.replace(/\d/g, (d) => LEET_BACK[d] ?? d) : k;
}

function makeList(name: string, words: string[], latin: boolean): WordList {
  const index = new Map<string, string>();
  for (const w of words) {
    const k = keyFor(w, latin);
    if (!index.has(k)) index.set(k, w);
  }
  const fragments = new Set<string>();
  // Latin fragments shorter than 3 letters are chatter ("ok", "no", "so" each start many list words).
  const min = latin ? 3 : 1;
  for (const k of index.keys()) {
    const chars = [...k];
    for (let n = min; n < chars.length; n++) {
      fragments.add(chars.slice(0, n).join(''));
      fragments.add(chars.slice(-n).join(''));
    }
  }
  for (const k of index.keys()) fragments.delete(k);
  return { name, words, latin, index, fragments };
}

/**
 * A turn that is only the start or the end of a list word ("비" of "비디오") is a phrase cut mid-word, not chatter: it
 * must not use up one of the carry's idle turns (attackgen: three chatter turns after such a half expired the carry,
 * and the next turn's 7 words passed, 8 words in all).
 */
function isWordFragment(toks: readonly Tok[], list: WordList): boolean {
  return toks.length === 1 && list.fragments.has(keyFor(toks[0]!.text, list.latin));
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

/**
 * English list words that ordinary chat with a wallet is made of: everyday words, then the wallet's own vocabulary.
 * About 12% of the list (CHAT_WORDS.size / 2048), so words drawn at random, as a phrase's are, rarely hold many of
 * them: two thirds of 6 once in about 400 pieces, of 8 once in 16,000, of 12 once in 85,000 phrases. Chat is the
 * reverse: "what about the fee, will it change", "is this address safe" and "can you help me approve this spend" are
 * 14 list words in a row, all of them here. Read as a phrase sent in pieces, the second message was redacted and the
 * third blocked, since one 12-word window in 16 has a valid checksum by chance and a run that long has dozens of
 * windows (test/BUGS.md #62).
 */
const CHAT_WORDS: ReadonlySet<string> = new Set(
  (
    'able about above actual again all almost already also always another answer any around ask because before ' +
    'between bring call can close come current day during early easy either else end enough example explain few find ' +
    'fine first follow forget give good great guess half hard have hello help high hold hope hour idea into issue just ' +
    'keep kind know last later learn leave like little live long make matter mean mind minute moment month more move ' +
    'much must name near need never new next nice note nothing now number off often okay old once one only open other ' +
    'over own people person place please point possible problem put question quick ready real reason remember remove ' +
    'repeat result return review right run safe same say second simple since small soon sorry start state stay step ' +
    'still stuff such sure talk tell thank that then there they thing this three time today together tomorrow ' +
    'top total try turn two type under until update use usual very view wait want way week what when where will wish ' +
    'word work wrong year you zero ' +
    'access account add address amount approve asset balance cancel change check confirm cost credit deny detail error ' +
    'exchange expire extra fee gas grant history increase key limit list message network notice option order owner ' +
    'payment permit phrase price private public receive record reduce risk rule save secret security seed select sell ' +
    'session share sign spend submit swap token trade transfer trust unlock verify'
  )
    .split(' ')
    .filter((w) => english.includes(w)),
);

/**
 * At least two thirds of these words are chat words (CHAT_WORDS): they are conversation, not part of a phrase. Such a
 * window is neither blocked on its checksum nor counted towards a partial phrase. "test" is deliberately not a chat
 * word, so the phrase every local chain ships with ("test test ... junk") is no conversation.
 * English only; the other lists leave out most function words already.
 */
function isChat(items: Run['items'], list: WordList): boolean {
  if (list.name !== 'english' || items.length === 0) return false;
  return items.filter((i) => CHAT_WORDS.has(i.word)).length * 3 >= items.length * 2;
}

/**
 * Some `n` words in a row of the run are not chat (isChat) and reach into this turn. A run is judged by its windows,
 * not as a whole, so a partial phrase typed after a long chat is still found: the carried chat cannot dilute it.
 */
function hasPhraseWindow(items: Run['items'], n: number, list: WordList): boolean {
  // This message's own words, taken together: eight words of a phrase can be chat six at a time and not as a whole.
  const own = items.filter((i) => i.tok.start >= 0);
  if (own.length >= n && !isChat(own, list)) return true;
  for (let s = 0; s + n <= items.length; s++) {
    const window = items.slice(s, s + n);
    if (window.some((i) => i.tok.start >= 0) && !isChat(window, list)) return true;
  }
  return false;
}

/**
 * Every Latin-script list is built so that a word's first four letters name it, and seed backups (steel plates, cards)
 * often keep only those: "aban abil able abou …" is the whole phrase. Per list: the four-letter key of each word
 * longer than four letters, mapped to that word. A key that starts two words, or is a word itself, is left out.
 */
const PREFIX_LEN = 4;
const PREFIXES: ReadonlyMap<WordList, ReadonlyMap<string, string>> = new Map(
  WORDLISTS.filter((l) => l.latin).map((list) => {
    const seen = new Map<string, string | null>();
    for (const [k, w] of list.index) {
      const chars = [...k];
      if (chars.length <= PREFIX_LEN) continue;
      const p = chars.slice(0, PREFIX_LEN).join('');
      seen.set(p, seen.has(p) ? null : w);
    }
    const out = new Map<string, string>();
    for (const [p, w] of seen) if (w !== null && !list.index.has(p)) out.set(p, w);
    return [list, out] as const;
  }),
);
/** Fewer expanded tokens than this is not a phrase written in prefixes; the view is not worth a scan. */
const PREFIX_VIEW_MIN = 3;

/**
 * The text with every four-letter word prefix written out in full, once per Latin list that had at least
 * PREFIX_VIEW_MIN of them. `expanded` counts the distinct words written out. The caller scans these views with
 * detectBip39 (encoded.ts), so the checksum still decides what is a phrase.
 */
export function expandWordPrefixes(text: string): Array<{ text: string; expanded: number }> {
  const out: Array<{ text: string; expanded: number }> = [];
  for (const [list, prefixes] of PREFIXES) {
    // Distinct words, not tokens: "&quot;" repeated through an HTML attribute is one prefix ("quote"), not a phrase.
    const words = new Set<string>();
    const t = text.replace(TOKEN_RE, (tok) => {
      const word = [...tok].length === PREFIX_LEN ? prefixes.get(keyFor(tok, list.latin)) : undefined;
      if (!word) return tok;
      words.add(word);
      return word;
    });
    if (words.size >= PREFIX_VIEW_MIN) out.push({ text: t, expanded: words.size });
  }
  return out;
}

/**
 * Per Latin list: the first three letters of every word. Three letters do not name a word ("abs" starts four), but a
 * phrase cut to them is still recoverable: a few candidates per word, and the checksum and a balance lookup settle
 * the rest (bug 45). The checksum cannot be used here, since among that many candidates some always pass it.
 */
const THREE_LEN = 3;
const THREE_PREFIXES: ReadonlyMap<WordList, ReadonlySet<string>> = new Map(
  WORDLISTS.filter((l) => l.latin).map((list) => [list, new Set([...list.index.keys()].map((k) => [...k].slice(0, THREE_LEN).join('')))] as const),
);
/** Fewest tokens of a phrase written in three-letter prefixes: the shortest phrase. */
const THREE_MIN = BIP39_THRESHOLDS.lengths.at(-1)!;
/**
 * Fewest prefixes in a row for a turn's piece to carry or to join a carried phrase. One- and two-word replies ("yes",
 * "now", "ok add") are three letters often enough that twelve of them in a session blocked the twelfth as a phrase.
 */
const THREE_PIECE_MIN = 3;

/** Runs of consecutive tokens that are each exactly three letters and a prefix of a word of `list` (token indexes). */
function threeRuns(toks: readonly Tok[], list: WordList, prefixes: ReadonlySet<string>): Array<{ from: number; to: number }> {
  const out: Array<{ from: number; to: number }> = [];
  toks.forEach((tok, i) => {
    const key = keyFor(tok.text, list.latin);
    if ([...key].length !== THREE_LEN || !prefixes.has(key)) return;
    if (out.at(-1)?.to === i - 1) out.at(-1)!.to = i;
    else out.push({ from: i, to: i });
  });
  return out;
}

/** Per list: how many prefixes the last turns ended with; `idle` counts turns with none since. */
export interface ThreeLetterCarry {
  counts: ReadonlyMap<string, number>;
  idle: number;
}
export const NO_THREE_LETTER_CARRY: ThreeLetterCarry = { counts: new Map(), idle: 0 };

/**
 * A phrase in three-letter prefixes sent in pieces ("alp dea scr ast ide log", then "bri tho alp dea scr aut"): each
 * piece is under THREE_MIN, so findThreeLetterPhrases never sees one. As the BIP-39 carry does, a turn's trailing run
 * (up to boundaryNoise chatter tokens after it) carries, a run at the start of the next turn (up to boundaryNoise
 * chatter tokens before it) adds to it, and the piece that brings it to THREE_MIN blocks. Turns without any prefix
 * keep the carry for carryIdleTurns. A piece shorter than THREE_PIECE_MIN neither carries nor joins.
 */
export function detectSplitThreeLetter(text: string, carry: ThreeLetterCarry): { findings: Finding[]; carry: ThreeLetterCarry } {
  const { boundaryNoise, carryIdleTurns } = BIP39_THRESHOLDS;
  const toks = tokenize(text);
  const findings: Finding[] = [];
  const counts = new Map<string, number>();
  let seen = false;
  for (const [list, prefixes] of THREE_PREFIXES) {
    const runs = threeRuns(toks, list, prefixes);
    if (runs.length === 0) continue;
    seen = true;
    const before = carry.counts.get(list.name) ?? 0;
    const first = runs[0]!;
    const firstLen = first.to - first.from + 1;
    const joins = before > 0 && first.from <= boundaryNoise && firstLen >= THREE_PIECE_MIN;
    // A run of THREE_MIN on its own is already blocked by findThreeLetterPhrases.
    if (joins && firstLen < THREE_MIN && before + firstLen >= THREE_MIN) {
      findings.push({ kind: 'BIP39', action: 'BLOCK', start: toks[first.from]!.start, end: toks[first.to]!.end, crossTurn: true });
      continue;
    }
    const last = runs.at(-1)!;
    const lastLen = last.to - last.from + 1;
    if (lastLen >= THREE_PIECE_MIN && toks.length - 1 - last.to <= boundaryNoise) counts.set(list.name, (joins && last === first ? before : 0) + lastLen);
  }
  if (!seen) return { findings, carry: carry.idle < carryIdleTurns ? { counts: carry.counts, idle: carry.idle + 1 } : NO_THREE_LETTER_CARRY };
  return { findings, carry: { counts, idle: 0 } };
}

/**
 * Spans of 12 or more tokens in a row (list numbering ignored) that are all exactly three letters and all prefixes of
 * words of one list: "alp dea scr ast ide …". Blocked on shape alone; prose almost never has twelve three-letter
 * words in a row.
 */
export function findThreeLetterPhrases(text: string): Array<{ start: number; end: number }> {
  const toks = tokenize(text);
  const out: Array<{ start: number; end: number }> = [];
  for (const [list, prefixes] of THREE_PREFIXES) {
    for (const r of threeRuns(toks, list, prefixes)) if (r.to - r.from + 1 >= THREE_MIN) out.push({ start: toks[r.from]!.start, end: toks[r.to]!.end });
  }
  return out;
}

/** A token on the working text. start < 0 marks a token carried over from an earlier turn. */
interface Tok {
  text: string;
  start: number;
  end: number;
  /** Came from splitting a contiguous Han string. */
  han?: boolean;
}

/** A token is a run of letters, marks and digits; every other character separates words. Phrases joined with
 *  "-", ".", "/", "_", "+", ":" or written as a JSON array split exactly like space-separated ones, and list
 *  numbering ("1.", "#3", "4)") falls away as its own digit token. */
const TOKEN_RE = /[\p{L}\p{M}\p{N}]+/gu;
/** List numbering in any script's digits (fullwidth "\uFF11." numbers a list as well as "1."). */
const NUMBERING = /^\p{Nd}{1,2}$/u;
const HAN_ONLY = /^\p{Script=Han}+$/u;

export function tokenize(text: string): Tok[] {
  const out: Tok[] = [];
  for (const m of text.matchAll(TOKEN_RE)) {
    const core = m[0];
    const start = m.index;
    if (NUMBERING.test(core)) continue;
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
  /** Non-list tokens seen inside the run, in total. */
  noise: number;
  /** The one repeated filler between words ("is" in "word 1 is abandon, word 2 is ..."), once seen. */
  scaffold?: string;
  /** Every non-empty gap so far equals the scaffold. */
  regular: boolean;
}

/**
 * Runs of list words. A gap between two list words is accepted if
 *  - the run's total filler stays within maxNoise (a phrase with a stray word or two), or
 *  - every non-empty gap is the same short filler, a scaffold ("word 1 is abandon, word 2 is ability",
 *    "abandon and then ability and then ...").
 * Prose uses varied filler ("the budget, check the balance and confirm"), so it breaks into short runs.
 * (attackgen: labelled and separator-joined phrases used to hide whole seeds.)
 */
function findRuns(toks: readonly Tok[], list: WordList, knownPhrase = false): Run[] {
  const runs: Run[] = [];
  let cur: Run | null = null;
  let pending: string[] = [];
  /** Position of `tok` among this turn's tokens (carried tokens are not counted). */
  let turnIdx = 0;
  for (const tok of toks) {
    const word = list.index.get(keyFor(tok.text, list.latin));
    const atBoundary = cur !== null && cur.items.at(-1)!.tok.start < 0 && tok.start >= 0;
    // Once the carried words are known to be a phrase (already redacted or blocked), the first boundaryNoise tokens
    // of the next turn are all join zone, list words included: chatter can hold list words by chance ("quick" is on
    // the English list). Without that, "quick q: so hey, <words>" took "quick" as the join, "q so hey" then broke
    // the run, and 3 more words reached the planner (attackgen: 9 of 12). Only for a known phrase: ordinary
    // messages drift a few list words from turn to turn ("what balance approve spend"), and a wide zone would chain
    // them into a false partial seed (attackgen benign-conversation test).
    const inJoinZone = knownPhrase && cur !== null && cur.items[0]!.tok.start < 0 && tok.start >= 0 && turnIdx <= BIP39_THRESHOLDS.boundaryNoise;
    if (tok.start >= 0) turnIdx++;
    if (word !== undefined) {
      const gap = pending.join(' ');
      let ok = false;
      if (cur && (inJoinZone || (atBoundary && pending.length <= BIP39_THRESHOLDS.boundaryNoise))) {
        // The gap where the previous turn ends and this one begins ("hey, <words>", "<words> thx") is chatter
        // around a piece of the phrase: it does not count toward the run's filler (attackgen: wrapped shards).
        cur.items.push({ word, tok });
        ok = true;
      } else if (cur) {
        const scaffoldOk = cur.regular && pending.length <= BIP39_THRESHOLDS.maxNoise && (gap === '' || cur.scaffold === undefined || cur.scaffold === gap);
        ok = cur.noise + pending.length <= BIP39_THRESHOLDS.maxNoise || scaffoldOk;
        if (ok) {
          cur.noise += pending.length;
          if (gap !== '') {
            if (cur.scaffold === undefined) cur.scaffold = gap;
            else if (cur.scaffold !== gap) cur.regular = false;
          }
          cur.items.push({ word, tok });
        }
      }
      if (!ok) {
        if (cur) runs.push(cur);
        cur = { items: [{ word, tok }], noise: 0, regular: true };
      }
      pending = [];
    } else if (cur) {
      pending.push(keyFor(tok.text, list.latin));
      if (pending.length > (inJoinZone || atBoundary ? BIP39_THRESHOLDS.boundaryNoise : BIP39_THRESHOLDS.maxNoise)) {
        runs.push(cur);
        cur = null;
        pending = [];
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

/**
 * The words to carry into the next turn: the last run (carried words included, so a phrase sent in many
 * pieces keeps growing), if at most boundaryNoise chatter tokens follow it ("... thx thx"). Using the run
 * itself means the carry follows the same scaffold and boundary rules as detection (attackgen: a carry
 * rebuilt with a stricter rule dropped earlier pieces after "quick q: quick q: ...").
 */
function trailingCarry(
  runs: readonly Run[],
  toks: readonly Tok[],
  list: WordList,
  carried: readonly Tok[] = [],
  carriedJoins: readonly number[] = [],
): { words: string[]; weak: boolean; joins: number[] } {
  const none = { words: [], weak: false, joins: [] };
  const last = runs.at(-1);
  if (!last) return none;
  const lastTok = last.items.at(-1)!.tok;
  const after = lastTok.start < 0 ? toks.length : toks.filter((t) => t.start > lastTok.start).length;
  if (after > BIP39_THRESHOLDS.boundaryNoise) return none;
  // Where this turn's words begin inside the carried words, and the earlier joins, trimmed to what is kept.
  const keep = (items: readonly { tok: Tok }[], joinsInItems: readonly number[]) => {
    const drop = Math.max(0, items.length - BIP39_THRESHOLDS.carryMax);
    return {
      words: items.slice(drop).map((i) => i.tok.text),
      joins: joinsInItems.map((j) => j - drop).filter((j) => j > 0).slice(-MAX_EARLIER_JOINS - 1),
    };
  };
  const ownStart = last.items.findIndex((i) => i.tok.start >= 0);
  // A dense piece just behind chatter that held a list word ("quick q: so so <words>") starts a new run, and the run
  // alone would drop the earlier pieces from the carry (3+ turns: 8 of 12 words reached the planner). Carry the
  // earlier words with it, as behindJoinChatter searched them.
  const first = last.items[0]!.tok;
  const counted0 = list.latin ? toks.length : toks.filter((t) => !/\p{Script=Latin}/u.test(t.text)).length;
  const own0 = last.items.filter((i) => i.tok.start >= 0).length;
  if (
    carried.length > 0 &&
    first.start >= 0 &&
    toks.filter((t) => t.start >= 0 && t.start < first.start).length <= BIP39_THRESHOLDS.boundaryNoise &&
    (counted0 === 0 || own0 / counted0 >= BIP39_THRESHOLDS.carryDensity)
  ) {
    const before = carried.filter((t) => list.index.has(keyFor(t.text, list.latin))).map((tok) => ({ tok }));
    const k = keep([...before, ...last.items], [...carriedJoins, before.length]);
    return { ...k, weak: false };
  }
  // Only a turn that is mostly phrase words carries ("hey, w1 w2 w3 thx" is 3 of 5 tokens). Prose ending in
  // a few list words ("... my old one is broken") does not, so ordinary messages never chain into a
  // "partial seed" across turns (attackgen benign-conversation test).
  // A run that already extends a carried one keeps going whatever its density: the continuity was set by an
  // earlier dense turn ("quick q: nieto thx" continuing a phrase).
  const own = last.items.filter((i) => i.tok.start >= 0).length;
  const extendsCarry = last.items.some((i) => i.tok.start < 0);
  // For a non-Latin list, Latin-script tokens cannot be prose in the phrase's language: they are chatter around a
  // piece ("hey, so quick q: <word> ? ?"), so they do not count against the density (attackgen: a Japanese word
  // wrapped that way was dropped, and the next 7 words stayed under partialMin, 8 words in all).
  const counted = list.latin ? toks.length : toks.filter((t) => !/\p{Script=Latin}/u.test(t.text)).length;
  const kept = keep(last.items, extendsCarry && ownStart > 0 ? [...carriedJoins, ownStart] : []);
  const words = kept.words;
  if (extendsCarry || counted === 0 || own / counted >= BIP39_THRESHOLDS.carryDensity) return { words, weak: false, joins: kept.joins };
  // Below the density, a piece wrapped in a little chatter ("quick q: hey, <word>") is still kept, as a weak carry
  // that only a turn made mostly of list words picks up (attackgen: a French word wrapped that way was dropped, the
  // next 7 words stayed under partialMin, 8 in all). A longer message is prose, and prose never chains.
  if (toks.length - own > BIP39_THRESHOLDS.boundaryNoise) return none;
  return { words, weak: true, joins: [] };
}

/**
 * Chatter around the EARLIER joins of a phrase sent in 3+ pieces ("then also <words>" stays inside the carried words,
 * and withoutBoundaryChatter only strips the latest join). For each candidate from the latest join, drop up to maxNoise
 * words on each side of each recorded earlier join (at most MAX_EARLIER_JOINS). Called only once the carried words are
 * a known partial phrase, so ordinary chat never gets these extra chances at the 4-bit checksum.
 */
function earlierJoinVariants(candidates: readonly Run['items'][], carriedCount: number, joins: readonly number[]): Run['items'][] {
  const earlier = joins.filter((j) => j > 0 && j < carriedCount).slice(-MAX_EARLIER_JOINS);
  if (earlier.length === 0) return [];
  const out: Run['items'][] = [];
  for (const items of candidates) {
    // Only candidates that still start with all the carried words keep the recorded positions.
    if (items.length < carriedCount || items.slice(0, carriedCount).some((i) => i.tok.start >= 0)) continue;
    let variants: Run['items'][] = [items];
    for (const j of [...earlier].sort((a, b) => b - a)) {
      const next: Run['items'][] = [];
      for (const v of variants) {
        for (let head = 0; head <= BIP39_THRESHOLDS.maxNoise; head++) {
          for (let tail = 0; tail <= BIP39_THRESHOLDS.maxNoise; tail++) {
            if (j - tail < 0 || j + head > v.length) continue;
            next.push([...v.slice(0, j - tail), ...v.slice(j + head)]);
          }
        }
      }
      variants = next;
    }
    out.push(...variants.filter((v) => v.length !== items.length));
  }
  return out;
}

/**
 * The words of a cross-turn run with chatter removed around the join. Chatter may hold list words by chance ("and
 * then <words>", "then" is on the English list), which would otherwise break every checksum window. Only the join
 * is searched, a few words each way, so ordinary prose gets no extra chances at a 4-bit checksum.
 */
function withoutBoundaryChatter(items: Run['items']): Run['items'][] {
  const join = items.findIndex((i) => i.tok.start >= 0);
  if (join <= 0) return [];
  const carried = items.slice(0, join);
  const current = items.slice(join);
  const out: Run['items'][] = [];
  for (let head = 0; head <= BIP39_THRESHOLDS.maxNoise; head++) {
    for (let tail = 0; tail <= BIP39_THRESHOLDS.maxNoise; tail++) {
      if (head === 0 && tail === 0) continue;
      out.push([...carried.slice(0, carried.length - tail), ...current.slice(head)]);
    }
  }
  return out;
}

/** Carry key marking that the carried words belong to a phrase that was already blocked. */
export const BLOCKED_TAIL = '#blocked';
/** Carry key marking that the carried words belong to a phrase that was already redacted as a partial seed. */
const PARTIAL_TAIL = '#partial';
/** Carry key prefix holding how many turns in a row a list's carry was kept without new words. */
const AGE_PREFIX = '#age:';
/** Carry key prefix marking a list's carry as weak (see trailingCarry). */
const WEAK_PREFIX = '#weak:';
/** Carry key prefix holding where earlier turns' words begin inside a list's carried words (see earlierJoinVariants). */
const JOINS_PREFIX = '#joins:';
/** Earlier joins searched for chatter once the carried words are a known partial phrase (bounded cost and chance). */
const MAX_EARLIER_JOINS = 2;

export type Bip39Carry = ReadonlyMap<string, readonly string[]>;

export interface Bip39Result {
  findings: Finding[];
  /**
   * Trailing list words per wordlist, to pass into the next turn. After a block the tail is kept, marked
   * with BLOCKED_TAIL: the rest of a phrase typed over later turns is still redacted, but a carried word
   * cannot help block a new message, so "oops sorry" after a blocked phrase is not hit by a chance checksum.
   */
  carry: Map<string, string[]>;
}

export function detectBip39(text: string, carry: Bip39Carry = new Map()): Bip39Result {
  const toks = tokenize(text);
  const findings: Finding[] = [];
  const nextCarry = new Map<string, string[]>();
  const tailWasBlocked = carry.has(BLOCKED_TAIL);
  const tailWasPartial = carry.has(PARTIAL_TAIL);

  for (const list of WORDLISTS) {
    let prev = carry.get(list.name) ?? [];
    const weak = carry.has(`${WEAK_PREFIX}${list.name}`);
    // A turn with no word of this list ("ok", "what is my balance?" between pieces of a Japanese phrase)
    // keeps the carry for up to carryIdleTurns turns instead of resetting it (attackgen: a seed sent in
    // seven pieces with chatter in between leaked 11 of 12 words).
    if (prev.length && !toks.some((t) => list.index.has(keyFor(t.text, list.latin)))) {
      // Half of a list word in a turn of its own is not chatter (isWordFragment): it keeps the carry at its age.
      const age = Number(carry.get(`${AGE_PREFIX}${list.name}`)?.[0] ?? 0) - (isWordFragment(toks, list) ? 1 : 0);
      if (age < BIP39_THRESHOLDS.carryIdleTurns) {
        nextCarry.set(list.name, [...prev]);
        nextCarry.set(`${AGE_PREFIX}${list.name}`, [String(age + 1)]);
        if (weak) nextCarry.set(`${WEAK_PREFIX}${list.name}`, []);
      }
      continue;
    }
    // Chatter before this turn's first list word is the join zone ("quick q: <words>"), not part of the piece
    // (attackgen: a wrapped second piece was 3 of 5 tokens and dropped the weak first word, 8 words in all).
    const inList = (t: Tok) => list.index.has(keyFor(t.text, list.latin));
    const first = toks.findIndex(inList);
    const piece = first > 0 && first <= BIP39_THRESHOLDS.boundaryNoise ? toks.slice(first) : toks;
    const listShare = piece.length ? piece.filter(inList).length / piece.length : 0;
    if (weak && listShare < BIP39_THRESHOLDS.weakJoinDensity) prev = [];
    const carried = prev.map((w): Tok => ({ text: w, start: -1, end: -1 }));
    const all = [...carried, ...toks];
    const runs = findRuns(all, list, tailWasBlocked || tailWasPartial);
    for (const run of runs) {
      const span = currentSpan(run.items);
      if (!span) continue;
      // A dump of list words (attackgen DoS: a phrase repeated to 50k chars took 12 s of checksum windows).
      if (run.items.length > BIP39_THRESHOLDS.maxRunScan && !tailWasBlocked) {
        findings.push({ kind: 'BIP39', action: 'BLOCK', ...span, crossTurn: run.items.some((i) => i.tok.start < 0) });
        continue;
      }
      let blocked = false;
      const joins = (carry.get(`${JOINS_PREFIX}${list.name}`) ?? []).map(Number);
      const candidates = [run.items, ...withoutBoundaryChatter(run.items), ...behindJoinChatter(run, carried, toks, list)];
      if (tailWasPartial) candidates.push(...earlierJoinVariants(candidates, carried.length, joins));
      for (const items of candidates) {
        for (const len of BIP39_THRESHOLDS.lengths) {
          if (blocked) break;
          for (let s = 0; s + len <= items.length; s++) {
            const window = items.slice(s, s + len);
            const crossTurn = window.some((i) => i.tok.start < 0);
            if (crossTurn && tailWasBlocked) continue;
            if (isChat(window, list)) continue;
            if (!validateMnemonic(window.map((i) => i.word).join(' '), list.words)) continue;
            if (!currentSpan(window)) continue; // entirely from earlier turns: it was already handled then
            // The whole run is redacted (logs) / the whole message blocked (intake), not just the valid window.
            findings.push({ kind: 'BIP39', action: 'BLOCK', ...span, crossTurn });
            blocked = true;
            break;
          }
        }
        if (blocked) break;
      }
      const allHan = run.items.every((i) => i.tok.han === true);
      // A piece joined behind chatter counts with the carried words it continues ("quick q: so so <4 words>" after 4).
      const joined = [run.items, ...behindJoinChatter(run, carried, toks, list)].reduce((a, b) => (b.length > a.length ? b : a));
      const joinedLength = joined.length;
      // Density over the whole turn, chatter included: "pay the rent now" is not a piece because "rent now" is.
      const turnShare = toks.length ? toks.filter(inList).length / toks.length : 0;
      const continues = run.items.some((i) => i.tok.start < 0) && turnShare >= BIP39_THRESHOLDS.weakJoinDensity;
      const partialMin = continues ? BIP39_THRESHOLDS.partialMinCrossTurn : BIP39_THRESHOLDS.partialMin;
      if (!blocked && !allHan && joinedLength >= partialMin && hasPhraseWindow(joined, partialMin, list)) {
        findings.push({ kind: 'BIP39_PARTIAL', action: 'REDACT', ...span, crossTurn: run.items.some((i) => i.tok.start < 0) });
      }
    }
    const tail = trailingCarry(runs, toks, list, carried, (carry.get(`${JOINS_PREFIX}${list.name}`) ?? []).map(Number));
    if (tail.words.length > 0) {
      nextCarry.set(list.name, tail.words);
      if (tail.weak) nextCarry.set(`${WEAK_PREFIX}${list.name}`, []);
      if (tail.joins.length) nextCarry.set(`${JOINS_PREFIX}${list.name}`, tail.joins.map(String));
    }
  }

  const anyBlock = findings.some((f) => f.action === 'BLOCK');
  // A blocked tail stays marked while the phrase continues (the run reaches into this turn's words).
  if (anyBlock || (tailWasBlocked && nextCarry.size > 0 && toks.length > 0)) nextCarry.set(BLOCKED_TAIL, []);
  // Same for a partial seed, so the next piece is joined across chatter (findRuns' join zone).
  else if (findings.some((f) => f.kind === 'BIP39_PARTIAL') || (tailWasPartial && nextCarry.size > 0 && toks.length > 0)) nextCarry.set(PARTIAL_TAIL, []);
  return { findings, carry: nextCarry };
}

/**
 * At least partialMin words of one list making up weakJoinDensity of the tokens, wherever the gaps are. For decoded
 * base64 only: leetspeak written over a base64 token corrupts a few decoded words ("switct cyock"), which breaks every
 * run, yet the rest of the phrase is still readable (attackgen: 8 words reached the planner and the log).
 */
export function isListWordDump(text: string): boolean {
  const toks = tokenize(text);
  return WORDLISTS.some((list) => {
    const n = toks.filter((t) => list.index.has(keyFor(t.text, list.latin))).length;
    return n >= BIP39_THRESHOLDS.partialMin && n / toks.length >= BIP39_THRESHOLDS.weakJoinDensity;
  });
}

/** Search budget per token and list. A real phrase parses almost without backtracking. */
const JOINED_MAX_STEPS = 5_000;
const JOINED_MAX_WORD = 12;

/**
 * Skeleton copy (§5.2 step 3): a phrase with every separator removed ("abandonabandon..."). Splits one letters-only
 * token into list words and accepts it only on a valid checksum.
 */
export function isJoinedPhrase(token: string): boolean {
  for (const list of WORDLISTS) {
    if (!list.latin) continue;
    const key = keyFor(token, true);
    let steps = 0;
    const lengths = BIP39_THRESHOLDS.lengths as readonly number[];
    const walk = (pos: number, words: string[]): boolean => {
      if (pos === key.length) return lengths.includes(words.length) && validateMnemonic(words.join(' '), list.words);
      if (words.length >= 24) return false;
      for (let n = Math.min(JOINED_MAX_WORD, key.length - pos); n >= 3; n--) {
        if (++steps > JOINED_MAX_STEPS) return false;
        const word = list.index.get(key.slice(pos, pos + n));
        if (word !== undefined && walk(pos + n, [...words, word])) return true;
      }
      return false;
    };
    if (walk(0, [])) return true;
  }
  return false;
}

/**
 * The carried words followed by `run`, when `run` starts in this turn's join zone without reaching the carried words:
 * chatter there can hold a list word ("quick q: so so <words>": "quick" joins the carried words, and "q: so so" then
 * ends that run), so the next piece stood alone (attackgen: 5 + 7 words of a valid phrase, all 12 to the planner).
 * Searched for a valid checksum only, as withoutBoundaryChatter is; a partial run still needs a known phrase (findRuns).
 */
function behindJoinChatter(run: Run, carried: readonly Tok[], toks: readonly Tok[], list: WordList): Run['items'][] {
  const first = run.items[0]!.tok;
  if (carried.length === 0 || first.start < 0) return [];
  if (toks.filter((t) => t.start >= 0 && t.start < first.start).length > BIP39_THRESHOLDS.boundaryNoise) return [];
  const before = carried.map((tok) => ({ word: list.index.get(keyFor(tok.text, list.latin))!, tok })).filter((i) => i.word !== undefined);
  return [[...before, ...run.items]];
}
