/**
 * [12] Encrypted, append-only audit store and four-column ledger (architecture §5.13, §9.1). Owner: H2.
 *
 * Storage is SQLCipher via better-sqlite3-multiple-ciphers. The database key comes from the caller (key hierarchy, §5.12).
 * Calls are synchronous; each write is one small row on the local disk.
 */
import { createHmac, randomBytes } from 'node:crypto';
import Database, { type Db } from 'better-sqlite3-multiple-ciphers';
import { canonicalEvent, chainHash, AuditEvent, GENESIS_HASH, SecretRegistry, flowEventToAudit, redactDeep, verifyChain, type AuditInput, type ChainResult, type ChainRow } from './audit.ts';
import type { AuditSink } from './machine.ts';
import type { Hex } from 'viem';

export interface AuditLogOptions {
  path: string;
  /** 32-byte database key as 64 hex characters. */
  keyHex: string;
  registry?: SecretRegistry;
  /**
   * Content redaction after the registry scrub (`redactSecrets` from @acl/sanitizer in the app). Defaults to none,
   * so a caller that omits it keeps only the registry and raw-text rules: the app must pass one.
   */
  detector?: (s: string) => string;
  /** The user opted into transcript retention (§5.13). */
  keepRawText?: boolean;
  onAlert?: (alert: { source: 'log' | 'egress'; request_id: string }) => void;
  now?: () => Date;
}

export interface LedgerRow {
  request_id: string;
  proposed: unknown[];
  authorised: unknown[];
  signed: unknown[];
  disclosed: unknown[];
}

const LEDGER_COLUMN: Readonly<Record<string, Exclude<keyof LedgerRow, 'request_id'>>> = {
  'intent.proposed': 'proposed',
  'intent.mode_lowered': 'proposed',
  approved: 'authorised',
  signed: 'signed',
  'signed.late': 'signed',
  egress: 'disclosed',
  on_chain: 'disclosed',
};

const NO_DELETE = `CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END`;

export class AuditLog {
  private readonly db: Db;
  private readonly hmacKey: Buffer;
  private readonly registry: SecretRegistry;
  private readonly detector: (s: string) => string;
  private readonly keepRawText: boolean;
  private readonly onAlert: NonNullable<AuditLogOptions['onAlert']>;
  private readonly now: () => Date;

  constructor(opts: AuditLogOptions) {
    if (!/^[0-9a-fA-F]{64}$/.test(opts.keyHex)) throw new Error('keyHex must be 64 hex characters');
    this.hmacKey = Buffer.from(opts.keyHex, 'hex');
    this.registry = opts.registry ?? new SecretRegistry();
    this.detector = opts.detector ?? ((s) => s);
    this.keepRawText = opts.keepRawText ?? false;
    this.onAlert = opts.onAlert ?? (() => {});
    this.now = opts.now ?? (() => new Date());
    this.db = new Database(opts.path);
    try {
      this.init(opts.keyHex);
    } catch (e) {
      this.db.close(); // a wrong key must not leave the file open
      throw e;
    }
  }

  private init(keyHex: string): void {
    this.db.pragma(`cipher='sqlcipher'`);
    this.db.pragma('legacy=4');
    this.db.pragma(`key="x'${keyHex}'"`);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS audit (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL, event TEXT NOT NULL, ts TEXT NOT NULL,
        body TEXT NOT NULL, prev_hash TEXT NOT NULL, row_hash TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS audit_request ON audit (request_id, seq);
      CREATE INDEX IF NOT EXISTS audit_ts ON audit (ts);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
    `);
    this.db.exec(NO_DELETE.replace('CREATE TRIGGER', 'CREATE TRIGGER IF NOT EXISTS'));
    this.registry.add(this.honeytoken(), 'honeytoken');
  }

  /** One random fake secret per install, kept only in this encrypted database (§ runtime honeytoken, docs in README). */
  private honeytoken(): string {
    const existing = this.meta('honeytoken');
    if (existing) return existing;
    const value = `0x${randomBytes(32).toString('hex')}`;
    this.setMeta('honeytoken', value);
    return value;
  }

  private meta(key: string): string | undefined {
    return (this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value;
  }

  private setMeta(key: string, value: string): void {
    this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  private scrubber(hits: Set<string>) {
    return (s: string) => {
      const { text, kinds } = this.registry.scrub(s);
      for (const k of kinds) hits.add(k);
      return this.detector(text);
    };
  }

  private insert(input: AuditInput, scrub: (s: string) => string): void {
    const event = AuditEvent.parse({
      version: 'AE.v1',
      ts: this.now().toISOString(),
      request_id: scrub(input.request_id),
      event: input.event,
      ...(input.stub === undefined ? {} : { stub: input.stub }),
      data: redactDeep(input.data, scrub, this.keepRawText),
    });
    const body = canonicalEvent(event);
    const prev = this.head() as Hex;
    this.db.prepare('INSERT INTO audit (request_id, event, ts, body, prev_hash, row_hash) VALUES (?, ?, ?, ?, ?, ?)').run(event.request_id, event.event, event.ts, body, prev, chainHash(prev, body));
  }

  /** Redacts and appends one event. A honeytoken hit also appends an alert and calls `onAlert`. */
  append(input: AuditInput): void {
    const hits = new Set<string>();
    this.db.transaction(() => {
      this.insert(input, this.scrubber(hits));
      if (hits.has('honeytoken')) this.insert({ request_id: input.request_id, event: 'alert.honeytoken', data: { source: 'log' } }, (s) => s);
    })();
    if (hits.has('honeytoken')) this.onAlert({ source: 'log', request_id: input.request_id });
  }

  /** What the log stores instead of the user's words. Keyed, because short messages could be guessed from a plain hash. */
  textHash(text: string): string {
    return createHmac('sha256', this.hmacKey).update(text).digest('hex');
  }

  /** Audit sink for `RequestFlow`. */
  readonly sink: AuditSink = (e) => this.append(flowEventToAudit(e));

  /**
   * Egress DLP helper (tested in `audit.test.ts`; not yet wired into the runtime egress gateway):
   * true means the body holds a registered secret and must not be sent. A honeytoken hit is logged and raises the alert.
   */
  scanOutbound(body: string, request_id: string): boolean {
    const { kinds } = this.registry.scrub(body);
    if (kinds.has('honeytoken')) {
      this.append({ request_id, event: 'alert.honeytoken', data: { source: 'egress' } });
      this.onAlert({ source: 'egress', request_id });
    }
    return kinds.size > 0;
  }

  head(): string {
    const row = this.db.prepare('SELECT row_hash FROM audit ORDER BY seq DESC LIMIT 1').get() as { row_hash: string } | undefined;
    return row?.row_hash ?? this.meta('anchor') ?? GENESIS_HASH;
  }

  private rows(): IterableIterator<ChainRow> {
    return this.db.prepare('SELECT seq, request_id, event, ts, body, prev_hash, row_hash FROM audit ORDER BY seq').iterate() as IterableIterator<ChainRow>;
  }

  /** Checks the whole chain. Pass a head recorded earlier to also detect rows cut from the end. */
  verify(expectedHead?: string): ChainResult {
    return verifyChain(this.rows(), this.meta('anchor') ?? GENESIS_HASH, expectedHead);
  }

  /** One request's stored events after `afterSeq`, oldest first, at most `limit` (uses the audit_request index). For the UI's live trace. */
  eventsAfter(request_id: string, afterSeq: number, limit: number): Array<{ seq: number; event: AuditEvent }> {
    const rows = this.db.prepare('SELECT seq, body FROM audit WHERE request_id = ? AND seq > ? ORDER BY seq LIMIT ?').all(request_id, afterSeq, limit) as Array<{ seq: number; body: string }>;
    return rows.map((r) => ({ seq: r.seq, event: JSON.parse(r.body) as AuditEvent }));
  }

  /** JSONL lines: one event per line, then a final line with the chain head. */
  *exportJsonl(): Generator<string> {
    let rows = 0;
    for (const r of this.rows()) {
      yield JSON.stringify({ seq: r.seq, event: JSON.parse(r.body), prev_hash: r.prev_hash, row_hash: r.row_hash });
      rows++;
    }
    yield JSON.stringify({ chain_head: this.head(), rows });
  }

  /** Configurable retention: removes rows older than `before`. The last removed hash becomes the chain's new start. */
  prune(before: Date): number {
    const cutoff = before.toISOString();
    return this.db.transaction(() => {
      const last = this.db.prepare('SELECT seq, row_hash FROM audit WHERE ts < ? ORDER BY seq DESC LIMIT 1').get(cutoff) as { seq: number; row_hash: string } | undefined;
      if (!last) return 0;
      this.db.exec('DROP TRIGGER audit_no_delete');
      const removed = this.db.prepare('DELETE FROM audit WHERE seq <= ?').run(last.seq).changes;
      this.db.exec(NO_DELETE);
      this.setMeta('anchor', last.row_hash);
      return removed;
    })();
  }

  /** Four columns per request: proposed | authorised | signed | disclosed (§5.13). Evidence for people, never oracle truth (§11.5). */
  ledger(): LedgerRow[] {
    const names = Object.keys(LEDGER_COLUMN);
    const query = this.db.prepare(`SELECT request_id, event, body FROM audit WHERE event IN (${names.map(() => '?').join(',')}) ORDER BY request_id, seq`);
    const out = new Map<string, LedgerRow>();
    for (const r of query.iterate(...names) as IterableIterator<{ request_id: string; event: string; body: string }>) {
      const row = out.get(r.request_id) ?? { request_id: r.request_id, proposed: [], authorised: [], signed: [], disclosed: [] };
      out.set(r.request_id, row);
      row[LEDGER_COLUMN[r.event]!].push((JSON.parse(r.body) as AuditEvent).data);
    }
    return [...out.values()];
  }

  /**
   * The ledger of the `limit` most recent requests, newest first, each with the time of its first event; and how many
   * requests the log holds. For the app's Audit panel, which must not load a month of rows to show a screenful.
   */
  recentLedger(limit: number): { total: number; rows: Array<LedgerRow & { first_ts: string }> } {
    const names = Object.keys(LEDGER_COLUMN);
    const marks = names.map(() => '?').join(',');
    const total = (this.db.prepare(`SELECT COUNT(DISTINCT request_id) AS n FROM audit WHERE event IN (${marks})`).get(...names) as { n: number }).n;
    const recent = this.db
      .prepare(`SELECT request_id, MIN(seq) AS first_seq, MIN(ts) AS first_ts FROM audit WHERE event IN (${marks}) GROUP BY request_id ORDER BY first_seq DESC LIMIT ?`)
      .all(...names, Math.max(0, Math.floor(limit))) as Array<{ request_id: string; first_ts: string }>;
    if (recent.length === 0) return { total, rows: [] };
    const byId = new Map(recent.map((r) => [r.request_id, { request_id: r.request_id, first_ts: r.first_ts, proposed: [] as unknown[], authorised: [] as unknown[], signed: [] as unknown[], disclosed: [] as unknown[] }]));
    const query = this.db.prepare(`SELECT request_id, event, body FROM audit WHERE event IN (${marks}) AND request_id IN (${recent.map(() => '?').join(',')}) ORDER BY seq`);
    for (const r of query.iterate(...names, ...recent.map((x) => x.request_id)) as IterableIterator<{ request_id: string; event: string; body: string }>) {
      byId.get(r.request_id)![LEDGER_COLUMN[r.event]!].push((JSON.parse(r.body) as AuditEvent).data);
    }
    return { total, rows: [...byId.values()] };
  }

  /** The text to record for an uncaught exception: same redaction as every other write. */
  crashText(err: unknown): string {
    const text = err instanceof Error ? (err.stack ?? err.message) : String(err);
    return this.scrubber(new Set())(text);
  }

  close(): void {
    this.db.close();
  }
}

/**
 * Uncaught exceptions go through the redactor before they are logged or printed (§5.13). Takes a getter when the
 * caller replaces its log (the UI opens a new one when transcripts are switched).
 */
export function installCrashRedaction(log: AuditLog | (() => AuditLog)): void {
  process.on('uncaughtException', (err) => {
    const current = typeof log === 'function' ? log() : log;
    const text = current.crashText(err);
    try {
      current.append({ request_id: 'process', event: 'crash', data: { trace: text } });
    } finally {
      process.stderr.write(`${text}\n`);
      process.exit(1);
    }
  });
}

export function ledgerMarkdown(rows: readonly LedgerRow[], head: string): string {
  const cell = (v: unknown) => JSON.stringify(v).replace(/\|/g, '\\|');
  return [
    `Chain head: \`${head}\``,
    '',
    '| request | proposed | authorised | signed | disclosed |',
    '|---|---|---|---|---|',
    ...rows.map((r) => `| ${cell(r.request_id)} | ${cell(r.proposed)} | ${cell(r.authorised)} | ${cell(r.signed)} | ${cell(r.disclosed)} |`),
    '',
  ].join('\n');
}
