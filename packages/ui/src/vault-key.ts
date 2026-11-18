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

/** The key-file format (DPAPI on Windows, owner-only hex elsewhere), shared with the session key in [S]. */
export { defaultProtector, type KeyProtector } from '@acl/signer';
import { defaultProtector, type KeyProtector } from '@acl/signer';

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
