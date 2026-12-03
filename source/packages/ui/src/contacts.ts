/**
 * The user's address book for the chat UI: a local JSON file, one list per chain id, and the checks a contact must pass
 * before it is saved.
 *
 * File: $ACL_CONTACTS, else ~/.acl/contacts.json, owner-only (0600 in a 0700 directory), like the settings file.
 *
 * Why the checks matter. A saved contact is trusted: "send 5 USDC to Alice" resolves Alice from this file, and policy
 * treats an address-book recipient better than a typed or pasted one (R3, R11). So the book is a laundering target
 * (ADDRESS_BOOK_LAUNDERING in invariants.ts): get an attacker's address saved once, and every later payment to that name
 * looks routine. Hence:
 *   - an address that was pasted into the save (Contacts form or /save) is saved as ADDRESS_BOOK like a typed one, after
 *     a warning that asks the user to check it: saving is the user's own confirmed act (decision 2026-12-03). A contact
 *     saved as ADDRESS_BOOK_FROM_EXTERNAL before that keeps the label for good: renaming does not change it;
 *   - an address that resembles a saved one (address poisoning, the lookalike rule) and an address already saved under
 *     another name are reported before the user confirms;
 *   - a name that looks like a saved name (homoglyphs, one-letter changes) is refused, so "Al1ce" cannot sit next to
 *     "Alice";
 *   - a name that reads as an address, an ENS name, a number or a token symbol is refused, because the sanitiser would
 *     then turn ordinary words of a request into this contact.
 *
 * The book is one array per process that is changed in place. The sanitiser, the resolver and the stubs all hold that
 * same array and read it on every request, so a contact saved while a conversation runs is used from the next message.
 */
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { editDistance, findLookalike, normaliseHost, skeleton, type KnownAddress } from '@acl/lookalike';
import type { ContactEntry } from '@acl/sanitizer';
import { getAddress, isAddress, zeroAddress } from 'viem';
import { z } from 'zod';
import { NAME_MAX, nameProblem, type NameProblemCode } from './contact-name.ts';

export { NAME_MAX };

export type Provenance = ContactEntry['provenance'];

/**
 * Words of a request that must never be a contact name or a part of one: units and common token symbols. A part
 * counts because the sanitiser reads _ as a space, so "Eth_to" would take "eth to" out of "send 1 eth to Bob".
 */
const RESERVED = ['eth', 'ether', 'wei', 'gwei', 'usdc', 'usdt', 'dai', 'weth', 'me', 'myself', 'self'];

export const Contact = z.strictObject({
  contact_id: z.string().regex(/^[a-z0-9-]{1,40}$/),
  label: z.string().min(1).max(NAME_MAX),
  address: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  provenance: z.enum(['ADDRESS_BOOK', 'ADDRESS_BOOK_FROM_EXTERNAL']),
  /** The vendor's site or email domain. An invoice that uses it (or a look-alike) but pays another address is blocked (P5). */
  domain: z.string().max(253).optional(),
  added_at: z.iso.datetime(),
});
export type Contact = z.infer<typeof Contact>;

export const ContactsFile = z.strictObject({
  version: z.literal('CB.v1'),
  /** Keyed by chain id ("31337", "11155111"). A key with an empty list means the user emptied it: no reseeding. */
  chains: z.record(z.string().regex(/^\d+$/), z.array(Contact)),
});
export type ContactsFile = z.infer<typeof ContactsFile>;

export const contactsPath = (env: Readonly<Record<string, string | undefined>> = process.env) => env.ACL_CONTACTS || join(homedir(), '.acl', 'contacts.json');

/**
 * The stable codes and their general messages; the name-rule codes (NAME_EMPTY, NAME_SPACES, ...) carry nameProblem's
 * message. A refusal of a name may say more (the character that is not allowed, the contact it clashes with); it never
 * repeats more of what the user typed than that one character.
 */
export const CONTACT_ERRORS = {
  NAME_ADDRESS_LIKE: 'A name cannot look like an address or a hex string.',
  NAME_RESERVED: 'That word is used in requests (a token or unit name), so it cannot be a contact name.',
  NAME_TAKEN: 'Another contact already has that name.',
  NAME_LOOKALIKE: 'That name looks too much like an existing contact. Pick a clearly different name.',
  ADDRESS_FORMAT: 'That is not an address: it must be 0x followed by 40 hex characters.',
  ADDRESS_CHECKSUM: 'The address has a capitalisation (checksum) error, so a character may be wrong. Copy it again from the source.',
  ADDRESS_ZERO: 'The zero address burns funds and cannot be a contact.',
  ADDRESS_OWN: 'That is your own account, not a contact.',
  DOMAIN_FORMAT: 'A domain is a site name such as acme.com, without https://, a path or an email name.',
  NOT_FOUND: 'No such contact.',
} as const;
export type ContactError = keyof typeof CONTACT_ERRORS | NameProblemCode;

export class ContactRefused extends Error {
  readonly code: ContactError;
  constructor(code: keyof typeof CONTACT_ERRORS);
  constructor(code: ContactError, message: string);
  constructor(code: ContactError, message?: string) {
    super(message ?? CONTACT_ERRORS[code as keyof typeof CONTACT_ERRORS]);
    this.code = code;
  }
}

export interface SaveWarning {
  code: 'DUPLICATE_ADDRESS' | 'LOOKALIKE_ADDRESS' | 'FROM_EXTERNAL';
  message: string;
}

export interface SavePreview {
  label: string;
  /** EIP-55 checksummed. */
  address: string;
  /** The checksummed address in groups of four, for reading it against the source. */
  groups: string[];
  provenance: Provenance;
  /** Normalised (lowercase, no "www."), when one was given. */
  domain?: string;
  warnings: SaveWarning[];
}

const lettersOnly = (s: string) => s.replace(/[\p{N}]/gu, '');
/** A word that reads as a piece of hex: six or more hex characters with a digit in them ("a1b2c3"), or ten or more. */
const hexLooking = (w: string) => /^[0-9a-f]+$/i.test(w) && ((w.length >= 6 && /\d/.test(w)) || w.length >= 10);

/** Trims and checks a name on its own. Returns the name to store. */
export function checkName(raw: string): string {
  // NFC so a refused accented letter is quoted as one character, not a letter and a combining mark.
  const name = raw.normalize('NFC').trim();
  const problem = nameProblem(name);
  if (problem) throw new ContactRefused(problem.code, problem.message);
  if (/0x[0-9a-f]/i.test(name) || name.split('_').some(hexLooking)) throw new ContactRefused('NAME_ADDRESS_LIKE');
  const word = name.toLowerCase().split('_').find((w) => RESERVED.includes(w));
  if (word) throw new ContactRefused('NAME_RESERVED', `'${word}' is a word used in requests (a token, a unit or "me"), so it cannot be part of a contact name.`);
  return name;
}

/**
 * Whether `name` would be confused with `other`. Same skeleton (accents, Cyrillic letters, 0/o, 1/l, rn/m) is always a
 * look-alike; one edit apart is too, for names of five or more characters, unless the two differ only in digits
 * ("Team_1" and "Team_2" are meant to be told apart by the number).
 */
export function namesLookAlike(name: string, other: string): boolean {
  const a = skeleton(name);
  const b = skeleton(other);
  if (a === b) return true;
  if (Math.min(name.length, other.length) < 5) return false;
  if (lettersOnly(name).toLowerCase() === lettersOnly(other).toLowerCase()) return false;
  return editDistance(a, b) <= 1;
}

/** Checks the address string strictly: format, then EIP-55 checksum when it is mixed case. Returns it checksummed. */
export function checkAddress(raw: string): string {
  const a = raw.trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) throw new ContactRefused('ADDRESS_FORMAT');
  // viem's getAddress does not check the checksum (strict: false); isAddress with strict does.
  if (!isAddress(a, { strict: true })) throw new ContactRefused('ADDRESS_CHECKSUM');
  const checksummed = getAddress(a);
  if (checksummed === zeroAddress) throw new ContactRefused('ADDRESS_ZERO');
  return checksummed;
}

/** A bare host name ("acme.com", "billing.acme.co.uk"). Returns it normalised; empty input means no domain. */
export function checkDomainName(raw: string): string | undefined {
  const d = raw.trim();
  if (!d) return undefined;
  if (/[\s/:@?#]/.test(d)) throw new ContactRefused('DOMAIN_FORMAT');
  const host = normaliseHost(d);
  if (!host || !/^[\p{L}\p{N}.-]+$/u.test(host) || !/\.\p{L}{2,}$/u.test(host)) throw new ContactRefused('DOMAIN_FORMAT');
  return host;
}

export interface Renamed {
  from: string;
  to: string;
}

/**
 * Renames the names of one list that fail a name check (made before the rules existed): spaces become _, other
 * characters go, a name that does not start with a letter gets c_, and a clash with another name gets _2, _3, ...
 * A result that still fails a name check (a reserved word, hex, a look-alike: "e.t.h" is "eth") becomes contact_2, ...,
 * never eth_2: an _ matches a space, and "eth 2" is request text.
 */
function migrateNames(list: Contact[]): Renamed[] {
  const ok = (n: string) => {
    try {
      return checkName(n) === n;
    } catch {
      return false;
    }
  };
  const bad = list.filter((c) => !ok(c.label));
  const kept = list.filter((c) => !bad.includes(c)).map((c) => c.label);
  const taken = (n: string) => kept.some((k) => k.toLowerCase() === n.toLowerCase());
  const fits = (n: string) => ok(n) && !kept.some((k) => k.toLowerCase() === n.toLowerCase() || namesLookAlike(n, k));
  return bad.map((c) => {
    let base = c.label.normalize('NFC').trim().replace(/\s+/g, '_').replace(/[^A-Za-z0-9_]/g, '');
    base = (!base ? 'contact' : /^[A-Za-z]/.test(base) ? base : `c_${base}`).slice(0, NAME_MAX);
    let to = base;
    for (let n = 2; taken(to); n++) to = `${base.slice(0, NAME_MAX - String(n).length - 1)}_${n}`;
    for (let n = 2; !fits(to); n++) to = `contact_${n}`;
    kept.push(to);
    const from = c.label;
    c.label = to;
    return { from, to };
  });
}

export const addressGroups =(address: string): string[] => ['0x', ...(address.slice(2).match(/.{4}/g) ?? [])];

export interface ContactBookOptions {
  path: string;
  chainId: number;
  /** Contacts to start with when the file has no list for this chain (the Anvil demo's Alice and Bob). */
  seed?: ReadonlyArray<Pick<Contact, 'contact_id' | 'label' | 'address'>>;
  /** The user's own accounts: never saved as a contact, and checked for look-alikes. Read on every call. */
  ownAddresses?: () => readonly string[];
  now?: () => Date;
}

export class ContactBook {
  /**
   * The live list for this chain. Hand this exact array to the sanitiser, the resolver and the stubs; it is changed in
   * place, never replaced.
   */
  readonly entries: Array<ContactEntry & { domain?: string }> = [];
  readonly #opts: ContactBookOptions;
  #file: ContactsFile;
  #meta = new Map<string, string>();
  #renamed: Renamed[] = [];

  constructor(opts: ContactBookOptions) {
    this.#opts = opts;
    this.#file = readContacts(opts.path);
    this.#renamed = Object.values(this.#file.chains).flatMap(migrateNames);
    for (const r of this.#renamed) console.log(`[contacts] renamed contact '${r.from}' → '${r.to}'`);
    if (this.#renamed.length) writeContacts(opts.path, this.#file);
    const key = String(opts.chainId);
    const stored = this.#file.chains[key];
    const now = (opts.now?.() ?? new Date()).toISOString();
    const list: Contact[] = stored ?? (opts.seed ?? []).map((s) => ({ ...s, address: getAddress(s.address), provenance: 'ADDRESS_BOOK' as const, added_at: now }));
    for (const c of list) this.#push(c);
  }

  get chainId(): number {
    return this.#opts.chainId;
  }

  list(): Contact[] {
    return this.entries.map((e) => ({ ...e, added_at: this.#meta.get(e.contact_id) ?? '' }));
  }

  /** The renames made when the book was loaded, once: the next call returns none. */
  takeRenamed(): Renamed[] {
    const r = this.#renamed;
    this.#renamed = [];
    return r;
  }

  find(label: string): ContactEntry | undefined {
    const l = label.normalize('NFC').trim().toLowerCase();
    return this.entries.find((e) => e.label.toLowerCase() === l);
  }

  /** Every check without saving. Throws ContactRefused; warnings are for the user to read before confirming. */
  preview(input: { label: string; address: string; pasted: boolean; domain?: string }): SavePreview {
    const label = this.#checkLabel(input.label);
    const address = checkAddress(input.address);
    const domain = checkDomainName(input.domain ?? '');
    const own = this.#opts.ownAddresses?.() ?? [];
    if (own.some((a) => a.toLowerCase() === address.toLowerCase())) throw new ContactRefused('ADDRESS_OWN');
    // Saving is the user's own confirmed act, and nobody types 42 hex characters: a pasted address is saved as
    // ADDRESS_BOOK too, after the FROM_EXTERNAL warning below asks the user to check it (decision 2026-12-03).
    const provenance: Provenance = 'ADDRESS_BOOK';
    const warnings: SaveWarning[] = [];
    const same = this.entries.filter((e) => e.address.toLowerCase() === address.toLowerCase());
    if (same.length) warnings.push({ code: 'DUPLICATE_ADDRESS', message: `This address is already saved as ${same.map((e) => e.label).join(', ')}.` });
    const known: KnownAddress[] = [...this.entries.map((e) => ({ address: e.address, label: e.label })), ...own.map((a) => ({ address: a, label: 'your own account' }))];
    const twin = findLookalike(address, known);
    if (twin) {
      warnings.push({
        code: 'LOOKALIKE_ADDRESS',
        message: `This address starts and ends like ${twin.label ?? 'a saved address'} but is a different address. Address-poisoning scams send you a look-alike so you copy it by mistake. Save it only if you checked every character with the person.`,
      });
    }
    if (input.pasted) {
      warnings.push({ code: 'FROM_EXTERNAL', message: 'The address was pasted. Check it with the person before saving: once saved, payments to this contact are treated like any contact of yours, and can be signed automatically inside a session permission.' });
    }
    return { label, address, groups: addressGroups(address), provenance, ...(domain ? { domain } : {}), warnings };
  }

  /** Saves after the user confirmed the preview. Runs every check again. */
  add(input: { label: string; address: string; pasted: boolean; domain?: string }): Contact {
    const p = this.preview(input);
    const contact: Contact = { contact_id: newContactId(), label: p.label, address: p.address, provenance: p.provenance, ...(p.domain ? { domain: p.domain } : {}), added_at: this.#now() };
    this.#push(contact);
    this.#persist();
    return contact;
  }

  /** A new name only. The address and its provenance never change: a pasted contact stays marked as pasted. */
  rename(contact_id: string, label: string): Contact {
    const e = this.entries.find((x) => x.contact_id === contact_id);
    if (!e) throw new ContactRefused('NOT_FOUND');
    e.label = this.#checkLabel(label, contact_id);
    this.#persist();
    return { ...e, added_at: this.#meta.get(contact_id) ?? '' };
  }

  remove(contact_id: string): void {
    const i = this.entries.findIndex((x) => x.contact_id === contact_id);
    if (i < 0) throw new ContactRefused('NOT_FOUND');
    this.entries.splice(i, 1);
    this.#meta.delete(contact_id);
    this.#persist();
  }

  #checkLabel(raw: string, except?: string): string {
    const label = checkName(raw);
    const others = this.entries.filter((e) => e.contact_id !== except);
    const same = others.find((e) => e.label.toLowerCase() === label.toLowerCase());
    if (same) throw new ContactRefused('NAME_TAKEN', `A contact named ${same.label} already exists.`);
    const like = others.find((e) => namesLookAlike(label, e.label));
    if (like) throw new ContactRefused('NAME_LOOKALIKE', `That name looks too much like your contact ${like.label}. Pick a clearly different name.`);
    return label;
  }

  #push(c: Contact): void {
    this.entries.push({ contact_id: c.contact_id, label: c.label, address: c.address, provenance: c.provenance, ...(c.domain ? { domain: c.domain } : {}) });
    this.#meta.set(c.contact_id, c.added_at);
  }

  #now(): string {
    return (this.#opts.now?.() ?? new Date()).toISOString();
  }

  #persist(): void {
    this.#file = { ...this.#file, chains: { ...this.#file.chains, [String(this.#opts.chainId)]: this.list() } };
    writeContacts(this.#opts.path, this.#file);
  }
}

const newContactId = () => `c-${randomUUID().slice(0, 8)}`;

/** The file, or an empty book when there is none. A file that does not parse is an error, never silently replaced. */
export function readContacts(path: string): ContactsFile {
  if (!existsSync(path)) return { version: 'CB.v1', chains: {} };
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error(`The contacts file ${path} is not valid JSON. Fix it or move it away; it was not changed.`);
  }
  const r = ContactsFile.safeParse(json);
  if (!r.success) throw new Error(`The contacts file ${path} is not in the expected format. Fix it or move it away; it was not changed.`);
  return r.data;
}

/** Writes owner-only, through a temporary file and a rename, so a crash never leaves half a book. */
export function writeContacts(path: string, file: ContactsFile): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(ContactsFile.parse(file), null, 2)}\n`, { mode: 0o600 });
  // writeFileSync's mode only applies to a new file; chmod covers a leftover temp file.
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

// ---- HTTP routes (behind the launch-token check in startApiServer) ------------------------------------------------

const Label = z.string().max(200);
const SaveBody = z.strictObject({ label: Label, address: z.string().max(200), pasted: z.boolean(), confirm: z.boolean(), domain: z.string().max(300).optional() });
const RenameBody = z.strictObject({ contact_id: z.string().max(64), label: Label });
const DeleteBody = z.strictObject({ contact_id: z.string().max(64) });

type Reply = { status: number; body: unknown };

/**
 * /api/contacts/list | save | rename | delete. `save` with confirm:false returns the preview (checksummed address,
 * groups, warnings) and changes nothing; confirm:true saves. Changes are refused with 409 while a request runs, so a
 * running request never sees its book change under it. Returns null for any other path.
 *
 * Nothing here logs a body. `list` also returns, once, the contacts renamed when the book was loaded (those renames,
 * old and new name, are also logged to the server console at load).
 */
export function contactRoutes(book: ContactBook, isBusy: () => boolean) {
  const parse = <T>(schema: z.ZodType<T>, body: string): T | null => {
    try {
      const r = schema.safeParse(JSON.parse(body));
      return r.success ? r.data : null;
    } catch {
      return null;
    }
  };
  const bad: Reply = { status: 400, body: { error: 'bad_request' } };
  const refused = (e: unknown): Reply => {
    if (e instanceof ContactRefused) return { status: 422, body: { error: e.code, message: e.message } };
    throw e;
  };
  const listing = () => ({ chain_id: book.chainId, contacts: book.list() });

  return (path: string, body: string): Reply | null => {
    if (!path.startsWith('/api/contacts/')) return null;
    const route = path.slice('/api/contacts/'.length);
    if (route === 'list') return { status: 200, body: { ...listing(), renamed: book.takeRenamed() } };
    if (route !== 'save' && route !== 'rename' && route !== 'delete') return { status: 404, body: { error: 'not_found' } };
    if (isBusy()) return { status: 409, body: { error: 'busy_or_wrong_state' } };
    try {
      if (route === 'save') {
        const input = parse(SaveBody, body);
        if (!input) return bad;
        if (!input.confirm) return { status: 200, body: { preview: book.preview(input) } };
        const contact = book.add(input);
        return { status: 200, body: { contact, ...listing() } };
      }
      if (route === 'rename') {
        const input = parse(RenameBody, body);
        if (!input) return bad;
        const contact = book.rename(input.contact_id, input.label);
        return { status: 200, body: { contact, ...listing() } };
      }
      const input = parse(DeleteBody, body);
      if (!input) return bad;
      book.remove(input.contact_id);
      return { status: 200, body: listing() };
    } catch (e) {
      return refused(e);
    }
  };
}
