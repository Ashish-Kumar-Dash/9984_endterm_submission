/**
 * Per-character provenance for the composer (v2.1 M3). The message is edited in one textarea, and every character
 * carries where it came from: typed by the user, or pasted (or dropped). The UI highlights pasted runs and sends the
 * message as typed/pasted segments; [1a] quarantines pasted instructions and marks pasted addresses, which policy will
 * not auto-sign (R3/R9).
 *
 * The one security rule: editing never launders a paste.
 *   - A character typed inside a pasted run (pasted on both sides) is pasted.
 *   - Typing over a selection that held any pasted character is pasted.
 *   - A word (a run without whitespace: an address, an ENS name, a number) that contains any pasted character is
 *     pasted as a whole, so retyping one character of a pasted address does not make it typed.
 *   - Anything whose source is unknown counts as pasted.
 * The server applies the same rule to addresses and ENS names on its own (sanitizer `pastedValuesAcross`): the UI is
 * not the only guard.
 *
 * Pure and DOM-free so it can be tested without a browser.
 */

/** One character per UTF-16 unit of the text: 't' typed, 'p' pasted. */
export type Mask = string;

export interface Draft {
  readonly text: string;
  readonly mask: Mask;
}

export interface Segment {
  text: string;
  pasted: boolean;
  /** Set only on pasted text the Quote button inserted (quote.ts markQuotes). Never makes text more trusted. */
  quote?: true;
}

export type Source = 'typed' | 'pasted';

export const EMPTY: Draft = { text: '', mask: '' };
/** The server's limits (packages/ui/src/server.ts): at most 40 segments, and the message is capped at 4000 characters. */
export const MAX_SEGMENTS = 40;
export const MAX_TEXT = 4000;

const TYPED_INPUT = new Set([
  'insertText',
  'insertCompositionText',
  'insertLineBreak',
  'insertParagraph',
  'insertReplacementText',
  'insertTranspose',
  'deleteContentBackward',
  'deleteContentForward',
  'deleteWordBackward',
  'deleteWordForward',
  'deleteSoftLineBackward',
  'deleteSoftLineForward',
  'deleteHardLineBackward',
  'deleteHardLineForward',
  'deleteByCut',
  'deleteContent',
  'deleteEntireSoftLine',
]);

/**
 * The source of an edit from its InputEvent.inputType. Paste, drop, yank and anything unknown (including a browser
 * undo that slipped past our own history, or a missing inputType) count as pasted.
 */
export function sourceOf(inputType: string | undefined): Source {
  return inputType !== undefined && TYPED_INPUT.has(inputType) ? 'typed' : 'pasted';
}

/**
 * Applies a change of the textarea's value to the draft. The changed range is found by diffing the old and new text;
 * `cap` bounds the common prefix so a change among repeated characters lands where the caret was (pass
 * min(selection start before the edit, caret after it)). Deleted characters take their provenance with them.
 *
 * A change among repeated characters ("aa" -> "a") has several valid alignments. If the caret was tracked wrongly,
 * the capped one could pick the wrong character, so the result is pasted wherever the capped alignment or either
 * extreme alignment says pasted: a pasted character can be moved within such a run, never lost.
 */
export function applyEdit(prev: Draft, nextText: string, source: Source, cap = Infinity): Draft {
  const at = (d: { prefix: number; suffix: number }) => alignedMask(prev, nextText, d, source);
  const masks = [at(diff(prev.text, nextText, cap)), at(diff(prev.text, nextText, Infinity)), at(diffFromEnd(prev.text, nextText))];
  let mask = '';
  for (let i = 0; i < nextText.length; i++) mask += masks.some((m) => m[i] === 'p') ? 'p' : 't';
  return { text: nextText, mask };
}

function alignedMask(prev: Draft, b: string, { prefix, suffix }: { prefix: number; suffix: number }, source: Source): Mask {
  const a = prev.text;
  const removed = prev.mask.slice(prefix, a.length - suffix);
  const before = prev.mask[prefix - 1];
  const after = prev.mask[a.length - suffix];
  const pasted = source === 'pasted' || removed.includes('p') || (before === 'p' && after === 'p');
  return prev.mask.slice(0, prefix) + (pasted ? 'p' : 't').repeat(b.length - prefix - suffix) + prev.mask.slice(a.length - suffix);
}

/** Inserts text at a selection, as a paste or a keystroke would. Used by tests and by programmatic inserts. */
export function insert(prev: Draft, start: number, end: number, text: string, source: Source): Draft {
  return applyEdit(prev, prev.text.slice(0, start) + text + prev.text.slice(end), source, start);
}

/**
 * The mask that is shown and sent: every word (a maximal run without whitespace) that holds a pasted character is
 * pasted as a whole. Whitespace keeps its own provenance.
 */
export function effectiveMask(draft: Draft): Mask {
  const out = draft.mask.split('');
  for (const m of draft.text.matchAll(/\S+/gu)) {
    const end = m.index + m[0].length;
    const mask = draft.mask.slice(m.index, end);
    if (!mask.includes('p') || trailingPunctuationOnly(m[0], mask)) continue;
    out.fill('p', m.index, end);
  }
  return out.join('');
}

/**
 * A word whose only pasted characters are punctuation at its end, after a typed stem ("Bob" typed, "," pasted): the
 * punctuation keeps its own provenance and the stem stays typed. Punctuation at the end cannot change what the stem
 * says; anywhere else it can ("1" typed, "." pasted, "5" typed reads 1.5), so the whole word is still pasted there.
 */
function trailingPunctuationOnly(word: string, mask: string): boolean {
  const stem = word.replace(/[.,!?;:)]+$/u, '').length;
  return stem > 0 && stem < word.length && !mask.slice(0, stem).includes('p');
}

/** Maximal runs of the same provenance, after the word rule. */
export function runs(draft: Draft): Segment[] {
  const mask = effectiveMask(draft);
  const out: Segment[] = [];
  for (let i = 0; i < draft.text.length; ) {
    const pasted = mask[i] === 'p';
    let j = i + 1;
    while (j < draft.text.length && (mask[j] === 'p') === pasted) j++;
    out.push({ text: draft.text.slice(i, j), pasted });
    i = j;
  }
  return out;
}

export function hasPasted(draft: Draft): boolean {
  return draft.mask.includes('p');
}

export type BuildResult =
  | { ok: true; segments: Segment[] }
  | { ok: false; reason: 'empty' | 'too_long' | 'too_many_segments'; message: string };

/**
 * The segments to send: whitespace trimmed from both ends, then the provenance runs (adjacent runs of the same kind
 * are already merged). Refuses rather than relabels when the server's limits would be exceeded.
 */
export function buildSegments(draft: Draft): BuildResult {
  const start = draft.text.length - draft.text.trimStart().length;
  const end = draft.text.trimEnd().length;
  if (end <= start) return { ok: false, reason: 'empty', message: 'Type a message first.' };
  // The word rule runs on the whole draft first, so trimming cannot change which words count as pasted.
  const mask = effectiveMask(draft).slice(start, end);
  const trimmed = { text: draft.text.slice(start, end), mask };
  if (trimmed.text.length > MAX_TEXT) {
    return { ok: false, reason: 'too_long', message: `Message is too long (${trimmed.text.length} of ${MAX_TEXT} characters).` };
  }
  const segments = runs(trimmed);
  if (segments.length > MAX_SEGMENTS) {
    return {
      ok: false,
      reason: 'too_many_segments',
      message: `The message switches between typed and pasted text ${segments.length - 1} times; the limit is ${MAX_SEGMENTS - 1}. Join or remove some pasted parts and try again.`,
    };
  }
  return { ok: true, segments };
}

/** A draft and the selection to restore with it. */
export interface Snapshot extends Draft {
  readonly selStart: number;
  readonly selEnd: number;
}

/**
 * Undo/redo of text and provenance together, so undoing an edit brings back the provenance it had. The browser's own
 * undo is not used: it restores text only, and a controlled textarea loses it anyway.
 */
export interface History {
  readonly past: readonly Snapshot[];
  readonly future: readonly Snapshot[];
  /** Consecutive typed characters in one word are one undo step. */
  readonly typing: boolean;
}

export const NO_HISTORY: History = { past: [], future: [], typing: false };
const MAX_HISTORY = 200;

/**
 * Records the state before an edit. A run of typed inserts without whitespace coalesces into one step; a paste, a
 * delete, or whitespace starts a new one. Any new edit clears redo.
 */
export function record(h: History, before: Snapshot, edit: { source: Source; insertedText: string; deleted: boolean }): History {
  const typing = edit.source === 'typed' && !edit.deleted && edit.insertedText.length > 0 && !/\s/.test(edit.insertedText);
  if (typing && h.typing && h.past.length > 0) return { past: h.past, future: [], typing };
  return { past: [...h.past, before].slice(-MAX_HISTORY), future: [], typing };
}

export function undo(h: History, current: Snapshot): { history: History; snapshot: Snapshot } | null {
  const snapshot = h.past.at(-1);
  if (!snapshot) return null;
  return { history: { past: h.past.slice(0, -1), future: [...h.future, current], typing: false }, snapshot };
}

export function redo(h: History, current: Snapshot): { history: History; snapshot: Snapshot } | null {
  const snapshot = h.future.at(-1);
  if (!snapshot) return null;
  return { history: { past: [...h.past, current], future: h.future.slice(0, -1), typing: false }, snapshot };
}

/** What changed between two texts, for `record`: the inserted text and whether anything was deleted. */
export function describeEdit(prevText: string, nextText: string, cap = Infinity): { insertedText: string; deleted: boolean } {
  const { prefix, suffix } = diff(prevText, nextText, cap);
  return { insertedText: nextText.slice(prefix, nextText.length - suffix), deleted: prevText.length - suffix > prefix };
}

/** Common prefix (at most `cap`) and common suffix of two texts; the change is what lies between them. */
function diff(a: string, b: string, cap: number): { prefix: number; suffix: number } {
  const limit = Math.max(0, Math.min(cap, a.length, b.length));
  let prefix = 0;
  while (prefix < limit && a.charCodeAt(prefix) === b.charCodeAt(prefix)) prefix++;
  let suffix = 0;
  const room = Math.min(a.length, b.length) - prefix;
  while (suffix < room && a.charCodeAt(a.length - 1 - suffix) === b.charCodeAt(b.length - 1 - suffix)) suffix++;
  return { prefix, suffix };
}

/** The other extreme: the longest common suffix first, then the prefix in what is left. */
function diffFromEnd(a: string, b: string): { prefix: number; suffix: number } {
  const short = Math.min(a.length, b.length);
  let suffix = 0;
  while (suffix < short && a.charCodeAt(a.length - 1 - suffix) === b.charCodeAt(b.length - 1 - suffix)) suffix++;
  let prefix = 0;
  while (prefix < short - suffix && a.charCodeAt(prefix) === b.charCodeAt(prefix)) prefix++;
  return { prefix, suffix };
}
