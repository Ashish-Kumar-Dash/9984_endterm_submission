/**
 * Chat commands: /save, /contacts, /forget, /help. They run in the page and on /api/contacts/*, never through
 * /api/submit, so a command never reaches the sanitiser's log, the audit log or a model.
 *
 * Parsing is strict on purpose. Someone may type a secret after a command ("/save my wallet abandon ability able ..."),
 * so anything that is not exactly the expected shape is refused with a fixed message that does not repeat the input.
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
  | { kind: 'refused'; reason: RefusalReason };

export type RefusalReason = 'SAVE_USAGE' | 'FORGET_USAGE' | 'CONTACTS_USAGE' | 'HELP_USAGE' | 'UNKNOWN';

/** Fixed texts: none of them contains anything the user typed. */
export const REFUSALS: Record<RefusalReason, string> = {
  SAVE_USAGE: 'Not saved. Use exactly: /save <name> <address>, for example /save Alice 0x1234…abcd. A name is up to 32 letters, digits, spaces and . _ - (at most 4 words). What you typed was not stored or shown.',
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

const NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,31}$/u;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const MAX_WORDS = 4;

/** True when the message is a command and must stay in the page. Leading spaces do not hide the slash. */
export function isCommand(segments: readonly CommandSegment[]): boolean {
  return segments.map((s) => s.text).join('').trimStart().startsWith('/');
}

const validName = (s: string) => NAME.test(s) && s.split(' ').length <= MAX_WORDS && !s.endsWith(' ');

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
      return validName(rest) ? { kind: 'forget', label: rest } : { kind: 'refused', reason: 'FORGET_USAGE' };
    case 'save': {
      const m = /^(.+) (\S+)$/.exec(rest);
      const label = m?.[1];
      const address = m?.[2];
      if (!label || !address || !validName(label) || !ADDRESS.test(address)) return { kind: 'refused', reason: 'SAVE_USAGE' };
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
