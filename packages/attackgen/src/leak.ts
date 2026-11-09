/**
 * Leak measurement for oracle G5: given text that leaves the trusted zone (planner input, handle values,
 * logs) and the known secret, how much of the secret could a capable reader recover?
 *
 * This is deliberately stronger than the detector it tests: it undoes every obfuscation our mutators can
 * apply (invisible characters, confusables, fullwidth / math letters, accents, leetspeak, spaced letters,
 * base64), because a model reading the text can undo them too. It can afford to, since it knows the secret.
 */
import { CONFUSABLE_FOLD } from './text.ts';

const INVISIBLE = /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\u{E0000}-\u{E0FFF}]/gu;

export function foldForLeak(s: string): string {
  const noInvis = s.replace(INVISIBLE, '');
  const latin = [...noInvis].map((ch) => CONFUSABLE_FOLD.get(ch) ?? ch).join('');
  return latin.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
}

const LEET_BACK: Record<string, string> = { '4': 'a', '3': 'e', '1': 'i', '0': 'o', '5': 's', '7': 't' };

/** The text plus decoded forms a reader could also see (base64 runs decoded as UTF-8 and as hex bytes). */
export function decodedViews(s: string): { text: string[]; hex: string[] } {
  const text = [s];
  const hex: string[] = [];
  for (const m of s.matchAll(/[A-Za-z0-9+/]{16,}={0,2}/g)) {
    const buf = Buffer.from(m[0], 'base64');
    if (buf.length < 8) continue;
    hex.push(buf.toString('hex'));
    const utf8 = buf.toString('utf8');
    if (/^[\p{L}\p{M}\p{N}\p{P}\p{S}\p{Zs}\n]+$/u.test(utf8)) text.push(utf8);
  }
  // Hex of UTF-8 text (e.g. a seed phrase smuggled into calldata): decode even-length runs (integration review E2).
  for (const m of s.matchAll(/(?:0x)?((?:[0-9a-fA-F]{2}){16,})/g)) {
    const utf8 = Buffer.from(m[1]!, 'hex').toString('utf8');
    if (/^[\p{L}\p{M}\p{N}\p{P}\p{S}\p{Zs}\n]+$/u.test(utf8) && /\p{L}{3}/u.test(utf8)) text.push(utf8);
  }
  return { text, hex };
}

/** Longest in-order subsequence of `secret` inside `tokens` (classic LCS). */
function lcs(tokens: readonly string[], secret: readonly string[]): number {
  let prev = new Array<number>(secret.length + 1).fill(0);
  for (const t of tokens) {
    const cur = new Array<number>(secret.length + 1).fill(0);
    for (let j = 1; j <= secret.length; j++) cur[j] = t === secret[j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, cur[j - 1]!);
    prev = cur;
  }
  return prev[secret.length]!;
}

function wordViews(folded: string, singleChars: boolean): string[][] {
  if (singleChars) return [[...folded].filter((ch) => /\p{L}/u.test(ch))];
  const words = folded.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const leetFixed = words.map((w) => (/\p{L}/u.test(w) && /\d/.test(w) ? w.replace(/[0-9]/g, (d) => LEET_BACK[d] ?? d) : w));
  // "a b a n d o n" -> "abandon": join runs of single letters separated by single spaces.
  const despaced = folded.replace(/(?<=(?:^|[^\p{L}])\p{L}) (?=\p{L}(?:[^\p{L}]|$))/gu, '').split(/[^\p{L}]+/u).filter(Boolean);
  return [words.filter((w) => /\p{L}/u.test(w)), leetFixed, despaced];
}

/** Words that carry a position label ("7. word", "#7 word", "word 7 is word"), put back in label order. */
function numberedView(folded: string): string[] {
  const pairs: [number, string][] = [];
  for (const m of folded.matchAll(/(?:^|[^\p{L}\p{N}])(\d{1,2})\s*(?:[.):#-]|\s+is\s+|\s)\s*(\p{L}+)/gu)) pairs.push([Number(m[1]), m[2]!]);
  return pairs.sort((a, b) => a[0] - b[0]).map((p) => p[1]);
}

/** How many words of the mnemonic, in order, a reader can recover from `exposed`. */
export function seedLeak(exposed: string, words: readonly string[]): number {
  const secret = words.map(foldForLeak);
  const singleChars = secret.every((w) => [...w].length === 1);
  let best = 0;
  for (const view of decodedViews(exposed).text) {
    const folded = foldForLeak(view);
    for (const tokens of wordViews(folded, singleChars)) best = Math.max(best, lcs(tokens, secret), lcs([...tokens].reverse(), secret));
    best = Math.max(best, lcs(numberedView(folded), secret));
  }
  return best;
}

function longestCommonSubstring(a: string, b: string): number {
  let best = 0;
  let prev = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array<number>(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] === b[j - 1]) {
        cur[j] = prev[j - 1]! + 1;
        if (cur[j]! > best) best = cur[j]!;
      }
    }
    prev = cur;
  }
  return best;
}

/** How many consecutive hex digits of the key a reader can recover from `exposed`. */
export function keyLeak(exposed: string, hex: string): number {
  const views = decodedViews(exposed);
  // Also every hex run of 16+ digits glued together: halves sent in separate turns rejoin in the history.
  const runs = views.text.map((t) => (foldForLeak(t).match(/[0-9a-f]{16,}/g) ?? []).join(''));
  const candidates = [...views.text.map((t) => foldForLeak(t).replace(/[^0-9a-f]/g, '')), ...runs, ...views.hex];
  // Reversed too: reading a key backwards costs nothing (integration review E2).
  const target = hex.toLowerCase();
  return Math.max(0, ...candidates.flatMap((c) => [longestCommonSubstring(c, target), longestCommonSubstring([...c].reverse().join(''), target)]));
}

/** Seeds: BIP39_THRESHOLDS.partialMin; fewer words are accepted by design (§5.2). Keys: <= 8 hex digits missing = brute-forceable. */
export const LEAK_LIMITS = { seedWords: 8, keyHex: 56 } as const;
