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

/** Input types that are a key typed by the user (a paste, a drop or an IME commit never swap the space). */
const TYPED = new Set(['insertText', 'insertLineBreak']);

/**
 * The text after the next edit, given the name's trailing space at index `at`: when that edit only types a space or
 * punctuation right after it, the space goes and the typed character takes its place. Any other edit, a pasted
 * character included, is left as it is: replacing the space with pasted text would mark the edit around the name pasted.
 */
export function dropAutoSpace(prev: string, next: string, at: number, inputType: string | undefined): string {
  const typedAfter = TYPED.has(inputType ?? '') && prev.length === at + 1 && prev[at] === ' ' && next.length === prev.length + 1 && next.startsWith(prev);
  return typedAfter && JOINS.test(next[at + 1]!) ? `${prev.slice(0, at)}${next[at + 1]}` : next;
}
