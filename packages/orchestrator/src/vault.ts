/**
 * The user's vault (§5.12, §5.13): what the app keeps for the user across restarts, in its own SQLCipher database.
 *
 *   documents  attached files, encrypted at rest (document-store.ts); every use re-reads them as UNTRUSTED_EXTERNAL
 *   history    the transactions this app sent (history-store.ts)
 *   permissions the session permissions the user granted (permission-store.ts)
 *
 * It is separate from the audit log on purpose: the audit log is an append-only encrypted ledger persisted across
 * restarts, while the vault is the user's own data, which they can list and delete. The key comes from the caller (the UI server keeps it in a key
 * file protected by the operating system, vault-key.ts in @acl/ui).
 */
import Database, { type Db } from 'better-sqlite3-multiple-ciphers';
import { DocumentStore } from './document-store.ts';
import { HistoryStore } from './history-store.ts';
import { PermissionStore } from './permission-store.ts';
import { ReminderStore } from './reminder-store.ts';

export interface VaultOptions {
  path: string;
  /** 32-byte database key as 64 hex characters. */
  keyHex: string;
  now?: () => Date;
}

export class VaultKeyError extends Error {}

export class Vault {
  private readonly db: Db;
  readonly documents: DocumentStore;
  readonly history: HistoryStore;
  /** Session permissions the user granted (permission-store.ts). */
  readonly permissions: PermissionStore;
  /** Local payment reminders saved for future dates/times (reminder-store.ts). */
  readonly reminders: ReminderStore;

  constructor(opts: VaultOptions) {
    if (!/^[0-9a-fA-F]{64}$/.test(opts.keyHex)) throw new Error('keyHex must be 64 hex characters');
    const now = opts.now ?? (() => new Date());
    this.db = new Database(opts.path);
    try {
      this.db.pragma(`cipher='sqlcipher'`);
      this.db.pragma('legacy=4');
      this.db.pragma(`key="x'${opts.keyHex}'"`);
      try {
        // The first read is where a wrong key shows up.
        this.db.prepare('SELECT count(*) FROM sqlite_master').get();
      } catch {
        throw new VaultKeyError(`the vault key does not open ${opts.path}`);
      }
      this.documents = new DocumentStore(this.db, now);
      this.history = new HistoryStore(this.db, now);
      this.permissions = new PermissionStore(this.db, now);
      this.reminders = new ReminderStore(this.db, now);
    } catch (e) {
      this.db.close(); // a wrong key must not leave the file open
      throw e;
    }
  }

  close(): void {
    this.db.close();
  }
}
