/**
 * Encrypted local payment reminders in Vault (vault.ts).
 *
 * Security & privacy invariants:
 *   - Scoped strictly by (chain_id, account) (lowercase account) inside SQLCipher Vault.
 *   - Never stores raw secrets (Sanitizer secret check always runs before reminder creation).
 *   - Never pre-signs or auto-executes: stores replayable `segments` (preserving exact `pasted: true`
 *     markers) + `document_ids` so paying a due reminder runs the full live pipeline and requires
 *     user review + wallet confirmation on a fresh approval digest (K5).
 */
import type { Db } from 'better-sqlite3-multiple-ciphers';
import { getAddress } from 'viem';

export type ReminderStatus = 'PENDING' | 'SNOOZED' | 'TRIGGERED' | 'PAID' | 'DISMISSED';

export interface ReminderSegment {
  text: string;
  pasted: boolean;
}

export interface ReminderCounterpartySnapshot {
  kind: 'CONTACT' | 'ADDRESS' | 'ENS';
  contact_id?: string | undefined;
  label: string;
  address?: string | undefined;
  pasted?: boolean | undefined;
}

export interface ReminderRecord {
  reminder_id: string;
  chain_id: number;
  /** Sending account, lowercase. */
  account: string;
  status: ReminderStatus;
  /** UTC ISO-8601 timestamp when the reminder becomes due. */
  due_at: string;
  /** User IANA timezone resolved at creation/update. */
  timezone: string;
  /** Human-readable local date/time label shown in the UI. */
  due_display: string;
  /** Short sanitized display summary (e.g. "Pay Alice" or "Pay 0.05 ETH to Alice"). */
  summary: string;
  /** Replayable segments submitted on Pay; pasted flags preserved identically. */
  segments: ReminderSegment[];
  /** Stored document IDs referenced by this reminder (re-checked at pay time). */
  document_ids: string[];
  /** True when the reminder already includes an amount; false asks for amount at pay time. */
  has_amount: boolean;
  /** True when the reminder already includes a recipient; false asks for recipient at pay time. */
  has_recipient: boolean;
  /** Snapshot of the counterparty at creation time to detect contact changes later. */
  counterparty: ReminderCounterpartySnapshot | null;
  triggered_request_id: string | null;
  paid_tx_hash: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreateReminderInput {
  reminder_id?: string;
  chain_id: number;
  account: string;
  due_at: string;
  timezone: string;
  due_display: string;
  summary: string;
  segments: ReminderSegment[];
  document_ids?: string[];
  has_amount: boolean;
  has_recipient: boolean;
  counterparty?: ReminderCounterpartySnapshot | null;
}

export type UpdateReminderInput = Omit<CreateReminderInput, 'reminder_id' | 'chain_id' | 'account'>;

function normalizeCounterparty(c: ReminderCounterpartySnapshot | null | undefined): ReminderCounterpartySnapshot | null {
  if (!c) return null;
  return {
    ...c,
    ...(c.address ? { address: getAddress(c.address) } : {}),
  };
}

type Row = {
  reminder_id: string;
  chain_id: number;
  account: string;
  status: string;
  due_at: string;
  timezone: string;
  due_display: string;
  summary: string;
  segments_json: string;
  document_ids_json: string;
  has_amount: number;
  has_recipient: number;
  counterparty_json: string | null;
  triggered_request_id: string | null;
  paid_tx_hash: string | null;
  created_at: string;
  updated_at: string;
};

const COLUMNS = [
  'reminder_id',
  'chain_id',
  'account',
  'status',
  'due_at',
  'timezone',
  'due_display',
  'summary',
  'segments_json',
  'document_ids_json',
  'has_amount',
  'has_recipient',
  'counterparty_json',
  'triggered_request_id',
  'paid_tx_hash',
  'created_at',
  'updated_at',
].join(', ');

function toRecord(r: Row): ReminderRecord {
  return {
    reminder_id: r.reminder_id,
    chain_id: r.chain_id,
    account: r.account,
    status: r.status as ReminderStatus,
    due_at: r.due_at,
    timezone: r.timezone,
    due_display: r.due_display,
    summary: r.summary,
    segments: JSON.parse(r.segments_json) as ReminderSegment[],
    document_ids: JSON.parse(r.document_ids_json) as string[],
    has_amount: r.has_amount === 1,
    has_recipient: r.has_recipient === 1,
    counterparty: r.counterparty_json ? (JSON.parse(r.counterparty_json) as ReminderCounterpartySnapshot) : null,
    triggered_request_id: r.triggered_request_id,
    paid_tx_hash: r.paid_tx_hash,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

export class ReminderStore {
  private readonly db: Db;
  private readonly now: () => Date;

  /** Called by `Vault` once the database is keyed. */
  constructor(db: Db, now: () => Date) {
    this.db = db;
    this.now = now;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS reminders (
        reminder_id TEXT PRIMARY KEY,
        chain_id INTEGER NOT NULL,
        account TEXT NOT NULL,
        status TEXT NOT NULL,
        due_at TEXT NOT NULL,
        timezone TEXT NOT NULL,
        due_display TEXT NOT NULL,
        summary TEXT NOT NULL,
        segments_json TEXT NOT NULL,
        document_ids_json TEXT NOT NULL,
        has_amount INTEGER NOT NULL,
        has_recipient INTEGER NOT NULL,
        counterparty_json TEXT,
        triggered_request_id TEXT,
        paid_tx_hash TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS reminders_by_account_due
        ON reminders (chain_id, account, status, due_at);
    `);
  }

  create(input: CreateReminderInput): ReminderRecord {
    const at = this.now().toISOString();
    const reminder_id = input.reminder_id ?? crypto.randomUUID();
    const account = getAddress(input.account).toLowerCase();
    const counterparty = normalizeCounterparty(input.counterparty);
    const row: Row = {
      reminder_id,
      chain_id: input.chain_id,
      account,
      status: 'PENDING',
      due_at: new Date(input.due_at).toISOString(),
      timezone: input.timezone,
      due_display: input.due_display,
      summary: input.summary,
      segments_json: JSON.stringify(input.segments),
      document_ids_json: JSON.stringify(input.document_ids ?? []),
      has_amount: input.has_amount ? 1 : 0,
      has_recipient: input.has_recipient ? 1 : 0,
      counterparty_json: counterparty ? JSON.stringify(counterparty) : null,
      triggered_request_id: null,
      paid_tx_hash: null,
      created_at: at,
      updated_at: at,
    };
    this.db
      .prepare(`INSERT INTO reminders (${COLUMNS}) VALUES (${COLUMNS.split(', ').map((c) => `@${c}`).join(', ')})`)
      .run(row);
    return toRecord(row);
  }

  get(reminder_id: string): ReminderRecord | null {
    const r = this.db.prepare(`SELECT ${COLUMNS} FROM reminders WHERE reminder_id = ?`).get(reminder_id) as Row | undefined;
    return r ? toRecord(r) : null;
  }

  /** All reminders for one chain + account, soonest due first, closed items last. */
  list(chain_id: number, account: string, limit = 200): ReminderRecord[] {
    const rows = this.db
      .prepare(
        `SELECT ${COLUMNS} FROM reminders
         WHERE chain_id = ? AND account = ?
         ORDER BY
           CASE WHEN status IN ('PENDING', 'SNOOZED', 'TRIGGERED') THEN 0 ELSE 1 END ASC,
           due_at ASC,
           created_at DESC
         LIMIT ?`,
      )
      .all(chain_id, account.toLowerCase(), limit) as Row[];
    return rows.map(toRecord);
  }

  /** Reminders for `(chain_id, account)` whose `due_at <= now` and not yet paid/dismissed. */
  due(chain_id: number, account: string, now: Date = this.now()): ReminderRecord[] {
    const nowIso = now.toISOString();
    const rows = this.db
      .prepare(
        `SELECT ${COLUMNS} FROM reminders
         WHERE chain_id = ? AND account = ?
           AND status IN ('PENDING', 'SNOOZED', 'TRIGGERED')
           AND due_at <= ?
         ORDER BY due_at ASC, created_at ASC`,
      )
      .all(chain_id, account.toLowerCase(), nowIso) as Row[];
    return rows.map(toRecord);
  }

  snooze(reminder_id: string, due_at: string, due_display: string, timezone?: string): ReminderRecord | null {
    const existing = this.get(reminder_id);
    if (!existing || existing.status === 'PAID' || existing.status === 'DISMISSED') return null;
    const at = this.now().toISOString();
    this.db
      .prepare(
        `UPDATE reminders
         SET status = 'SNOOZED', due_at = ?, due_display = ?, timezone = ?, updated_at = ?
         WHERE reminder_id = ?`,
      )
      .run(new Date(due_at).toISOString(), due_display, timezone ?? existing.timezone, at, reminder_id);
    return this.get(reminder_id);
  }

  update(reminder_id: string, input: UpdateReminderInput): ReminderRecord | null {
    const existing = this.get(reminder_id);
    if (!existing || existing.status === 'PAID' || existing.status === 'DISMISSED') return null;
    const at = this.now().toISOString();
    const counterparty = normalizeCounterparty(input.counterparty);
    this.db
      .prepare(
        `UPDATE reminders
         SET status = 'PENDING', due_at = ?, timezone = ?, due_display = ?, summary = ?,
             segments_json = ?, document_ids_json = ?, has_amount = ?, has_recipient = ?,
             counterparty_json = ?, triggered_request_id = NULL, updated_at = ?
         WHERE reminder_id = ?`,
      )
      .run(
        new Date(input.due_at).toISOString(),
        input.timezone,
        input.due_display,
        input.summary,
        JSON.stringify(input.segments),
        JSON.stringify(input.document_ids ?? []),
        input.has_amount ? 1 : 0,
        input.has_recipient ? 1 : 0,
        counterparty ? JSON.stringify(counterparty) : null,
        at,
        reminder_id,
      );
    return this.get(reminder_id);
  }

  dismiss(reminder_id: string): ReminderRecord | null {
    const existing = this.get(reminder_id);
    if (!existing || existing.status === 'PAID') return null;
    const at = this.now().toISOString();
    this.db
      .prepare(`UPDATE reminders SET status = 'DISMISSED', updated_at = ? WHERE reminder_id = ?`)
      .run(at, reminder_id);
    return this.get(reminder_id);
  }

  markTriggered(reminder_id: string, request_id: string): ReminderRecord | null {
    const existing = this.get(reminder_id);
    if (!existing || existing.status === 'PAID' || existing.status === 'DISMISSED') return null;
    const at = this.now().toISOString();
    this.db
      .prepare(
        `UPDATE reminders
         SET status = 'TRIGGERED', triggered_request_id = ?, updated_at = ?
         WHERE reminder_id = ?`,
      )
      .run(request_id, at, reminder_id);
    return this.get(reminder_id);
  }

  /** Resets an abandoned/failed TRIGGERED attempt back to PENDING while keeping it actionable. */
  revertTriggered(reminder_id: string): ReminderRecord | null {
    const existing = this.get(reminder_id);
    if (!existing || existing.status !== 'TRIGGERED') return null;
    const at = this.now().toISOString();
    this.db
      .prepare(`UPDATE reminders SET status = 'PENDING', updated_at = ? WHERE reminder_id = ?`)
      .run(at, reminder_id);
    return this.get(reminder_id);
  }

  markPaid(reminder_id: string, tx_hash: string): ReminderRecord | null {
    const existing = this.get(reminder_id);
    if (!existing) return null;
    const at = this.now().toISOString();
    this.db
      .prepare(`UPDATE reminders SET status = 'PAID', paid_tx_hash = ?, updated_at = ? WHERE reminder_id = ?`)
      .run(tx_hash, at, reminder_id);
    return this.get(reminder_id);
  }

  clearChain(chain_id: number): number {
    return this.db.prepare('DELETE FROM reminders WHERE chain_id = ?').run(chain_id).changes;
  }
}
