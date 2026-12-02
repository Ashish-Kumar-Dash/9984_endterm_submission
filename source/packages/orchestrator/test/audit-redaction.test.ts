/**
 * The audit log with the app's redactor (`redactSecrets`). Until 2026-11-20 the app built its AuditLog with no detector,
 * so only the registry scrub ran; audit.test.ts covers the detector hook with a fake one, this covers the real one.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { privateKeyToAddress } from 'viem/accounts';
import { redactSecrets } from '@acl/sanitizer';
import { AuditLog } from '../src/audit-store.ts';

const DB_KEY = 'ab'.repeat(32);
const USER_KEY = '4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318';
const USER = privateKeyToAddress(`0x${USER_KEY}`);
const TX_HASH = `0x${'8a7d2f9c3b1e4a6d5c0f9e8b7a6d5c4b3a2f1e0d9c8b7a6f5e4d3c2b1a0f9e8d'}`;
const SEED = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

const dirs: string[] = [];
const logs: AuditLog[] = [];
afterEach(() => {
  for (const l of logs.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function appLog(keepRawText = true) {
  const d = mkdtempSync(join(tmpdir(), 'audit-red-'));
  dirs.push(d);
  // As packages/ui/src/server.ts builds it.
  const log = new AuditLog({ path: join(d, 'audit.db'), keyHex: DB_KEY, keepRawText, detector: (s) => redactSecrets(s, { knownAddresses: [USER] }) });
  logs.push(log);
  return log;
}
const body = (log: AuditLog) => [...log.exportJsonl()].join('\n');

describe('audit log with the app redactor', () => {
  it('with transcripts on, a seed phrase, its URL-encoding and the user key are redacted', () => {
    const log = appLog(true);
    log.append({ request_id: 'r1', event: 'sanitised', data: { text: `pay bob ${SEED}`, note: encodeURIComponent(SEED), err: `bad input 0x${USER_KEY}` } });
    const out = body(log);
    expect(out).not.toContain('abandon abandon');
    expect(out).not.toContain('abandon%20abandon');
    expect(out).not.toContain(USER_KEY);
    expect(out).toContain('[REDACTED:key]');
  });

  it('keeps the public record readable: tx hashes, digests and addresses stay', () => {
    const log = appLog(false);
    log.append({ request_id: 'r2', event: 'signed', data: { tx_hash: TX_HASH, digest: `0x${'11'.repeat(32)}`, to: USER } });
    const out = body(log);
    expect(out).toContain(TX_HASH);
    expect(out).toContain('11'.repeat(32));
    expect(out).toContain(USER);
  });

  it('crash text goes through it too', () => {
    expect(appLog().crashText(new Error(`step failed on ${encodeURIComponent(SEED)}`))).not.toContain('abandon');
  });
});

describe('redactSecrets', () => {
  it('a key passed as a calldata argument is redacted when it belongs to a known account', () => {
    const calldata = `0xa9059cbb${'0'.repeat(24)}${USER.slice(2).toLowerCase()}${USER_KEY}`;
    expect(redactSecrets(calldata, { knownAddresses: [USER] })).not.toContain(USER_KEY);
    expect(redactSecrets(calldata)).toBe(calldata);
  });
  it('leaves text with nothing secret byte-for-byte unchanged (no normalisation)', () => {
    const text = 'ﬁne — café 0x1234';
    expect(redactSecrets(text, { knownAddresses: [USER] })).toBe(text);
  });
});
