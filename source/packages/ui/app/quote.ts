import { applyEdit, type Draft } from './provenance.ts';

/** Longest selection that can be quoted; the message box caps the whole message at 4000 characters (provenance.ts). */
export const MAX_QUOTE = 1000;

/**
 * "> " before every line of the selection, with a newline after, so the user types their question below it.
 * Returns null for a selection with no visible text.
 */
export function quoteText(selection: string): string | null {
  const text = selection.replace(/\r\n?/g, '\n').trim();
  if (text === '') return null;
  const capped = text.length > MAX_QUOTE ? `${text.slice(0, MAX_QUOTE).trimEnd()}…` : text;
  return `${capped.split('\n').map((l) => `> ${l.trimEnd()}`).join('\n')}\n`;
}

/**
 * Adds a quote to the message box, after anything already there (on its own line), never in place of it.
 * The quote is marked pasted: an assistant message can carry outside data (token names, contact labels, invoice text),
 * so it is untrusted like any paste. It takes the same sanitiser and planner path as typed text; instructions in it
 * are not followed, and an address in it needs confirmation.
 */
export function addQuote(prev: Draft, quote: string): Draft {
  const sep = prev.text === '' || prev.text.endsWith('\n') ? '' : '\n';
  return applyEdit(prev, `${prev.text}${sep}${quote}`, 'pasted', prev.text.length);
}

/**
 * Marks the pasted segments the Quote button put in the box (`quote: true`), so the pipeline can tell a quote from
 * other pasted text without guessing from "> " lines. A segment counts only when it is pasted and its text lies inside
 * one of `quotes` (the texts addQuote inserted since the last send). Text typed or pasted with a leading ">" is not a
 * quote. The marker adds no trust: a quoted segment stays pasted.
 */
export function markQuotes<S extends { text: string; pasted: boolean }>(segments: readonly S[], quotes: readonly string[]): (S & { quote?: true })[] {
  return segments.map((s) => {
    const body = s.text.trim();
    return s.pasted && body !== '' && quotes.some((q) => q.includes(body)) ? { ...s, quote: true as const } : s;
  });
}

type SelectionLike = Pick<Selection, 'isCollapsed' | 'rangeCount' | 'anchorNode' | 'focusNode' | 'toString'>;

/**
 * The text selected inside one assistant reply, or null. Both ends of the selection must sit in the same element
 * marked `data-quotable`, so a selection in a user message, or one running across messages, offers no Quote.
 */
export function quotableSelection(sel: SelectionLike | null): { text: string; host: Element } | null {
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const hostOf = (n: Node | null): Element | null => {
    const el = !n ? null : n.nodeType === 1 ? (n as Element) : n.parentElement;
    return el?.closest('[data-quotable]') ?? null;
  };
  const a = hostOf(sel.anchorNode);
  if (!a || a !== hostOf(sel.focusNode)) return null;
  const text = sel.toString();
  return text.trim() === '' ? null : { text, host: a };
}
