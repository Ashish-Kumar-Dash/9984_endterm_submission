/** The character rule for a contact name. Pure: the page (commands, Contacts tab) and the server (contacts.ts) share it. */

export const NAME_MAX = 32;

export type NameProblemCode = 'NAME_EMPTY' | 'NAME_SPACES' | 'NAME_CHARS' | 'NAME_START' | 'NAME_TOO_LONG';

/** A non-ASCII character also shows its code point: the Cyrillic letter U+0430 looks exactly like a Latin 'a'. */
const showChar = (ch: string) => (/^[!-~]$/.test(ch) ? `'${ch}'` : `'${ch}' (U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')})`);

/** An ASCII letter first, then ASCII letters, digits and _. Returns the first problem, or null. */
export function nameProblem(name: string): { code: NameProblemCode; message: string } | null {
  if (!name) return { code: 'NAME_EMPTY', message: 'Give the contact a name.' };
  if (/\s/.test(name)) return { code: 'NAME_SPACES', message: 'A name cannot contain spaces; use _ instead (John_Doe).' };
  const bad = [...name].find((ch) => !/[A-Za-z0-9_]/.test(ch));
  if (bad) return { code: 'NAME_CHARS', message: `Invalid character ${showChar(bad)} in the name. Use only A-Z, a-z, 0-9 and _.` };
  if (!/^[A-Za-z]/.test(name)) return { code: 'NAME_START', message: `A name must start with a letter, not ${name[0] === '_' ? "'_'" : 'a digit'}.` };
  if (name.length > NAME_MAX) return { code: 'NAME_TOO_LONG', message: `A name can be at most ${NAME_MAX} characters.` };
  return null;
}
