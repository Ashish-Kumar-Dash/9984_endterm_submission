import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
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
  it('saves a pasted address as ADDRESS_BOOK_FROM_EXTERNAL and a typed one as ADDRESS_BOOK', () => {
    const book = new ContactBook({ path: tmp(), chainId: 1 });
    expect(book.add({ label: 'Carol', address: CAROL, pasted: false }).provenance).toBe('ADDRESS_BOOK');
    expect(book.add({ label: 'Dave', address: DAVE, pasted: true }).provenance).toBe('ADDRESS_BOOK_FROM_EXTERNAL');
    expect(book.entries.map((e) => e.provenance)).toEqual(['ADDRESS_BOOK', 'ADDRESS_BOOK_FROM_EXTERNAL']);
  });

  it('keeps the pasted mark through a rename and a reload', () => {
    const path = tmp();
    const book = new ContactBook({ path, chainId: 1 });
    const d = book.add({ label: 'Dave', address: DAVE, pasted: true });
    expect(book.rename(d.contact_id, 'David').provenance).toBe('ADDRESS_BOOK_FROM_EXTERNAL');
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
    ['', 'NAME_EMPTY'],
    ['a'.repeat(33), 'NAME_TOO_LONG'],
    ['one two three four five', 'NAME_TOO_LONG'],
    ['Alice!', 'NAME_CHARS'],
    ['<b>Bob</b>', 'NAME_CHARS'],
    ['12345', 'NAME_NO_LETTER'],
    ['0xAlice', 'NAME_ADDRESS_LIKE'],
    ['a1b2c3d4', 'NAME_ADDRESS_LIKE'],
    ['deadbeefcafe', 'NAME_ADDRESS_LIKE'],
    ['vitalik.eth', 'NAME_ADDRESS_LIKE'],
    ['USDC', 'NAME_RESERVED'],
    ['eth', 'NAME_RESERVED'],
  ])('refuses %j (%s)', (name, code) => {
    expect(refusal(() => checkName(name))).toBe(code);
  });

  it('accepts ordinary names and tidies spaces', () => {
    expect(checkName('  Mary  Jane ')).toBe('Mary Jane');
    expect(checkName('Ops-team_2')).toBe('Ops-team_2');
    expect(checkName('Zoë')).toBe('Zoë');
  });

  it('refuses a name already used, in any case', () => {
    const book = new ContactBook({ path: tmp(), chainId: 31337, seed: SEED });
    expect(refusal(() => book.preview({ label: 'ALICE', address: CAROL, pasted: false }))).toBe('NAME_TAKEN');
  });

  it.each([
    ['Al1ce', 'homoglyph digit'],
    [String.fromCodePoint(0x410) + 'lice', 'Cyrillic A'],
    ['Alise', 'one letter changed'],
    ['Alicee', 'one letter added'],
  ])('refuses %j next to Alice (%s)', (name) => {
    const book = new ContactBook({ path: tmp(), chainId: 31337, seed: SEED });
    expect(refusal(() => book.preview({ label: name, address: CAROL, pasted: false }))).toBe('NAME_LOOKALIKE');
  });

  it('tells apart short names and names that differ only by a number', () => {
    expect(namesLookAlike('Bob', 'Rob')).toBe(false);
    expect(namesLookAlike('Team 1', 'Team 2')).toBe(false);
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
    expect(refusal(() => book.preview({ label: 'Me too', address: CAROL, pasted: false }))).toBe('ADDRESS_OWN');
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
    const p = book.preview({ label: 'Carol work', address: CAROL_TWIN, pasted: true });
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

  it('answers a refusal with a fixed code and message, never the refused value', () => {
    const { route } = setup();
    const secret = 'abandon ability able about above absent';
    const r = post(route, 'save', { label: secret, address: CAROL, pasted: false, confirm: false });
    expect(r?.status).toBe(422);
    expect(r?.body).toEqual({ error: 'NAME_TOO_LONG', message: CONTACT_ERRORS.NAME_TOO_LONG });
    expect(JSON.stringify(r?.body)).not.toContain('abandon');
  });

  it('rejects malformed bodies and leaves other paths to the server', () => {
    const { route } = setup();
    expect(post(route, 'save', { label: 'Carol' })?.status).toBe(400);
    expect(post(route, 'nope', {})?.status).toBe(404);
    expect(route('/api/session', '{}')).toBeNull();
  });
});

describe('contact order', () => {
  it('lists contacts A to Z, ignoring case, with numbers in order', async () => {
    const { byName } = await import('../app/contacts-api.ts');
    const c = (label: string) => ({ label }) as Parameters<typeof byName>[0][number];
    expect(byName([c('shivam 10'), c('bob'), c('Alice'), c('Shivam 2'), c('carol')]).map((x) => x.label)).toEqual(['Alice', 'bob', 'carol', 'Shivam 2', 'shivam 10']);
  });
});
