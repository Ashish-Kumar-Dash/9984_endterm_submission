/**
 * Where the vault lives and how its key is kept (§5.12).
 *
 *   $ACL_VAULT, else ~/.acl/vault.db       the encrypted database (documents and transaction history)
 *   <vault>.key                            its 32-byte key
 *
 * On Windows the key file holds the key protected with DPAPI for the current user ("dpapi:<base64>"): copied to another
 * machine or opened by another Windows account, it does not decrypt. Elsewhere it holds the key as hex ("raw:<hex>")
 * in an owner-only file (0600, in a 0700 directory), the same protection the settings and contacts files get.
 *
 * The key is created once, on first start, and never rewritten. A key file that cannot be read stops the server with a
 * message; it is never replaced, because a new key would make the existing vault unreadable.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export function vaultPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.ACL_VAULT ?? join(homedir(), '.acl', 'vault.db');
}

export function auditLogPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.ACL_AUDIT ?? join(process.cwd(), '.demo', 'ui-audit.db');
}

export const keyPathFor = (vault: string) => `${vault}.key`;

/** Resolves powershell.exe on Windows across standard system directories to prevent ENOENT if PATH is stripped. */
function findPowerShell(): string {
  if (process.platform !== 'win32') return 'powershell.exe';
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const candidates = [
    join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    join(systemRoot, 'System32', 'powershell.exe'),
    join(systemRoot, 'SysWOW64', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return 'powershell.exe';
}

/** DPAPI through Windows PowerShell; the secret goes through stdin, never the command line. */
function dpapi(op: 'Protect' | 'Unprotect', base64: string): string {
  const psBinary = findPowerShell();
  const script = `Add-Type -AssemblyName System.Security; $b = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${op}($b, $null, 'CurrentUser'))`;
  return execFileSync(psBinary, ['-NoProfile', '-NonInteractive', '-Command', script], { input: base64, encoding: 'utf8', windowsHide: true, timeout: 30_000 }).trim();
}

export interface KeyProtector {
  protect(key: Buffer): string;
  unprotect(stored: string): Buffer;
}

/** DPAPI on Windows, an owner-only file elsewhere. */
export function defaultProtector(platform: NodeJS.Platform = process.platform): KeyProtector {
  return {
    protect: (key) => (platform === 'win32' ? `dpapi:${dpapi('Protect', key.toString('base64'))}` : `raw:${key.toString('hex')}`),
    unprotect: (stored) => {
      if (stored.startsWith('dpapi:')) return Buffer.from(dpapi('Unprotect', stored.slice(6)), 'base64');
      if (stored.startsWith('raw:')) return Buffer.from(stored.slice(4), 'hex');
      throw new Error('unknown key format');
    },
  };
}

/** The vault key as 64 hex characters: read from the key file, or created there on first start. */
export function loadOrCreateVaultKey(keyPath: string, protector: KeyProtector = defaultProtector()): string {
  if (existsSync(keyPath)) {
    let key: Buffer;
    try {
      key = protector.unprotect(readFileSync(keyPath, 'utf8').trim());
    } catch (e) {
      throw new Error(`cannot read the vault key at ${keyPath} (${e instanceof Error ? e.message : String(e)}). It only opens for the Windows user who created it. Nothing was changed.`);
    }
    if (key.length !== 32) throw new Error(`the vault key at ${keyPath} is not 32 bytes. Nothing was changed.`);
    return key.toString('hex');
  }
  const key = randomBytes(32);
  mkdirSync(dirname(keyPath), { recursive: true, mode: 0o700 });
  writeFileSync(keyPath, `${protector.protect(key)}\n`, { mode: 0o600, flag: 'wx' });
  try { chmodSync(keyPath, 0o600); } catch { /* Windows: the user profile's ACL applies */ }
  return key.toString('hex');
}
