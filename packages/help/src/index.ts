/**
 * Help mode, the parts that are code only: the manual's sections (docs/user-manual.md) and their search, the error
 * catalogue, the user's recent outcomes as catalogue codes, and the backup route for a help question.
 *
 * Retrieval has two separate paths, so a code lookup can never push manual sections out: the manual is searched with
 * BM25 (top 3); catalogue entries are pinned, either named exactly in the question or taken from the recent outcomes.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CATALOGUE, isCatalogueCode, type CatalogueCode } from './catalogue.ts';

export * from './catalogue.ts';

export interface ManualSection {
  id: string;
  title: string;
  text: string;
}
export interface HelpError {
  code: CatalogueCode;
  text: string;
}
export const OUTCOMES = ['succeeded', 'blocked', 'asked', 'failed'] as const;
export interface RecentOutcome {
  turn: 'last' | 'previous' | 'earlier';
  outcome: (typeof OUTCOMES)[number];
  codes: CatalogueCode[];
}

/** `## id: Title` starts a section; its text runs to the next one. */
export function parseManual(md: string): ManualSection[] {
  return md.replace(/\r\n/g, '\n').split(/^## /m).slice(1).flatMap((part) => {
    const m = /^([a-z0-9-]+): (.+)\n([\s\S]*)$/.exec(part);
    return m ? [{ id: m[1]!, title: m[2]!.trim(), text: m[3]!.trim() }] : [];
  });
}

let manual: ManualSection[] | undefined;
export const loadManual = (): ManualSection[] => (manual ??= parseManual(readFileSync(join(import.meta.dirname, '..', '..', '..', 'docs', 'user-manual.md'), 'utf8')));

const STOP = new Set('a an and are as at be by can do does for from get how i if in is it me my of on or so the this that to what when where which who why will with you your'.split(' '));
const stem = (w: string): string => {
  if (w.length <= 4) return w;
  const s = w.replace(/(?<!s)e?s$/, '');
  return s.replace(/(?:ing|ed|al)$/, '').replace(/e$/, '');
};
// Handles ($contact_1, $amt_2) carry no meaning for the search.
const words = (s: string): string[] => (s.toLowerCase().replace(/\$[a-z]+_\d+/g, ' ').match(/[a-z0-9]+/g) ?? []).filter((w) => !STOP.has(w)).map(stem);

/** BM25 over the manual's sections (title counted twice), best `k` with any match. */
export function searchManual(question: string, sections: readonly ManualSection[] = loadManual(), k = 3): ManualSection[] {
  const docs = sections.map((s) => words(`${s.id.replace(/-/g, ' ')} ${s.title} ${s.title} ${s.text}`));
  const avg = docs.reduce((n, d) => n + d.length, 0) / (docs.length || 1);
  const terms = [...new Set(words(question))];
  const scored = docs.map((d, i) => {
    const score = terms.reduce((sum, t) => {
      const tf = d.filter((w) => w === t).length;
      if (!tf) return sum;
      const df = docs.filter((x) => x.includes(t)).length;
      return sum + Math.log(1 + (docs.length - df + 0.5) / (df + 0.5)) * (tf * 2.2) / (tf + 1.2 * (0.25 + 0.75 * d.length / avg));
    }, 0);
    return { s: sections[i]!, score };
  });
  return scored.filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, k).map((x) => x.s);
}

const CODE_TOKEN = /\b(?:R\d+|[A-Z0-9]+(?:_[A-Z0-9]+)+)\b/gi;
const MAX_ERRORS = 8;

/** A question about a failure or a code. Only then do the recent outcomes count: "how do I send ETH?" is not about them. */
const ABOUT_FAILURE = /\b(?:why|wrong|fail\w*|block\w*|stop\w*|refus\w*|denied|error\w*|reject\w*|problem|happened)\b/i;

/**
 * The manual sections, catalogue entries and recent outcomes for one help question. The catalogue texts join the
 * manual search, so "why did it stop?" after an R5 finds the approvals section. With nothing found, the first section.
 */
export function retrieve(question: string, recent: readonly RecentOutcome[], sections: readonly ManualSection[] = loadManual()): { sections: ManualSection[]; errors: HelpError[]; recent: RecentOutcome[] } {
  const named = (question.match(CODE_TOKEN) ?? []).map((t) => t.toUpperCase()).filter(isCatalogueCode);
  const used = named.length || ABOUT_FAILURE.test(question) || isAboutPending(question.toLowerCase()) ? [...recent] : [];
  const codes = [...new Set([...named, ...used.flatMap((r) => r.codes)])].slice(0, MAX_ERRORS);
  const errors = codes.map((code) => ({ code, text: CATALOGUE[code].text }));
  const found = searchManual([question, ...errors.map((e) => e.text)].join(' '), sections);
  return { sections: found.length || codes.length ? found : sections.slice(0, 1), errors, recent: used };
}

const TURNS = ['last', 'previous', 'earlier'] as const;

/**
 * The recent outcomes as help may see them: at most three, newest first, and only enum values. Any code that is not a
 * catalogue code is dropped, so an address, an amount or a model's text can never reach the help model through here.
 */
export function parseRecent(x: unknown): RecentOutcome[] {
  if (!Array.isArray(x)) return [];
  return x.slice(0, TURNS.length).flatMap((r: { outcome?: unknown; codes?: unknown } | null, i) => {
    const outcome = OUTCOMES.find((o) => o === r?.outcome);
    if (!outcome) return [];
    const codes = Array.isArray(r?.codes) ? [...new Set(r.codes.filter(isCatalogueCode))] : [];
    return [{ turn: TURNS[i]!, outcome, codes }];
  });
}

/** How a help question starts (the backup route), and the replies that ask about an open clarifying question. */
export const QUESTION_CUES = ['what', 'how', 'why', 'where', 'can i', 'help'] as const;
const QUESTION_CUE = new RegExp(`^(?:${QUESTION_CUES.join('|')})\\b`, 'i');
const ABOUT_PENDING = new Set([
  'why', 'why are you asking', 'why are you asking me that', 'why is it asking', 'why is it asking me that', 'why do you ask', 'why do you need that',
  'why is that', 'what does that mean', 'what do you mean', 'what is this', 'what is that', 'help',
]);

/** "why?" while a question is open: help answers it and the question stays open. `folded`: the text after foldForCheck. */
export const isAboutPending = (folded: string): boolean => ABOUT_PENDING.has(folded.trim().replace(/[\s?!.]+$/, '').replace(/\s+/g, ' '));

/**
 * The backup route (pipeline.ts): a message that is a help question even if the planner did not say so. Either it has
 * no handles and reads as a question, or the whole message is one catalogue code ("R5", "p2_payee_unlabelled").
 */
/** The whole message is one catalogue code ("R5", "p2_payee_unlabelled"): help answers it before any planner runs. */
export const isCodeQuestion = (text: string): boolean => isCatalogueCode(text.trim().toUpperCase());

export function isHelpQuestion(text: string, handles: number): boolean {
  const t = text.trim();
  return isCodeQuestion(t) || (handles === 0 && (QUESTION_CUE.test(t) || t.endsWith('?')));
}
