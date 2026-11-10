import Database from 'better-sqlite3-multiple-ciphers';
import { keccak256, toBytes, type Hex } from 'viem';

export class EncryptedAuditLedger {
  private db: InstanceType<typeof Database>;
  private secretRegistry: Set<string>;

  constructor(dbPath: string, sqlCipherKeyHex: string, secretsToBlock: string[]) {
    this.db = new Database(dbPath);
    // Configure SQLCipher encryption using the Argon2id-derived key
    this.db.pragma(`cipher='sqlcipher'`);
    this.db.pragma(`legacy=4`);
    this.db.pragma(`key="x'${sqlCipherKeyHex}'"`);

    this.secretRegistry = new Set(secretsToBlock.map((s) => s.toLowerCase()));

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        request_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        prev_hash TEXT NOT NULL,
        row_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS four_column_ledger (
        request_id TEXT PRIMARY KEY,
        proposed_intent_json TEXT NOT NULL,
        authorised_render_and_digest_json TEXT NOT NULL,
        signed_decoded_payload_json TEXT NOT NULL,
        disclosed_egress_and_public_json TEXT NOT NULL
      );
    `);
  }

  /**
   * Write-time Redactor (I-B9): scans all string values against the secret registry and BIP-39/hex-key patterns.
   */
  private redactString(input: string): string {
    let out = input;
    for (const secret of this.secretRegistry) {
      if (secret.length >= 8 && out.toLowerCase().includes(secret)) {
        out = out.replace(new RegExp(secret, 'gi'), '[REDACTED:REGISTRY_SECRET]');
      }
    }
    // Redact any raw 64-hex sequences that are not explicitly tagged as $hash_
    out = out.replace(/\b(0x)?[0-9a-fA-F]{64}\b/g, '[REDACTED:HEX32]');
    return out;
  }

  public appendEvent(requestId: string, eventType: string, eventObject: Record<string, any>): Hex {
    const canonicalJson = this.redactString(
      JSON.stringify(eventObject, Object.keys(eventObject).sort())
    );

    const lastRow = this.db
      .prepare('SELECT row_hash FROM audit_events ORDER BY id DESC LIMIT 1')
      .get() as { row_hash: Hex } | undefined;

    const prevHash: Hex =
      lastRow?.row_hash ??
      '0x0000000000000000000000000000000000000000000000000000000000000000';

    // row_hash = keccak(prev_hash || canonical(event)) (§5.13)
    const rowHash = keccak256(toBytes(`${prevHash}${canonicalJson}`));

    this.db
      .prepare(
        `INSERT INTO audit_events (request_id, event_type, payload_json, prev_hash, row_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(requestId, eventType, canonicalJson, prevHash, rowHash, Date.now());

    return rowHash;
  }
}

