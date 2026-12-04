/**
 * Where the audit log lives, how its key is kept, and how long its rows are kept (§5.12, §5.13, §9.2).
 *
 *   $ACL_AUDIT_DB, else ~/.acl/ui-audit.db        the encrypted, hash-chained audit log
 *   <db>.key                                       its 32-byte key
 *   $ACL_AUDIT_RETENTION_DAYS, else 30             rows older than this are pruned at start; 0 keeps everything
 *
 * The key is protected exactly as the vault key is (`vault-key.ts`): DPAPI for the current Windows user, or an
 * owner-only file (0600 in a 0700 directory) elsewhere. It is created once and never rewritten, because a new key
 * would make the existing log unreadable.
 *
 * Why this file exists: the UI server used to delete the log and mint a throw-away key on every start, so the log
 * lived for one server run. Two things depended on that being wrong — a user could not inspect what the system did
 * before the last restart, and `spent-today.ts` reads the log to enforce the R4 daily limit, so restarting the
 * server handed back the full daily allowance. Architecture §9.2 always specified retention ("Retention can remove
 * old rows, after which the rest still verifies"); `AuditLog.prune()` implements it and re-anchors the hash chain to
 * the last removed row, so a pruned log still verifies end to end.
 *
 * Redaction still happens at write time. Transcripts are ON by default (D-044), so the log keeps the request text
 * inside the encrypted file; with them OFF it holds only an HMAC of the text.
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { defaultProtector, type KeyProtector } from './vault-key.ts';

/** `ACL_AUDIT_DB`; `ACL_AUDIT`, the name an older `.env.example` gave, is read too. Blank counts as unset. */
export function auditDbPath(env: NodeJS.ProcessEnv = process.env, _cwd?: string): string {
  return env.ACL_AUDIT_DB?.trim() || env.ACL_AUDIT?.trim() || join(homedir(), '.acl', 'ui-audit.db');
}

export const auditKeyPathFor = (db: string) => `${db}.key`;

/** Days of audit history to keep. 0 (or a negative or unparseable value) means keep everything. */
export function auditRetentionDays(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.ACL_AUDIT_RETENTION_DAYS;
  if (raw === undefined || raw.trim() === '') return 30;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** The cut-off `AuditLog.prune()` takes, or null when nothing should be pruned. */
export function auditPruneBefore(days: number, now: Date = new Date()): Date | null {
  if (days <= 0) return null;
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
}

/**
 * The audit log's existing key as 64 hex characters; never creates one. For the user's own tools (`pnpm audit:log`),
 * which must not mint a key for a log that is not there.
 */
export function readAuditKey(keyPath: string, protector: KeyProtector = defaultProtector()): string {
  if (!existsSync(keyPath)) throw new Error(`no audit log key at ${keyPath}: the app has not written a log there yet.`);
  let key: Buffer;
  try {
    key = protector.unprotect(readFileSync(keyPath, 'utf8').trim());
  } catch (e) {
    throw new Error(`cannot read the audit log key at ${keyPath} (${e instanceof Error ? e.message : String(e)}). It only opens for the Windows user who created it. Delete the key file and the audit log beside it to start a new log; nothing was changed.`);
  }
  if (key.length !== 32) throw new Error(`the audit log key at ${keyPath} is not 32 bytes. Nothing was changed.`);
  return key.toString('hex');
}

/** The audit log's key as 64 hex characters: read from the key file, or created there on first start. */
export function loadOrCreateAuditKey(keyPath: string, protector: KeyProtector = defaultProtector()): string {
  if (existsSync(keyPath)) return readAuditKey(keyPath, protector);
  const key = randomBytes(32);
  mkdirSync(dirname(keyPath), { recursive: true, mode: 0o700 });
  writeFileSync(keyPath, `${protector.protect(key)}\n`, { mode: 0o600, flag: 'wx' });
  try { chmodSync(keyPath, 0o600); } catch { /* Windows: the user profile's ACL applies */ }
  return key.toString('hex');
}
