import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AuditLog } from '@acl/orchestrator';
import { defaultProtector } from '@acl/signer';
import { auditKeyPathFor, readAuditKey } from '../src/audit-key.ts';

/**
 * `pnpm audit:log` (scripts/audit-log.ts): the user reads their own audit log with nothing to extract by hand. The key
 * file is protected the way the app protects it (DPAPI on Windows), and the script opens it as the same OS user.
 */

const SCRIPT = resolve(import.meta.dirname, '..', 'scripts', 'audit-log.ts');
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'audit-log-')); dirs.push(d); return d; };

const run = (args: string[]) => {
  try {
    return { code: 0, out: execFileSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ACL_AUDIT_DB: '' } }) };
  } catch (e) {
    const err = e as { status: number; stdout: string; stderr: string };
    return { code: err.status, out: `${err.stdout}${err.stderr}` };
  }
};

/** A log the way the app leaves it: encrypted, with its key protected in `<db>.key`. */
function appLog(dir: string): { db: string; key: string } {
  const db = join(dir, 'ui-audit.db');
  const key = randomBytes(32);
  writeFileSync(auditKeyPathFor(db), `${defaultProtector().protect(key)}\n`);
  const log = new AuditLog({ path: db, keyHex: key.toString('hex') });
  log.append({ request_id: 'req-1', event: 'intent.proposed', data: { action: 'TRANSFER_NATIVE' } });
  log.append({ request_id: 'req-1', event: 'approved', data: { digest: '0xabc' } });
  log.append({ request_id: 'req-1', event: 'signed', data: { signer: 'MetaMask' } });
  log.close();
  return { db, key: key.toString('hex') };
}

describe('pnpm audit:log', () => {
  it('verifies the chain and writes the four-column report, never printing the key', () => {
    const dir = tmp();
    const { db, key } = appLog(dir);

    const verify = run(['verify', '--db', db]);
    expect(verify.code).toBe(0);
    expect(JSON.parse(verify.out)).toMatchObject({ ok: true, rows: 3 });
    expect(verify.out).not.toContain(key);

    const out = join(dir, 'report');
    const report = run(['report', out, '--db', db]);
    expect(report.code).toBe(0);
    expect(readFileSync(join(out, 'ledger.md'), 'utf8')).toContain('| request | proposed | authorised | signed | disclosed |');
    expect(JSON.parse(readFileSync(join(out, 'ledger.json'), 'utf8')).rows[0]).toMatchObject({ request_id: 'req-1', authorised: [{ digest: '0xabc' }] });
  }, 60_000);

  it('never creates a key or a log where there is none', () => {
    const dir = tmp();
    const r = run(['verify', '--db', join(dir, 'missing.db')]);
    expect(r.code).toBe(2);
    expect(readdirSync(dir)).toEqual([]);
    expect(() => readAuditKey(join(dir, 'missing.db.key'))).toThrow(/no audit log key/);
    expect(existsSync(join(dir, 'missing.db.key'))).toBe(false);
  }, 60_000);
});
