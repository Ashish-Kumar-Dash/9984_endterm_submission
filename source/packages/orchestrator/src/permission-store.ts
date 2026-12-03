/**
 * Session permissions in the vault (docs/session-permissions.md): each delegation the user granted, after K6 checked it,
 * with the scope code decoded from it. Not secret (it goes on chain at the first automatic payment), but its integrity
 * matters, so it lives in the encrypted vault beside the history.
 *
 * One live permission per account, chain, token and recipient. Granting a second for the same token and recipient
 * while one is live is refused: revoke first. Different tokens or recipients stack, each with its own Revoke.
 */
import type { Db } from 'better-sqlite3-multiple-ciphers';
import { delegationHash, type Delegation, type PermissionScope } from '@acl/builder';
import { getAddress, isAddressEqual, type Address, type Hex } from 'viem';

/** ACTIVE: granted and not revoked. EXPIRED: past its expiry (computed on read). REVOKED: disableDelegation mined. */
export type PermissionStatus = 'ACTIVE' | 'EXPIRED' | 'REVOKED';

export interface PermissionRecord {
  /** The delegation hash (what `disabledDelegations` and the enforcers key on). */
  id: Hex;
  chain_id: number;
  account: Address;
  /** How it was granted: our typed data signed by the wallet, or a delegation the wallet built (ERC-7715). */
  via: 'TYPED_DATA' | 'ERC7715';
  /** What the user approved. For ERC-7715 with a recipient, the recipient is bound off chain (`recipient_onchain` false). */
  scope: PermissionScope;
  delegation: Delegation;
  recipient_onchain: boolean;
  /** The token as the grant showed it, so the list and a revoke can show the limit in units. */
  asset?: { symbol: string; decimals?: number | undefined } | undefined;
  request_id: string;
  status: PermissionStatus;
  granted_at: string;
  revoked_at?: string | undefined;
  revoke_tx?: Hex | undefined;
}

type Row = { id: string; chain_id: number; account: string; via: string; scope: string; delegation: string; recipient_onchain: number; asset: string | null; request_id: string; status: string; granted_at: string; revoked_at: string | null; revoke_tx: string | null };

const toJson = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? { $big: x.toString() } : x));
const fromJson = <T>(s: string): T => JSON.parse(s, (_, x) => (x && typeof x === 'object' && typeof x.$big === 'string' ? BigInt(x.$big) : x)) as T;
const sameToken = (a: PermissionScope['token'], b: PermissionScope['token']): boolean =>
  a === 'ETH' || b === 'ETH' ? a === b : isAddressEqual(a, b);
const sameRecipient = (a: PermissionScope['recipient'], b: PermissionScope['recipient']): boolean =>
  a === null || b === null ? a === b : isAddressEqual(a, b);

export class PermissionStore {
  private readonly db: Db;
  private readonly now: () => Date;

  /** Called by `Vault` once the database is keyed. */
  constructor(db: Db, now: () => Date) {
    this.db = db;
    this.now = now;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS permissions (
        id TEXT PRIMARY KEY, chain_id INTEGER NOT NULL, account TEXT NOT NULL, via TEXT NOT NULL, scope TEXT NOT NULL,
        delegation TEXT NOT NULL, recipient_onchain INTEGER NOT NULL, asset TEXT, request_id TEXT NOT NULL, status TEXT NOT NULL,
        granted_at TEXT NOT NULL, revoked_at TEXT, revoke_tx TEXT
      );
      CREATE INDEX IF NOT EXISTS permissions_by_account ON permissions (chain_id, account, granted_at);
    `);
  }

  private toRecord(r: Row, nowSec: number): PermissionRecord {
    const scope = fromJson<PermissionScope>(r.scope);
    const status: PermissionStatus = r.status === 'REVOKED' ? 'REVOKED' : nowSec >= scope.expiry ? 'EXPIRED' : 'ACTIVE';
    return {
      id: r.id as Hex, chain_id: r.chain_id, account: getAddress(r.account), via: r.via as PermissionRecord['via'], scope,
      delegation: fromJson<Delegation>(r.delegation), recipient_onchain: r.recipient_onchain === 1, ...(r.asset ? { asset: JSON.parse(r.asset) } : {}), request_id: r.request_id, status,
      granted_at: r.granted_at, ...(r.revoked_at ? { revoked_at: r.revoked_at } : {}), ...(r.revoke_tx ? { revoke_tx: r.revoke_tx as Hex } : {}),
    };
  }

  /** Newest first, with EXPIRED computed for `nowSec`. */
  list(chain_id: number, account: string, nowSec: number): PermissionRecord[] {
    const rows = this.db.prepare('SELECT * FROM permissions WHERE chain_id = ? AND account = ? ORDER BY granted_at DESC, rowid DESC').all(chain_id, account.toLowerCase()) as Row[];
    return rows.map((r) => this.toRecord(r, nowSec));
  }

  /** All live permissions for this account and chain (newest first). */
  activeAll(chain_id: number, account: string, nowSec: number): PermissionRecord[] {
    return this.list(chain_id, account, nowSec).filter((r) => r.status === 'ACTIVE');
  }

  /** The newest live permission for this account and chain, or null. */
  active(chain_id: number, account: string, nowSec: number): PermissionRecord | null {
    return this.activeAll(chain_id, account, nowSec)[0] ?? null;
  }

  get(id: string, nowSec: number): PermissionRecord | null {
    const r = this.db.prepare('SELECT * FROM permissions WHERE id = ?').get(id.toLowerCase()) as Row | undefined;
    return r ? this.toRecord(r, nowSec) : null;
  }

  add(rec: Omit<PermissionRecord, 'id' | 'status' | 'granted_at'>): PermissionRecord {
    const nowSec = Math.floor(this.now().getTime() / 1000);
    const live = this.activeAll(rec.chain_id, rec.account, Math.min(nowSec, rec.scope.start));
    if (live.some((r) => sameToken(r.scope.token, rec.scope.token) && sameRecipient(r.scope.recipient, rec.scope.recipient))) {
      throw new Error('a permission for this token and recipient is already live; revoke it first');
    }
    const id = delegationHash(rec.delegation).toLowerCase();
    const granted_at = this.now().toISOString();
    this.db.prepare('INSERT INTO permissions (id, chain_id, account, via, scope, delegation, recipient_onchain, asset, request_id, status, granted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, rec.chain_id, rec.account.toLowerCase(), rec.via, toJson(rec.scope), toJson(rec.delegation), rec.recipient_onchain ? 1 : 0, rec.asset ? JSON.stringify({ symbol: rec.asset.symbol, decimals: rec.asset.decimals }) : null, rec.request_id, 'ACTIVE', granted_at);
    return this.get(id, rec.scope.start)!;
  }

  /** `tx` is null when the chain already had it disabled and the app sent nothing (BUGS #109). */
  markRevoked(id: string, tx: Hex | null): void {
    this.db.prepare("UPDATE permissions SET status = 'REVOKED', revoked_at = ?, revoke_tx = ? WHERE id = ?").run(this.now().toISOString(), tx, id.toLowerCase());
  }
}
