/**
 * Chat commands: /save, /contacts, /forget, /help. They run in the page and on /api/contacts/*, never through
 * /api/submit, so a command never reaches the sanitiser's log, the audit log or a model.
 *
 * Parsing is strict on purpose. Someone may type a secret after a command ("/save my wallet abandon ability able ..."),
 * so anything that is not exactly the expected shape is refused with a fixed message that does not repeat the input
 * (a refused name is told what is wrong with it, quoting at most the one character that is not allowed).
 * The parse result carries the input only when it passed: a name of the allowed characters and length, and one address.
 *
 * Pure: no DOM, no fetch. The server checks the name and address again (contacts.ts); this only decides the shape.
 */

export interface CommandSegment {
  text: string;
  pasted: boolean;
}

export type Command =
  | { kind: 'help' }
  | { kind: 'contacts' }
  | { kind: 'save'; label: string; address: string; pasted: boolean }
  | { kind: 'forget'; label: string }
  | { kind: 'refused'; reason: RefusalReason; detail?: string };

export type RefusalReason = 'SAVE_USAGE' | 'FORGET_USAGE' | 'CONTACTS_USAGE' | 'HELP_USAGE' | 'UNKNOWN';

/** Fixed texts: none of them contains anything the user typed. */
export const REFUSALS: Record<RefusalReason, string> = {
  SAVE_USAGE: 'Not saved. Use exactly: /save <name> <address>, for example /save Alice 0x1234…abcd. A name starts with a letter and has up to 32 letters (A-Z), digits and _. What you typed was not stored or shown.',
  FORGET_USAGE: 'Use exactly: /forget <name>. What you typed was not stored or shown.',
  CONTACTS_USAGE: '/contacts takes nothing after it.',
  HELP_USAGE: '/help takes nothing after it.',
  UNKNOWN: 'That is not a command I know. What you typed was not sent anywhere.',
};

export const HELP: ReadonlyArray<[string, string]> = [
  ['/save <name> <address>', 'Save a contact. Type the address yourself if you can: a pasted address is saved as "pasted" and payments to it ask you to check it again.'],
  ['/contacts', 'List your saved contacts.'],
  ['/forget <name>', 'Delete a contact (asks first).'],
  ['/help', 'Show this list.'],
];

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
export const NAME_MAX = 32;

export type NameProblemCode = 'NAME_EMPTY' | 'NAME_SPACES' | 'NAME_CHARS' | 'NAME_START' | 'NAME_TOO_LONG';

/** A non-ASCII character also shows its code point: a Cyrillic 'а' looks exactly like a Latin 'a'. */
const showChar = (ch: string) => (/^[!-~]$/.test(ch) ? `'${ch}'` : `'${ch}' (U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')})`);

/**
 * The character rule for a contact name, shared by the page and the server (src/contacts.ts): an ASCII letter first,
 * then ASCII letters, digits and _. Returns the first problem, or null.
 */
export function nameProblem(name: string): { code: NameProblemCode; message: string } | null {
  if (!name) return { code: 'NAME_EMPTY', message: 'Give the contact a name.' };
  if (/\s/.test(name)) return { code: 'NAME_SPACES', message: 'A name cannot contain spaces; use _ instead (John_Doe).' };
  const bad = [...name].find((ch) => !/[A-Za-z0-9_]/.test(ch));
  if (bad) return { code: 'NAME_CHARS', message: `Invalid character ${showChar(bad)} in the name. Use only A-Z, a-z, 0-9 and _.` };
  if (!/^[A-Za-z]/.test(name)) return { code: 'NAME_START', message: `A name must start with a letter, not ${name[0] === '_' ? "'_'" : 'a digit'}.` };
  if (name.length > NAME_MAX) return { code: 'NAME_TOO_LONG', message: `A name can be at most ${NAME_MAX} characters.` };
  return null;
}

/** True when the message is a command and must stay in the page. Leading spaces do not hide the slash. */
export function isCommand(segments: readonly CommandSegment[]): boolean {
  return segments.map((s) => s.text).join('').trimStart().startsWith('/');
}

export function parseCommand(segments: readonly CommandSegment[]): Command {
  const text = segments.map((s) => s.text).join('');
  const lead = text.length - text.trimStart().length;
  const body = text.trim();
  const head = /^\/([a-z]+)(?=\s|$)/i.exec(body);
  if (!head) return { kind: 'refused', reason: 'UNKNOWN' };
  const name = head[1]!.toLowerCase();
  const rest = body.slice(head[0].length).trim().replace(/\s+/g, ' ');

  switch (name) {
    case 'help':
      return rest ? { kind: 'refused', reason: 'HELP_USAGE' } : { kind: 'help' };
    case 'contacts':
      return rest ? { kind: 'refused', reason: 'CONTACTS_USAGE' } : { kind: 'contacts' };
    case 'forget':
      return !nameProblem(rest) ? { kind: 'forget', label: rest } : { kind: 'refused', reason: 'FORGET_USAGE' };
    case 'save': {
      const m = /^(.+) (\S+)$/.exec(rest);
      const label = m?.[1];
      const address = m?.[2];
      if (!label || !address || !ADDRESS.test(address)) return { kind: 'refused', reason: 'SAVE_USAGE' };
      const problem = nameProblem(label);
      if (problem) return { kind: 'refused', reason: 'SAVE_USAGE', detail: problem.message };
      // The address is the last thing in the message; find which segments it came from.
      const end = lead + body.length;
      const start = end - address.length;
      return { kind: 'save', label, address, pasted: pastedIn(segments, start, end) };
    }
    default:
      return { kind: 'refused', reason: 'UNKNOWN' };
  }
}

/** Whether any character in [start, end) of the joined text came from a pasted segment. Part-pasted counts as pasted. */
export function pastedIn(segments: readonly CommandSegment[], start: number, end: number): boolean {
  let at = 0;
  for (const s of segments) {
    const from = at;
    at += s.text.length;
    if (s.pasted && from < end && at > start) return true;
  }
  return false;
}
