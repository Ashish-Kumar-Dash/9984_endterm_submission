/**
 * How a key file holds its key (§5.12): on Windows protected with DPAPI for the current user ("dpapi:<base64>"), so a
 * copy on another machine or under another Windows account does not open; elsewhere as hex in an owner-only file
 * ("raw:<hex>", 0600). Used for the vault key (`@acl/ui` vault-key.ts) and the session key ([S], session-worker-core.ts).
 */
import { execFileSync } from 'node:child_process';

export interface KeyProtector {
  protect(key: Buffer): string;
  unprotect(stored: string): Buffer;
}

/** DPAPI through Windows PowerShell; the secret goes through stdin, never the command line. */
function dpapi(op: 'Protect' | 'Unprotect', base64: string): string {
  const script = `Add-Type -AssemblyName System.Security; $b = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${op}($b, $null, 'CurrentUser'))`;
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { input: base64, encoding: 'utf8', windowsHide: true, timeout: 30_000 }).trim();
}

/** Hex in the file. The protection is the file's owner-only mode (and, on Windows, the user profile's ACL). */
export const RAW_PROTECTOR: KeyProtector = {
  protect: (key) => `raw:${key.toString('hex')}`,
  unprotect: (stored) => {
    if (!stored.startsWith('raw:')) throw new Error('unknown key format');
    return Buffer.from(stored.slice(4), 'hex');
  },
};

/** DPAPI on Windows, an owner-only file elsewhere. Reads either format. */
export function defaultProtector(platform: NodeJS.Platform = process.platform): KeyProtector {
  return {
    protect: (key) => (platform === 'win32' ? `dpapi:${dpapi('Protect', key.toString('base64'))}` : RAW_PROTECTOR.protect(key)),
    unprotect: (stored) => {
      if (stored.startsWith('dpapi:')) return Buffer.from(dpapi('Unprotect', stored.slice(6)), 'base64');
      if (stored.startsWith('raw:')) return RAW_PROTECTOR.unprotect(stored);
      throw new Error('unknown key format');
    },
  };
}
