/**
 * Active Decoy Padder for JSON-RPC Reads (§PHASE 2B.5).
 *
 * Protects account address privacy by padding single-address reads
 * (eth_getBalance, eth_getTransactionCount, eth_getCode) into a JSON-RPC
 * batch of k addresses (default k=8: 1 real target + 7 active decoys).
 *
 * The decoys are drawn from active accounts that recently sent transactions on
 * Sepolia, making the user's address indistinguishable from other active accounts
 * to the remote read node.
 *
 * The gateway demuxes the batch response and returns only the real answer
 * to the caller.
 */

import { randomBytes, randomInt } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Verified active Sepolia accounts and transacting addresses.
 * Used as the initial seed for the in-memory active decoy pool.
 */
export const ACTIVE_SEPOLIA_DECOYS: readonly string[] = [
  '0xf80fc4571870f53a30dd1b55f0cdb5260e13fecc',
  '0x001706828189504f67ebce340139d7a5fb4594b8',
  '0x738f9ccd00dbd23e2eed1696f682b4254d692e07',
  '0x00f5f5744e4ea3989a7c67013e88261ff3d9649a',
  '0xcec048be2bb61993d6ac7e03cd26a2323d8ca0dd',
  '0x00a4fe4c6aaa0729d7699c387e7f281dd64afa2a',
  '0x46dee90e70e49fb3efd83ca9b3249fb490631b89',
  '0x00aed28667cc89d32e8b758f95e0b521afdcb876',
  '0x25da8bfcd391841ddc5e7ee2c46dbfbd17a09503',
  '0xbc48fed343e7db06318ba83814a7fa2dade7e505',
  '0xfff1ec5995c5e5c3fed9d34edcb4156f3a973cb0',
  '0x42ed97b6b3f0249db3222ff44f42ce1ae7af8dd3',
  '0x6f2b0686c7b5a831fae9073e3c403530a4e64bc3',
  '0x6c8c026d0f966defc937b9d536fe07f5915d14ad',
  '0x9fbab94921d3832bbb2fd3b93a06f17be2d1845d',
  '0xb77a7a4583e9dd6eaf2f1a845a3915ebdff2e395',
  '0x0df7e3da0337befc8e604e532498f8bc3ece0b82',
  '0xfb9eb756a1a5883f17c5894643d99aa437ed513d',
  '0x46116f6892462cbd55c8c1c4497992519f5e03f5',
  '0xc2fece2c0fd2592593f6018183721fb8c3460c19',
  '0xe6cb61bda0681f1642ae345edcf6b30819de8181',
  '0x8ca045450dec3cea547a8a00b7abea7efa4b7720',
  '0x14a730f64980003df6f82f70c6083cf31e25b5e7',
  '0x7da0da917b7ba2b624b83ef485ecbdde6d97bbec',
  '0xfd9265bb88101dc214df471b6251969be01910b1',
  '0x6e7dfc666514bdd1fc2903cd2e19e8c006077d8c',
  '0xe87b33128c93cbca0398fe4e5b577ed861a59f79',
  '0xd87873fa7b1a62c947ca7b3c2ae31ad356268cd6',
  '0x5157592a233a7a8dc95b7eb916850681aaf1f098',
  '0x87106f13ab0c9cfb4f9c3aaaab581bda80980174',
  '0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45',
  '0x7a250d5630b4cf539739df2c5dacb4c659f2488d',
];

/**
 * Pool of addresses that recently sent a transaction on this chain: what a decoy must look like, since the user is an
 * account that sends transactions too.
 *
 * Two kinds of entry. `live` ones come from blocks the gateway fetched itself (RpcBackendManager.refreshDecoyPool):
 * senders only, because a recipient is often a contract (a token, a router), which answers eth_getCode and
 * eth_getTransactionCount unlike any wallet. `seed` entries are ACTIVE_SEPOLIA_DECOYS, a list published in this repo, so
 * a read node can drop them and see the real address (privacy audit 2026-11-19). Seeds are only a last resort, for
 * when no block could be read: sample() takes live addresses first, and `liveSize()` says whether it could.
 */
export class ActiveDecoyPool {
  private readonly addresses: Set<string>;
  private readonly ring: string[];
  private readonly seeds: Set<string>;
  private readonly capacity: number;

  constructor(initialAddresses: readonly string[] = ACTIVE_SEPOLIA_DECOYS, capacity = 512) {
    this.capacity = capacity;
    this.seeds = new Set(initialAddresses.map((a) => a.toLowerCase().trim()));
    this.addresses = new Set();
    this.ring = [];
  }

  ingest(candidates: string[]): void {
    for (const raw of candidates) {
      if (!raw || typeof raw !== 'string') continue;
      const lower = raw.toLowerCase().trim();
      if (!/^0x[0-9a-f]{40}$/.test(lower)) continue;
      // Seen again: move it to the fresh end, so the ring keeps the most recently active senders.
      if (this.addresses.has(lower)) this.ring.splice(this.ring.indexOf(lower), 1);
      else if (this.ring.length >= this.capacity) this.addresses.delete(this.ring.shift()!);
      this.addresses.add(lower);
      this.ring.push(lower);
    }
  }

  /** Senders of a block fetched with full transactions (`eth_getBlockByNumber(tag, true)`). Hashes are skipped. */
  ingestBlock(block: any): void {
    if (!block || !Array.isArray(block.transactions)) return;
    const senders: string[] = [];
    for (const tx of block.transactions) if (tx && typeof tx === 'object' && typeof tx.from === 'string') senders.push(tx.from);
    this.ingest(senders);
  }

  isLive(address: string): boolean {
    return this.addresses.has(address.toLowerCase().trim());
  }

  /** `k` distinct addresses other than `excludeAddress`: live ones first, seeds only to make up a shortfall. */
  sample(k: number, excludeAddress: string): string[] {
    const exclude = excludeAddress.toLowerCase().trim();
    const live = this.ring.filter((a) => a !== exclude);
    const picked = pick(live, k);
    if (picked.length < k) picked.push(...pick([...this.seeds].filter((a) => a !== exclude && !this.addresses.has(a)), k - picked.length));
    return picked;
  }

  /** Live addresses (from fetched blocks). */
  liveSize(): number {
    return this.ring.length;
  }

  size(): number {
    return this.ring.length + [...this.seeds].filter((a) => !this.addresses.has(a)).length;
  }
}

/** `n` distinct items of `from`, uniformly, from a CSPRNG (a read node must not predict which slot is real). */
function pick<T>(from: readonly T[], n: number): T[] {
  const pool = [...from];
  const count = Math.min(n, pool.length);
  for (let i = 0; i < count; i++) {
    const j = randomInt(i, pool.length);
    [pool[i], pool[j]] = [pool[j]!, pool[i]!];
  }
  return pool.slice(0, count);
}

/**
 * Where an account's cohort lives between runs. Without it a restart draws a new cohort, and a read node that keeps
 * logs intersects them: the real address is in every cohort, a decoy in one, so two runs are enough to find it.
 */
export interface DecoyCohortStore {
  load(): Record<string, string[]>;
  save(cohorts: Record<string, string[]>): void;
}

/** A cohort store in a JSON file, readable by its owner only. A missing or unreadable file is an empty store. */
export function fileCohortStore(path: string): DecoyCohortStore {
  return {
    load: () => {
      try {
        const data = JSON.parse(readFileSync(path, 'utf8'));
        return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
      } catch {
        return {};
      }
    },
    save: (cohorts) => {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, JSON.stringify(cohorts), { mode: 0o600 });
    },
  };
}

export interface PaddedBatch {
  batch: any[];
  /** The caller's own id, put back on the answer. */
  realId: unknown;
  /** The id the real request carries in the batch: random, the same shape as every decoy's. */
  sentId: number;
  targetAddress: string;
}

/**
 * A fresh JSON-RPC id. Every request in a padded batch, the real one included, gets one, so the read node cannot pick
 * out the real request by its id (the caller's id is usually a small counter, a decoy's would otherwise be new).
 */
function randomId(): number {
  return randomBytes(6).readUIntBE(0, 6); // below 2^48, a safe integer
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
/** ERC-20 reads whose first argument is the owner: balanceOf(owner), allowance(owner, spender). */
const OWNER_FIRST_SELECTORS = new Set(['0x70a08231', '0xdd62ed3e']);
const ADDRESS_WORD = /^0{24}([0-9a-fA-F]{40})$/;

/** The account a read names, and how to name another account in its place; null if it is not a paddable read. */
function paddableRead(req: any): { address: string; withAddress: (a: string) => any } | null {
  if (!req || typeof req !== 'object' || Array.isArray(req) || !Array.isArray(req.params)) return null;
  const params: unknown[] = req.params;
  if (
    req.method === 'eth_getBalance' ||
    req.method === 'eth_getTransactionCount' ||
    req.method === 'eth_getCode' ||
    req.method === 'eth_getProof'
  ) {
    const addr = params[0];
    if (typeof addr !== 'string' || !ADDRESS.test(addr.trim())) return null;
    return { address: addr.trim().toLowerCase(), withAddress: (a) => ({ ...req, params: [a, ...params.slice(1)] }) };
  }
  if (req.method === 'eth_call') {
    const call = params[0] as Record<string, unknown> | undefined;
    if (!call || typeof call !== 'object') return null;
    const field = typeof call.data === 'string' ? 'data' : typeof call.input === 'string' ? 'input' : null;
    if (!field) return null;
    const data = (call[field] as string).toLowerCase();
    const selector = data.slice(0, 10);
    if (!OWNER_FIRST_SELECTORS.has(selector)) return null;
    const owner = ADDRESS_WORD.exec(data.slice(10, 74))?.[1];
    if (!owner) return null;
    const address = `0x${owner}`;
    // A `from` that names the owner would name it in every decoy too: swapped with the owner.
    const from = typeof call.from === 'string' ? call.from.toLowerCase() : undefined;
    return {
      address,
      withAddress: (a) => ({
        ...req,
        params: [{ ...call, [field]: `${selector}${'0'.repeat(24)}${a.slice(2)}${data.slice(74)}`, ...(from === address ? { from: a } : {}) }, ...params.slice(1)],
      }),
    };
  }
  return null;
}

export class DecoyPadder {
  private readonly pool: ActiveDecoyPool;
  private readonly store: DecoyCohortStore | undefined;
  private cohorts: Map<string, string[]> | null = null;
  /** Accounts whose cohort is in the store (drawn from live senders). */
  private stored = new Set<string>();

  constructor(pool?: ActiveDecoyPool, opts: { store?: DecoyCohortStore } = {}) {
    this.pool = pool ?? new ActiveDecoyPool();
    this.store = opts.store;
  }

  getPool(): ActiveDecoyPool {
    return this.pool;
  }

  private all(): Map<string, string[]> {
    if (!this.cohorts) {
      this.cohorts = new Map(Object.entries(this.store?.load() ?? {}).filter(([, v]) => Array.isArray(v) && v.every((a) => typeof a === 'string' && ADDRESS.test(a))));
      this.stored = new Set(this.cohorts.keys());
    }
    return this.cohorts;
  }

  /**
   * Called on every account connect (RpcBackendManager.newCircuitSession). Cohorts are keyed by account and are NOT
   * dropped: a new cohort per session is exactly what an intersection attack needs. With a store, the next use reads
   * it again; without one, the cohorts held in memory stay.
   */
  resetSessionCohort(_sessionId?: string): void {
    if (!this.store) return;
    this.cohorts = null;
    this.stored.clear();
  }

  /**
   * The k-1 decoys that go with `realAddress`, the same set every time, so the real address appears exactly as often as
   * each decoy and intersecting batches leaves all k. Drawn once from live senders and stored. A cohort that had to
   * use seed addresses (no block read yet) is not stored, and is drawn again once live senders are known.
   */
  getCohort(realAddress: string, k = 8, _sessionId?: string): string[] {
    const key = realAddress.toLowerCase().trim();
    const needed = Math.max(1, k - 1);
    const all = this.all();
    const existing = all.get(key);
    // Kept while it is a live (or stored) cohort, and also while nothing better can be drawn: a cohort that changes on
    // every read is the intersection attack's best case.
    if (existing && existing.length === needed && (this.stored.has(key) || existing.every((a) => this.pool.isLive(a)) || this.pool.liveSize() < needed)) {
      if (!this.stored.has(key) && existing.every((a) => this.pool.isLive(a))) this.persist(key);
      return existing;
    }
    const sampled = this.pool.sample(needed, key);
    all.set(key, sampled);
    if (sampled.length === needed && sampled.every((a) => this.pool.isLive(a))) this.persist(key);
    return sampled;
  }

  private persist(key: string): void {
    if (!this.store) return;
    const saved = this.store.load();
    saved[key] = this.all().get(key)!;
    this.store.save(saved);
    this.stored.add(key);
  }

  /**
   * Reads that name the user's account and can be asked for other accounts in the same breath: eth_getBalance,
   * eth_getTransactionCount, eth_getCode, and the ERC-20 owner reads balanceOf / allowance (as eth_call).
   */
  isCandidate(req: any): boolean {
    return paddableRead(req) !== null;
  }

  /**
   * Builds a JSON-RPC batch of k requests containing the real request and k-1 decoys,
   * shuffled so the real request position is uniformly distributed across [0, k-1].
   */
  pad(req: any, k = 8, sessionId?: string): PaddedBatch {
    const read = paddableRead(req);
    if (!read) throw new Error('DecoyPadder.pad: not a paddable read');
    const realId = req.id;
    const used = new Set<number>();
    const freshId = (): number => {
      let id = randomId();
      while (used.has(id)) id = randomId();
      used.add(id);
      return id;
    };
    const sentId = freshId();
    const requests = [
      { jsonrpc: '2.0', ...read.withAddress(read.address), id: sentId },
      ...this.getCohort(read.address, k, sessionId).map((a) => ({ jsonrpc: '2.0', ...read.withAddress(a), id: freshId() })),
    ];
    return { batch: pick(requests, requests.length), realId, sentId, targetAddress: read.address };
  }

  /**
   * Demuxes a batch response from the read node: the answer to the real request, under the caller's own id.
   * With no answer carrying the real request's id this is an error, never another item: any other item answers a
   * decoy's address.
   */
  demux(response: any, padded: Pick<PaddedBatch, 'realId' | 'sentId'>): any {
    if (!Array.isArray(response)) {
      // If the provider returned a non-array response (e.g. gateway error), return as-is
      return response;
    }

    for (const item of response) {
      if (item && typeof item === 'object' && item.id === padded.sentId) {
        return { ...item, id: padded.realId ?? null };
      }
    }

    return {
      jsonrpc: '2.0',
      id: padded.realId ?? null,
      error: { code: -32603, message: 'Internal error: decoy demux missing response for original id' },
    };
  }
}
