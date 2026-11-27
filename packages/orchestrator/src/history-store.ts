/**
 * Transaction history (§5.13): the transactions this app sent, kept on this machine in the encrypted vault (vault.ts).
 *
 * Only what the user approved and the wallet broadcast is recorded, read from the approved render model and the signed
 * payload, never from model output. It is a local record for the user, not an index of the chain: nothing here is
 * looked up from a third-party service, so the user's address never leaves the machine to build it.
 *
 * It also answers "how much did I send today?" for the daily limits, so that figure survives a restart of the server.
 */
import type { Db } from 'better-sqlite3-multiple-ciphers';

/**
 * PENDING: broadcast, no receipt yet. CONFIRMED: mined, and K6 matched the mined transaction to what was approved.
 * UNVERIFIED: mined, but K6 did not confirm it. FAILED: the transaction reverted, so no funds moved.
 */
export type HistoryStatus = 'PENDING' | 'CONFIRMED' | 'UNVERIFIED' | 'FAILED';

export interface HistoryEntry {
  request_id: string;
  chain_id: number;
  /** The sending account, lower case. */
  account: string;
  created_at: string;
  updated_at: string;
  /** TRANSFER_NATIVE, TRANSFER_ERC20, APPROVE, REVOKE_APPROVAL. */
  action: string;
  /** 'eth' for native ETH, else the token contract, lower case. */
  token: string;
  /** Base units, decimal string. '0' for a revoke. */
  amount: string;
  /** What the confirmation screen showed, e.g. "25 USDC". */
  amount_display: string;
  /** Recipient or spender, checksummed. */
  counterparty: string;
  /** The contact name when the counterparty came from the address book, else null. */
  counterparty_label: string | null;
  tx_hash: string;
  status: HistoryStatus;
}

const DAY_MS = 24 * 60 * 60 * 1000;

const COLUMNS = 'request_id, chain_id, account, created_at, updated_at, action, token, amount, amount_display, counterparty, counterparty_label, tx_hash, status';

export class HistoryStore {
  private readonly db: Db;
  private readonly now: () => Date;

  /** Called by `Vault` once the database is keyed. */
  constructor(db: Db, now: () => Date) {
    this.db = db;
    this.now = now;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS history (
        request_id TEXT PRIMARY KEY, chain_id INTEGER NOT NULL, account TEXT NOT NULL, created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL, action TEXT NOT NULL, token TEXT NOT NULL, amount TEXT NOT NULL,
        amount_display TEXT NOT NULL, counterparty TEXT NOT NULL, counterparty_label TEXT, tx_hash TEXT NOT NULL,
        status TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS history_by_account ON history (chain_id, account, created_at);
    `);
  }

  /** Records a broadcast transaction. Recording the same request again replaces it (the latest status wins). */
  record(entry: Omit<HistoryEntry, 'created_at' | 'updated_at' | 'account'> & { account: string }): HistoryEntry {
    const at = this.now().toISOString();
    const existing = this.db.prepare('SELECT created_at FROM history WHERE request_id = ?').get(entry.request_id) as { created_at: string } | undefined;
    const row: HistoryEntry = { ...entry, account: entry.account.toLowerCase(), created_at: existing?.created_at ?? at, updated_at: at };
    this.db.prepare(`INSERT OR REPLACE INTO history (${COLUMNS}) VALUES (${COLUMNS.split(', ').map((c) => `@${c}`).join(', ')})`).run(row);
    return row;
  }

  setStatus(request_id: string, status: HistoryStatus): void {
    this.db.prepare('UPDATE history SET status = ?, updated_at = ? WHERE request_id = ?').run(status, this.now().toISOString(), request_id);
  }

  /** Newest first, for one account on one chain. */
  list(chain_id: number, account: string, limit = 200): HistoryEntry[] {
    return this.db.prepare(`SELECT ${COLUMNS} FROM history WHERE chain_id = ? AND account = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(chain_id, account.toLowerCase(), limit) as HistoryEntry[];
  }

  /** Removes every entry for one chain: a local test chain (Anvil) forgets its transactions when it restarts. */
  clearChain(chain_id: number): number {
    return this.db.prepare('DELETE FROM history WHERE chain_id = ?').run(chain_id).changes;
  }

  /**
   * Base units sent in the last 24 hours per token, keyed by 'eth' or the lower-cased token address: a rolling window, as
   * the MCP gateway's budget is, so the limit cannot be spent at 23:59 and again at 00:01. Transfers and approvals count:
   * R4 already checks an approval's allowance against the daily remainder, and an allowance is money the spender can
   * take, so N approvals to N spenders cannot each get a fresh daily limit. A revoke (amount 0) does not. Everything
   * that may have gone through counts (CONFIRMED, UNVERIFIED and PENDING), so a slow receipt can never free up the
   * daily limit; only a revert does.
   */
  spentToday(chain_id: number, account: string, now: Date = this.now()): Map<string, bigint> {
    const out = new Map<string, bigint>();
    // created_at is an ISO-8601 UTC string, so a string comparison orders it in time.
    const since = new Date(now.getTime() - DAY_MS).toISOString();
    const rows = this.db.prepare(`SELECT token, amount FROM history WHERE chain_id = ? AND account = ? AND created_at > ? AND status != 'FAILED' AND action IN ('TRANSFER_NATIVE', 'TRANSFER_ERC20', 'APPROVE')`)
      .all(chain_id, account.toLowerCase(), since) as Array<{ token: string; amount: string }>;
    for (const r of rows) out.set(r.token, (out.get(r.token) ?? 0n) + BigInt(r.amount));
    return out;
  }
}
