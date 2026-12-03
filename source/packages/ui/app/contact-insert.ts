/**
 * A contact's name going into the message box (Contacts → Use). The name is followed by a space, so typing goes on
 * as the next word ("Alice right now", not "Aliceright now"); a space or punctuation typed straight after takes that
 * space's place, so there is never a double space or a space before a comma.
 */

/** What Tab fills into an empty box, and what an empty box gets around a contact's name; the user adds the rest. */
export const SAMPLE = 'send 0.001 ETH to ';

/** Characters that replace the space after an inserted name instead of following it. */
const JOINS = /[\s.,!?;:)]/;

/** The box's text with the name added: the sample around it in an empty box, otherwise after a space; a space after. */
export function withName(text: string, name: string): string {
  const head = text === '' ? SAMPLE : /\s$/.test(text) ? text : `${text} `;
  return `${head}${name} `;
}

/**
 * The text after the next edit, given the name's trailing space at index `at`: when that edit adds one space or
 * punctuation character right after it, however it arrived (a key, a paste, an IME commit or autocomplete), the space
 * goes and the character takes its place. The edit keeps its own provenance: a pasted comma stays pasted, and the word
 * rule (provenance.ts `effectiveMask`) does not spread a trailing pasted comma onto the typed name before it.
 */
export function dropAutoSpace(prev: string, next: string, at: number, _inputType?: string): string {
  const addedAfter = prev.length === at + 1 && prev[at] === ' ' && next.length === prev.length + 1 && next.startsWith(prev);
  return addedAfter && JOINS.test(next[at + 1]!) ? `${prev.slice(0, at)}${next[at + 1]}` : next;
}
