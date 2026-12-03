/**
 * Stored documents (§5.2b, §5.13). Owner: H2.
 *
 * Attached files are kept in the user's vault (vault.ts), a SQLCipher database that survives restarts, so a document at
 * rest is encrypted. Nothing here makes a document trusted: the store keeps the original bytes and a little
 * metadata, and every use reads the bytes back and runs them through the full normaliser [1b] again, as an UPLOAD
 * labelled UNTRUSTED_EXTERNAL (see documents.ts).
 *
 * The connection runs with `secure_delete`, so deleting a document overwrites its freed pages instead of leaving the
 * old (encrypted) bytes in the file.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Db } from 'better-sqlite3-multiple-ciphers';

/** The file types [1b] reads. Decided by sniffing the bytes (`sniffType` in @acl/docnorm), never by the file name. */
export type StoredDocType = 'pdf' | 'html' | 'text' | 'image';

export interface StoredDocument {
  id: string;
  /** The file name as the user chose it, cleaned for display. Never used to decide the type. */
  name: string;
  type: StoredDocType;
  /** Size of the original bytes. */
  size: number;
  /** SHA-256 of the original bytes, hex. */
  sha256: string;
  added_at: string;
}

const MAX_NAME = 200;

/** Control and bidi characters out, length bounded. A name is only ever shown, but it must not spoof the list. */
export function cleanDocumentName(name: string): string {
  const cleaned = name.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '').trim();
  return (cleaned || 'document').slice(0, MAX_NAME);
}

export class DocumentStore {
  private readonly db: Db;
  private readonly now: () => Date;

  /** Called by `Vault` once the database is keyed. Use `vault.documents`, not this constructor. */
  constructor(db: Db, now: () => Date) {
    this.db = db;
    this.now = now;
    this.db.pragma('secure_delete = ON');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS documents (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, size INTEGER NOT NULL,
        sha256 TEXT NOT NULL UNIQUE, added_at TEXT NOT NULL, bytes BLOB NOT NULL
      );
    `);
  }

  /** Stores a document. The same bytes stored twice are one entry: the first one is returned. */
  add(input: { name: string; type: StoredDocType; bytes: Uint8Array }): StoredDocument {
    const sha256 = createHash('sha256').update(input.bytes).digest('hex');
    const existing = this.db.prepare('SELECT id, name, type, size, sha256, added_at FROM documents WHERE sha256 = ?').get(sha256) as StoredDocument | undefined;
    if (existing) return existing;
    const doc: StoredDocument = { id: randomUUID(), name: cleanDocumentName(input.name), type: input.type, size: input.bytes.length, sha256, added_at: this.now().toISOString() };
    this.db.prepare('INSERT INTO documents (id, name, type, size, sha256, added_at, bytes) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(doc.id, doc.name, doc.type, doc.size, doc.sha256, doc.added_at, Buffer.from(input.bytes));
    return doc;
  }

  /** Newest first. Metadata only. */
  list(): StoredDocument[] {
    return this.db.prepare('SELECT id, name, type, size, sha256, added_at FROM documents ORDER BY added_at DESC, rowid DESC').all() as StoredDocument[];
  }

  /** The stored entry and its original bytes, or null. */
  get(id: string): { doc: StoredDocument; bytes: Uint8Array } | null {
    const row = this.db.prepare('SELECT id, name, type, size, sha256, added_at, bytes FROM documents WHERE id = ?').get(id) as (StoredDocument & { bytes: Buffer }) | undefined;
    if (!row) return null;
    const { bytes, ...doc } = row;
    return { doc, bytes: new Uint8Array(bytes) };
  }

  /** Removes the entry and its bytes. False when there was nothing to remove. */
  delete(id: string): boolean {
    return this.db.prepare('DELETE FROM documents WHERE id = ?').run(id).changes > 0;
  }
}
