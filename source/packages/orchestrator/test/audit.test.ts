import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3-multiple-ciphers';
import { afterEach, describe, expect, it } from 'vitest';
import { fixtures } from '@acl/interfaces';
import { GENESIS_HASH, SecretRegistry } from '../src/audit.ts';
import { AuditLog, ledgerMarkdown, type AuditLogOptions } from '../src/audit-store.ts';
import { RequestFlow } from '../src/machine.ts';

const KEY = 'ab'.repeat(32);
/** Obviously fake, registered as a canary. */
const CANARY = `0x${'fa4e'.repeat(16)}`;

const dirs: string[] = [];
const open: AuditLog[] = [];
function dbPath() {
  const d = mkdtempSync(join(tmpdir(), 'audit-'));
  dirs.push(d);
  return join(d, 'audit.db');
}
function makeLog(opts: Partial<AuditLogOptions> = {}) {
  const log = new AuditLog({ path: dbPath(), keyHex: KEY, ...opts });
  open.push(log);
  return log;
}
/** Direct access with the triggers dropped, to act as an attacker who edits the file. */
function raw(path: string) {
  const db = new Database(path);
  db.pragma(`cipher='sqlcipher'`);
  db.pragma('legacy=4');
  db.pragma(`key="x'${KEY}'"`);
  return db;
}
const event = (n: number) => ({ request_id: 'req-1', event: 'resolved', data: { n } });

afterEach(() => {
  for (const l of open.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('encrypted storage', () => {
  it('stores nothing readable on disk, and a wrong key cannot open it', () => {
    const path = dbPath();
    const log = new AuditLog({ path, keyHex: KEY });
    log.append({ request_id: 'req-1', event: 'resolved', data: { note: 'PLAINTEXT_MARKER' } });
    log.close();
    expect(readFileSync(path).includes('PLAINTEXT_MARKER')).toBe(false);
    expect(() => new AuditLog({ path, keyHex: 'cd'.repeat(32) })).toThrow();
  });

  it('rejects a malformed key instead of placing it in a pragma', () => {
    expect(() => new AuditLog({ path: dbPath(), keyHex: `x'; DROP TABLE audit; --` })).toThrow(/64 hex/);
  });

  it('keeps the chain across a reopen', () => {
    const path = dbPath();
    let log = new AuditLog({ path, keyHex: KEY });
    log.append(event(1));
    const head = log.head();
    log.close();
    log = new AuditLog({ path, keyHex: KEY });
    open.push(log);
    log.append(event(2));
    expect(log.verify()).toMatchObject({ ok: true, rows: 2 });
    expect(log.head()).not.toBe(head);
  });
});

describe('hash chain', () => {
  it('verifies an untouched log and starts from zero', () => {
    const log = makeLog();
    expect(log.head()).toBe(GENESIS_HASH);
    for (const n of [1, 2, 3]) log.append(event(n));
    expect(log.verify()).toEqual({ ok: true, rows: 3, head: log.head() });
  });

  it('the table refuses UPDATE and DELETE', () => {
    const path = dbPath();
    const log = new AuditLog({ path, keyHex: KEY });
    log.append(event(1));
    log.close();
    const db = raw(path);
    expect(() => db.exec(`UPDATE audit SET body = 'x'`)).toThrow(/append-only/);
    expect(() => db.exec('DELETE FROM audit')).toThrow(/append-only/);
    db.close();
  });

  it.each([
    ['an edited row', `UPDATE audit SET body = replace(body, '"n":2', '"n":9') WHERE seq = 2`, 2],
    ['a removed middle row', 'DELETE FROM audit WHERE seq = 2', 3],
    ['a removed first row', 'DELETE FROM audit WHERE seq = 1', 2],
    ['an edited prev_hash', `UPDATE audit SET prev_hash = '0x00' WHERE seq = 2`, 2],
    // ledger() and eventsAfter() select by these columns, and prune() by ts, so they must match the hashed body.
    ['an edited event column', `UPDATE audit SET event = 'crash' WHERE seq = 2`, 2],
    ['an edited request_id column', `UPDATE audit SET request_id = 'req-2' WHERE seq = 2`, 2],
    ['an edited ts column', `UPDATE audit SET ts = '2000-01-01T00:00:00.000Z' WHERE seq = 2`, 2],
  ])('detects %s, even with the triggers removed', (_, sql, badSeq) => {
    const path = dbPath();
    let log = new AuditLog({ path, keyHex: KEY });
    for (const n of [1, 2, 3]) log.append(event(n));
    log.close();
    const db = raw(path);
    db.exec('DROP TRIGGER audit_no_update; DROP TRIGGER audit_no_delete');
    db.exec(sql);
    db.close();
    log = new AuditLog({ path, keyHex: KEY });
    open.push(log);
    expect(log.verify()).toMatchObject({ ok: false, bad_seq: badSeq });
  });

  it('a recorded head catches rows cut from the end', () => {
    const path = dbPath();
    let log = new AuditLog({ path, keyHex: KEY });
    for (const n of [1, 2]) log.append(event(n));
    const head = log.head();
    log.close();
    const db = raw(path);
    db.exec('DROP TRIGGER audit_no_delete; DELETE FROM audit WHERE seq = 2');
    db.close();
    log = new AuditLog({ path, keyHex: KEY });
    open.push(log);
    expect(log.verify().ok).toBe(true);
    expect(log.verify(head)).toMatchObject({ ok: false, reason: expect.stringMatching(/head/) });
  });

  it('retention removes old rows and the rest still verifies; the trigger comes back', () => {
    let t = new Date('2026-01-01T00:00:00Z');
    const path = dbPath();
    const log = new AuditLog({ path, keyHex: KEY, now: () => t });
    log.append(event(1));
    t = new Date('2026-02-01T00:00:00Z');
    log.append(event(2));
    expect(log.prune(new Date('2026-01-15T00:00:00Z'))).toBe(1);
    expect(log.verify()).toMatchObject({ ok: true, rows: 1 });
    log.append(event(3));
    expect(log.verify()).toMatchObject({ ok: true, rows: 2 });
    expect(log.prune(new Date('2026-01-15T00:00:00Z'))).toBe(0);
    log.close();
    const db = raw(path);
    expect(() => db.exec('DELETE FROM audit')).toThrow(/append-only/);
    db.close();
  });

  it('refuses events outside the §5.13 list', () => {
    expect(() => makeLog().append({ request_id: 'r', event: 'made.up', data: {} })).toThrow();
  });
});

describe('redaction at write time', () => {
  const body = (log: AuditLog) => [...log.exportJsonl()].join('\n');

  it.each([
    ['as registered', CANARY],
    ['without 0x', CANARY.slice(2)],
    ['upper case', CANARY.toUpperCase().replace('0X', '0x')],
  ])('removes a registered secret %s, at any depth', (_, form) => {
    const registry = new SecretRegistry();
    registry.add(CANARY, 'canary');
    const log = makeLog({ registry });
    log.append({ request_id: 'req-1', event: 'resolved', data: { a: { b: [`key=${form} end`] }, [form]: 1 } });
    const out = body(log);
    expect(out.toLowerCase()).not.toContain(CANARY.slice(2));
    expect(out).toContain('[REDACTED:canary]');
  });

  it('never stores raw text unless the user opted in', () => {
    const data = { text: 'my private words', nested: { prompt: 'more private words' } };
    const plain = makeLog();
    plain.append({ request_id: 'r', event: 'sanitised', data });
    expect(body(plain)).not.toContain('private words');
    const opted = makeLog({ keepRawText: true });
    opted.append({ request_id: 'r', event: 'sanitised', data });
    expect(body(opted)).toContain('my private words');
  });

  it('runs the shared detector over every string', () => {
    const log = makeLog({ detector: (s) => s.replace('seedword', '[REDACTED:bip39]') });
    log.append({ request_id: 'r', event: 'sanitised', data: { x: 'a seedword here' } });
    expect(body(log)).toContain('[REDACTED:bip39]');
  });

  it('crash text goes through the same redaction', () => {
    const registry = new SecretRegistry();
    registry.add(CANARY, 'canary');
    expect(makeLog({ registry }).crashText(new Error(`boom ${CANARY}`))).not.toContain(CANARY);
  });
});

describe('runtime honeytoken', () => {
  const token = (path: string) => {
    const db = raw(path);
    const { value } = db.prepare(`SELECT value FROM meta WHERE key = 'honeytoken'`).get() as { value: string };
    db.close();
    return value;
  };
  function withToken(onAlert: AuditLogOptions['onAlert'] = () => {}) {
    const path = dbPath();
    new AuditLog({ path, keyHex: KEY }).close();
    const value = token(path);
    const log = new AuditLog({ path, keyHex: KEY, onAlert });
    open.push(log);
    return { log, value };
  }

  it('is random per install and stable across reopens', () => {
    const a = withToken();
    const b = withToken();
    expect(a.value).toMatch(/^0x[0-9a-f]{64}$/);
    expect(a.value).not.toBe(b.value);
  });

  it('a leak into a log line is redacted and raises one alert', () => {
    const alerts: unknown[] = [];
    const { log, value } = withToken((a) => alerts.push(a));
    log.append({ request_id: 'req-1', event: 'resolved', data: { dump: `row=${value}` } });
    const lines = [...log.exportJsonl()].join('\n');
    expect(lines).not.toContain(value.slice(2));
    expect(lines).toContain('alert.honeytoken');
    expect(alerts).toEqual([{ source: 'log', request_id: 'req-1' }]);
    expect(log.verify().ok).toBe(true);
  });

  it('normal writes raise no alert', () => {
    const alerts: unknown[] = [];
    withToken((a) => alerts.push(a)).log.append(event(1));
    expect(alerts).toEqual([]);
  });
});

describe('ledger and tools', () => {
  function sample(path: string) {
    const log = new AuditLog({ path, keyHex: KEY });
    log.append({ request_id: 'req-1', event: 'intent.proposed', data: { action: 'TRANSFER_ERC20' } });
    log.append({ request_id: 'req-1', event: 'approved', data: { digest: '0xabc' } });
    log.append({ request_id: 'req-1', event: 'signed', data: { to: '0xdef' } });
    log.append({ request_id: 'req-1', event: 'egress', data: { dest: 'rpc', bytes: 120 } });
    log.append({ request_id: 'req-1', event: 'on_chain', data: { block: 7 } });
    log.append({ request_id: 'req-2', event: 'intent.proposed', data: { action: 'NONE' } });
    return log;
  }

  it('groups events into the four columns per request', () => {
    const path = dbPath();
    const log = sample(path);
    open.push(log);
    expect(log.ledger()).toEqual([
      { request_id: 'req-1', proposed: [{ action: 'TRANSFER_ERC20' }], authorised: [{ digest: '0xabc' }], signed: [{ to: '0xdef' }], disclosed: [{ dest: 'rpc', bytes: 120 }, { block: 7 }] },
      { request_id: 'req-2', proposed: [{ action: 'NONE' }], authorised: [], signed: [], disclosed: [] },
    ]);
    const md = ledgerMarkdown(log.ledger(), log.head());
    expect(md).toContain(log.head());
    expect(md).toContain('| request | proposed | authorised | signed | disclosed |');
  });

  it('pages the ledger for the Audit panel: newest request first, with the total', () => {
    const log = sample(dbPath());
    open.push(log);
    const page = log.recentLedger(1);
    expect(page.total).toBe(2);
    expect(page.rows).toHaveLength(1);
    expect(page.rows[0]).toMatchObject({ request_id: 'req-2', proposed: [{ action: 'NONE' }], authorised: [], signed: [], disclosed: [] });
    expect(page.rows[0]!.first_ts).toMatch(/^\d{4}-\d\d-\d\dT/);
    const all = log.recentLedger(50);
    expect(all.rows.map((r) => r.request_id)).toEqual(['req-2', 'req-1']);
    expect(all.rows[1]).toMatchObject(log.ledger()[0]!);
  });

  it('the export ends with the chain head', () => {
    const log = makeLog();
    log.append(event(1));
    const lines = [...log.exportJsonl()];
    expect(JSON.parse(lines.at(-1)!)).toEqual({ chain_head: log.head(), rows: 1 });
  });

  it('logs every state-machine step through the sink', () => {
    const log = makeLog();
    const flow = new RequestFlow('req-1', log.sink);
    flow.sanitised();
    flow.interpreted('EXECUTE');
    flow.resolved();
    flow.policyChecked(fixtures.verdictConfirm());
    const names = [...log.exportJsonl()].slice(0, -1).map((l) => (JSON.parse(l) as { event: { event: string } }).event.event);
    expect(names).toEqual(['sanitised', 'state.transition', 'resolved', 'policy.verdict']);
    expect(log.verify().ok).toBe(true);
  });

  it('the CLI verifies a good database and fails a tampered one, with the key from the environment', () => {
    const path = dbPath();
    sample(path).close();
    // fileURLToPath, not URL.pathname: pathname keeps %20 for a space, so the path would not exist.
    const cli = fileURLToPath(new URL('../src/audit-cli.ts', import.meta.url));
    const run = () => spawnSync(process.execPath, [cli, 'verify', path], { env: { ...process.env, AUDIT_DB_KEY: KEY }, encoding: 'utf8' });
    const good = run();
    expect(good.status, good.stderr).toBe(0);
    expect(JSON.parse(good.stdout)).toMatchObject({ ok: true, rows: 6 });
    const db = raw(path);
    db.exec(`DROP TRIGGER audit_no_update; UPDATE audit SET event = event, body = body || ' ' WHERE seq = 3`);
    db.close();
    expect(run().status).toBe(1);
    // Two Node start-ups that load the store (about 7 s alone); a hang guard, not a speed check.
  }, 300_000);

  it('accepts reminder lifecycle and mcp.explain_tx audit events while still rejecting unknown events', () => {
    const log = makeLog();
    for (const ev of ['reminder.proposed', 'reminder.created', 'reminder.saved', 'reminder.pay_started', 'reminder.snoozed', 'reminder.dismissed', 'mcp.explain_tx']) {
      log.append({ request_id: `req-${ev}`, event: ev, data: { ok: true } });
    }
    expect(log.verify()).toMatchObject({ ok: true, rows: 7 });
    expect(() => log.append({ request_id: 'req-bad', event: 'reminder.bogus', data: {} })).toThrow(/unknown audit event/);
  });
});
