import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ADDR } from '@acl/interfaces';
import { CONTACT_ERRORS, ContactBook, ContactRefused, checkAddress, checkName, contactRoutes, contactsPath, namesLookAlike, readContacts } from '../src/contacts.ts';

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'contacts-'));
  dirs.push(d);
  return join(d, 'sub', 'contacts.json');
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const SEED = [{ contact_id: 'alice', label: 'Alice', address: ADDR.alice }, { contact_id: 'bob', label: 'Bob', address: ADDR.vendor }];
// Hardhat/Anvil test accounts 3 and 4, and a look-alike of account 3 (same first 4 and last 4 hex characters).
const CAROL = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';
const DAVE = '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65';
const CAROL_TWIN = `0x90f7${'0'.repeat(32)}b906`;

const refusal = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    if (e instanceof ContactRefused) return e.code;
    throw e;
  }
  return null;
};

describe('contacts file', () => {
  it('round-trips through the file, per chain, owner-only', () => {
    const path = tmp();
    const a = new ContactBook({ path, chainId: 31337, seed: SEED });
    a.add({ label: 'Carol', address: CAROL, pasted: false });
    const b = new ContactBook({ path, chainId: 31337, seed: SEED });
    expect(b.list().map((c) => [c.label, c.address, c.provenance])).toEqual([
      ['Alice', ADDR.alice, 'ADDRESS_BOOK'],
      ['Bob', ADDR.vendor, 'ADDRESS_BOOK'],
      ['Carol', CAROL, 'ADDRESS_BOOK'],
    ]);
    // Another chain has its own list: Sepolia starts empty and does not see Anvil's contacts.
    expect(new ContactBook({ path, chainId: 11155111 }).list()).toEqual([]);
    expect(readContacts(path).version).toBe('CB.v1');
  });

  it.skipIf(process.platform === 'win32')('writes the file 0600 in a 0700 directory', () => {
    const path = tmp();
    new ContactBook({ path, chainId: 31337 }).add({ label: 'Carol', address: CAROL, pasted: false });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(path, '..')).mode & 0o777).toBe(0o700);
  });

  it('seeds Alice and Bob only when the chain has no list, and never after the user emptied it', () => {
    const path = tmp();
    const a = new ContactBook({ path, chainId: 31337, seed: SEED });
    for (const c of a.list()) a.remove(c.contact_id);
    expect(new ContactBook({ path, chainId: 31337, seed: SEED }).list()).toEqual([]);
  });

  it('refuses to start on a broken file and leaves it as it was', () => {
    const path = tmp();
    new ContactBook({ path, chainId: 1 }).add({ label: 'Carol', address: CAROL, pasted: false });
    writeFileSync(path, '{"version":"CB.v1","chains":{"1":[{"label":1}]}}');
    expect(() => new ContactBook({ path, chainId: 1 })).toThrow(/not in the expected format/);
    expect(readFileSync(path, 'utf8')).toContain('"label":1');
  });

  it('defaults to ~/.acl/contacts.json and honours ACL_CONTACTS', () => {
    expect(contactsPath({ ACL_CONTACTS: '/x/c.json' })).toBe('/x/c.json');
    expect(contactsPath({})).toMatch(/\.acl[\\/]contacts\.json$/);
  });
});

describe('provenance (address-book laundering)', () => {
  // Saving a contact (Contacts form or /save) is the user's own confirmed act, and nobody types 42 hex characters, so a
  // pasted address is saved as ADDRESS_BOOK; the preview still asks the user to check it first (decision 2026-12-03).
  it('saves a pasted address as ADDRESS_BOOK, like a typed one, after a check-it warning', () => {
    const book = new ContactBook({ path: tmp(), chainId: 1 });
    expect(book.preview({ label: 'Dave', address: DAVE, pasted: true }).warnings.map((w) => w.code)).toEqual(['FROM_EXTERNAL']);
    expect(book.preview({ label: 'Dave', address: DAVE, pasted: false }).warnings).toEqual([]);
    expect(book.add({ label: 'Carol', address: CAROL, pasted: false }).provenance).toBe('ADDRESS_BOOK');
    expect(book.add({ label: 'Dave', address: DAVE, pasted: true }).provenance).toBe('ADDRESS_BOOK');
    expect(book.entries.map((e) => e.provenance)).toEqual(['ADDRESS_BOOK', 'ADDRESS_BOOK']);
  });

  it('keeps the pasted mark of a contact saved before that change through a rename and a reload', () => {
    const path = tmp();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ version: 'CB.v1', chains: { '1': [{ contact_id: 'd', label: 'Dave', address: DAVE, provenance: 'ADDRESS_BOOK_FROM_EXTERNAL', added_at: '2026-01-01T00:00:00.000Z' }] } }));
    const book = new ContactBook({ path, chainId: 1 });
    expect(book.rename('d', 'David').provenance).toBe('ADDRESS_BOOK_FROM_EXTERNAL');
    expect(new ContactBook({ path, chainId: 1 }).find('david')?.provenance).toBe('ADDRESS_BOOK_FROM_EXTERNAL');
  });

  it('changes the live array in place, so a conversation holding it sees the change', () => {
    const book = new ContactBook({ path: tmp(), chainId: 1 });
    const held = book.entries;
    const c = book.add({ label: 'Carol', address: CAROL, pasted: false });
    expect(held.map((e) => e.label)).toEqual(['Carol']);
    book.remove(c.contact_id);
    expect(held).toEqual([]);
  });
});

describe('names', () => {
  it.each([
    ['', 'NAME_EMPTY', 'Give the contact a name.'],
    ['a'.repeat(33), 'NAME_TOO_LONG', 'A name can be at most 32 characters.'],
    ['Mary Jane', 'NAME_SPACES', 'A name cannot contain spaces; use _ instead (John_Doe).'],
    ['Alice!', 'NAME_CHARS', "Invalid character '!' in the name."],
    ['Ops-team', 'NAME_CHARS', "Invalid character '-' in the name."],
    [String.fromCodePoint(0x430) + 'lice', 'NAME_CHARS', `Invalid character '${String.fromCodePoint(0x430)}' (U+0430) in the name.`],
    ['Zoë', 'NAME_CHARS', "Invalid character 'ë' (U+00EB) in the name."],
    ['2pac', 'NAME_START', 'A name must start with a letter, not a digit.'],
    ['_bob', 'NAME_START', "A name must start with a letter, not '_'."],
    ['my0xAlice', 'NAME_ADDRESS_LIKE', CONTACT_ERRORS.NAME_ADDRESS_LIKE],
    ['a1b2c3d4', 'NAME_ADDRESS_LIKE', CONTACT_ERRORS.NAME_ADDRESS_LIKE],
    ['Ops_deadbeefcafe', 'NAME_ADDRESS_LIKE', CONTACT_ERRORS.NAME_ADDRESS_LIKE],
    ['USDC', 'NAME_RESERVED', "'usdc' is a word used in requests"],
    ['Eth_to', 'NAME_RESERVED', "'eth' is a word used in requests (a token, a unit or \"me\"), so it cannot be part of a contact name."],
    ['Ask_ME', 'NAME_RESERVED', "'me' is a word used in requests"],
  ])('refuses %j (%s)', (name, code, message) => {
    expect(refusal(() => checkName(name))).toBe(code);
    expect(() => checkName(name)).toThrow(message);
  });

  it('accepts letter-first ASCII names', () => {
    expect(checkName('  Mary_Jane ')).toBe('Mary_Jane');
    expect(checkName('Ops_team_2')).toBe('Ops_team_2');
    expect(checkName('z'.repeat(32))).toBe('z'.repeat(32));
  });

  it('refuses a name already used, in any case, naming the contact', () => {
    const book = new ContactBook({ path: tmp(), chainId: 31337, seed: SEED });
    expect(refusal(() => book.preview({ label: 'ALICE', address: CAROL, pasted: false }))).toBe('NAME_TAKEN');
    expect(() => book.rename('bob', 'alice')).toThrow('A contact named Alice already exists.');
  });

  it.each([
    ['Al1ce', 'homoglyph digit'],
    ['Alise', 'one letter changed'],
    ['Alicee', 'one letter added'],
  ])('refuses %j next to Alice (%s)', (name) => {
    const book = new ContactBook({ path: tmp(), chainId: 31337, seed: SEED });
    expect(refusal(() => book.preview({ label: name, address: CAROL, pasted: false }))).toBe('NAME_LOOKALIKE');
  });

  it('tells apart short names and names that differ only by a number', () => {
    expect(namesLookAlike('Bob', 'Rob')).toBe(false);
    expect(namesLookAlike('Team_1', 'Team_2')).toBe(false);
    expect(namesLookAlike('Alice', 'Carol')).toBe(false);
  });

  it('checks a rename too, but not against the contact itself', () => {
    const book = new ContactBook({ path: tmp(), chainId: 31337, seed: SEED });
    expect(refusal(() => book.rename('bob', 'Al1ce'))).toBe('NAME_LOOKALIKE');
    expect(book.rename('alice', 'alice').label).toBe('alice');
  });
});

describe('addresses', () => {
  it('refuses a bad checksum, a malformed address and the zero address', () => {
    const badChecksum = CAROL.replace('F79bf6EB', 'f79bf6EB');
    expect(refusal(() => checkAddress(badChecksum))).toBe('ADDRESS_CHECKSUM');
    expect(refusal(() => checkAddress('0x1234'))).toBe('ADDRESS_FORMAT');
    expect(refusal(() => checkAddress('0x0000000000000000000000000000000000000000'))).toBe('ADDRESS_ZERO');
  });

  it('accepts all-lowercase and returns the checksummed form, grouped for reading', () => {
    const book = new ContactBook({ path: tmp(), chainId: 1 });
    const p = book.preview({ label: 'Carol', address: CAROL.toLowerCase(), pasted: false });
    expect(p.address).toBe(CAROL);
    expect(p.groups).toEqual(['0x', '90F7', '9bf6', 'EB2c', '4f87', '0365', 'E785', '982E', '1f10', '1E93', 'b906']);
  });

  it('refuses the user\'s own account', () => {
    const book = new ContactBook({ path: tmp(), chainId: 1, ownAddresses: () => [CAROL] });
    expect(refusal(() => book.preview({ label: 'Mine', address: CAROL, pasted: false }))).toBe('ADDRESS_OWN');
  });

  it('warns when the address is already saved under another name', () => {
    const book = new ContactBook({ path: tmp(), chainId: 31337, seed: SEED });
    const p = book.preview({ label: 'Carol', address: ADDR.alice, pasted: false });
    expect(p.warnings.map((w) => w.code)).toEqual(['DUPLICATE_ADDRESS']);
    expect(p.warnings[0]!.message).toContain('Alice');
  });

  it('warns about an address that looks like a saved one (address poisoning)', () => {
    const book = new ContactBook({ path: tmp(), chainId: 1 });
    book.add({ label: 'Carol', address: CAROL, pasted: false });
    const p = book.preview({ label: 'Carol_work', address: CAROL_TWIN, pasted: true });
    expect(p.warnings.map((w) => w.code)).toEqual(['LOOKALIKE_ADDRESS', 'FROM_EXTERNAL']);
    expect(p.warnings[0]!.message).toContain('Carol');
  });
});

describe('vendor domain', () => {
  it('stores the domain normalised, hands it to the live array, and keeps it through a reload', () => {
    const path = tmp();
    const book = new ContactBook({ path, chainId: 1 });
    book.add({ label: 'Acme', address: CAROL, pasted: false, domain: ' WWW.AcmeCo.com ' });
    expect(book.entries[0]).toMatchObject({ label: 'Acme', domain: 'acmeco.com' });
    expect(new ContactBook({ path, chainId: 1 }).entries[0]!.domain).toBe('acmeco.com');
  });

  it('is optional, and refuses a URL, an email or a word', () => {
    const book = new ContactBook({ path: tmp(), chainId: 1 });
    expect(book.preview({ label: 'Acme', address: CAROL, pasted: false, domain: '' }).domain).toBeUndefined();
    for (const bad of ['https://acmeco.com', 'acmeco.com/pay', 'billing@acmeco.com', 'acmeco', 'acme co.com', 'acmeco.123']) {
      expect(refusal(() => book.preview({ label: 'Acme', address: CAROL, pasted: false, domain: bad })), bad).toBe('DOMAIN_FORMAT');
    }
  });
});

describe('/api/contacts routes', () => {
  const setup = (busy = false) => {
    const book = new ContactBook({ path: tmp(), chainId: 31337, seed: SEED });
    return { book, route: contactRoutes(book, () => busy) };
  };
  const post = (route: ReturnType<typeof contactRoutes>, path: string, body: unknown) => route(`/api/contacts/${path}`, JSON.stringify(body));

  it('previews without saving, then saves on confirm', () => {
    const { book, route } = setup();
    const preview = post(route, 'save', { label: 'Carol', address: CAROL, pasted: false, confirm: false });
    expect(preview?.status).toBe(200);
    expect(book.entries).toHaveLength(2);
    const saved = post(route, 'save', { label: 'Carol', address: CAROL, pasted: false, confirm: true });
    expect(saved?.status).toBe(200);
    expect(book.find('carol')?.address).toBe(CAROL);
  });

  it('refuses changes with 409 while a request runs, but still lists', () => {
    const { book, route } = setup(true);
    expect(post(route, 'save', { label: 'Carol', address: CAROL, pasted: false, confirm: true })?.status).toBe(409);
    expect(post(route, 'delete', { contact_id: 'alice' })?.status).toBe(409);
    expect(post(route, 'rename', { contact_id: 'alice', label: 'Al' })?.status).toBe(409);
    expect(post(route, 'list', {})?.status).toBe(200);
    expect(book.entries).toHaveLength(2);
  });

  it('answers a refusal with its code and specific message, never the refused value', () => {
    const { route } = setup();
    const secret = 'abandon ability able about above absent';
    const r = post(route, 'save', { label: secret, address: CAROL, pasted: false, confirm: false });
    expect(r?.status).toBe(422);
    expect(r?.body).toEqual({ error: 'NAME_SPACES', message: 'A name cannot contain spaces; use _ instead (John_Doe).' });
    expect(JSON.stringify(r?.body)).not.toContain('abandon');
    expect(post(route, 'save', { label: '2pac', address: CAROL, pasted: false, confirm: false })?.body).toEqual({ error: 'NAME_START', message: 'A name must start with a letter, not a digit.' });
  });

  it('rejects malformed bodies and leaves other paths to the server', () => {
    const { route } = setup();
    expect(post(route, 'save', { label: 'Carol' })?.status).toBe(400);
    expect(post(route, 'nope', {})?.status).toBe(404);
    expect(route('/api/session', '{}')).toBeNull();
  });
});

describe('migrating names made before the name rule', () => {
  const old = (contact_id: string, label: string) => ({ contact_id, label, address: CAROL, provenance: 'ADDRESS_BOOK_FROM_EXTERNAL' as const, domain: 'acme.com', added_at: '2026-01-01T00:00:00.000Z' });
  const write = (path: string, chains: Record<string, unknown[]>) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ version: 'CB.v1', chains }));
  };

  it('renames bad names once, keeps everything else, persists, and reports the renames once', () => {
    const path = tmp();
    const long = 'Z'.repeat(31);
    write(path, {
      '1': [old('a', 'John  Doe'), old('b', 'john_doe'), old('c', 'Zoë.K'), old('d', '2pac'), old('e', '!!!'), old('f', 'John Doe!'), old('g', long), old('h', `${long}.`)],
      '5': [old('i', 'Mary Jane')],
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const book = new ContactBook({ path, chainId: 1 });
    expect(book.list().map((c) => c.label)).toEqual(['John_Doe_2', 'john_doe', 'ZoK', 'c_2pac', 'contact', 'John_Doe_3', long, `${'Z'.repeat(30)}_2`]);
    expect(book.list()[0]).toEqual(old('a', 'John_Doe_2'));
    expect(log).toHaveBeenCalledWith("[contacts] renamed contact 'John  Doe' → 'John_Doe_2'");
    expect(readContacts(path).chains['5']![0]!.label).toBe('Mary_Jane');

    const route = contactRoutes(book, () => false);
    const renamed = () => (route('/api/contacts/list', '{}')?.body as { renamed: unknown[] }).renamed;
    expect(renamed()).toHaveLength(7);
    expect(renamed()).toEqual([]);

    // Loaded again: nothing left to rename, so the file is not rewritten.
    const before = readFileSync(path, 'utf8');
    log.mockClear();
    expect(new ContactBook({ path, chainId: 1 }).takeRenamed()).toEqual([]);
    expect(log).not.toHaveBeenCalled();
    expect(readFileSync(path, 'utf8')).toBe(before);
    log.mockRestore();
  });

  it('falls back to contact_N when the cleaned name would fail a name check', () => {
    const path = tmp();
    write(path, { '1': [old('a', 'Me.'), old('b', 'e.t.h'), old('c', 'a1-b2-c3'), old('d', 'Alice.'), old('e', 'Alicee'), old('f', 'Me too'), old('g', 'Eth_to'), old('h', 'Me_2')] });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const labels = new ContactBook({ path, chainId: 1 }).list().map((c) => c.label);
    log.mockRestore();
    expect(labels).toEqual(['contact_2', 'contact_3', 'contact_4', 'contact_5', 'Alicee', 'contact_6', 'contact_7', 'contact_8']);
    for (const l of labels.filter((x) => x !== 'Alicee')) expect(() => checkName(l)).not.toThrow();
  });

  it('leaves a file with only valid names untouched', () => {
    const path = tmp();
    write(path, { '1': [old('a', 'Carol')] });
    const before = readFileSync(path, 'utf8');
    new ContactBook({ path, chainId: 1 });
    expect(readFileSync(path, 'utf8')).toBe(before);
  });
});

describe('contact order', () => {
  it('lists contacts A to Z, ignoring case, with numbers in order', async () => {
    const { byName } = await import('../app/contacts-api.ts');
    const c = (label: string) => ({ label }) as Parameters<typeof byName>[0][number];
    expect(byName([c('shivam 10'), c('bob'), c('Alice'), c('Shivam 2'), c('carol')]).map((x) => x.label)).toEqual(['Alice', 'bob', 'carol', 'Shivam 2', 'shivam 10']);
  });
});
