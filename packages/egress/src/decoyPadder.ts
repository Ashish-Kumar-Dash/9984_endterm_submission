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

import { randomBytes } from 'node:crypto';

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
 * In-memory pool of active transacting addresses.
 */
export class ActiveDecoyPool {
  private readonly addresses: Set<string>;
  private readonly ring: string[];
  private readonly capacity: number;

  constructor(initialAddresses: readonly string[] = ACTIVE_SEPOLIA_DECOYS, capacity = 256) {
    this.capacity = capacity;
    this.addresses = new Set(initialAddresses.map((a) => a.toLowerCase().trim()));
    this.ring = Array.from(this.addresses);
  }

  ingest(candidates: string[]): void {
    for (const raw of candidates) {
      if (!raw || typeof raw !== 'string') continue;
      const lower = raw.toLowerCase().trim();
      if (/^0x[0-9a-fA-F]{40}$/.test(lower) && !this.addresses.has(lower)) {
        if (this.ring.length >= this.capacity) {
          const removed = this.ring.shift();
          if (removed) this.addresses.delete(removed);
        }
        this.addresses.add(lower);
        this.ring.push(lower);
      }
    }
  }

  ingestBlock(block: any): void {
    if (!block || !Array.isArray(block.transactions)) return;
    const addrs: string[] = [];
    for (const tx of block.transactions) {
      if (typeof tx === 'object' && tx !== null) {
        if (typeof tx.from === 'string') addrs.push(tx.from);
        if (typeof tx.to === 'string') addrs.push(tx.to);
      }
    }
    this.ingest(addrs);
  }

  sample(k: number, excludeAddress: string): string[] {
    const exclude = excludeAddress.toLowerCase().trim();
    const candidates = this.ring.filter((a) => a !== exclude);
    if (candidates.length === 0) return [];

    const needed = Math.min(k, candidates.length);
    const pool = [...candidates];
    const sampled: string[] = [];

    // Fisher-Yates partial shuffle
    for (let i = 0; i < needed; i++) {
      const idx = Math.floor(Math.random() * (pool.length - i)) + i;
      const temp = pool[i]!;
      pool[i] = pool[idx]!;
      pool[idx] = temp;
      sampled.push(pool[i]!);
    }

    return sampled;
  }

  size(): number {
    return this.ring.length;
  }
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

export class DecoyPadder {
  private readonly pool: ActiveDecoyPool;
  private readonly sessionCohorts: Map<string, string[]> = new Map();

  constructor(pool?: ActiveDecoyPool) {
    this.pool = pool ?? new ActiveDecoyPool();
  }

  getPool(): ActiveDecoyPool {
    return this.pool;
  }

  /**
   * Resets the sticky session cohort for a session/circuit (called on newCircuitSession or account switch).
   */
  resetSessionCohort(sessionId?: string): void {
    if (sessionId) {
      this.sessionCohorts.delete(sessionId);
    } else {
      this.sessionCohorts.clear();
    }
  }

  /**
   * Returns a persistent cohort of k-1 active decoys for this session/account, ensuring that
   * across multiple queries in a session, all k addresses appear with identical frequencies,
   * eliminating single-address frequency/intersection attacks.
   */
  getCohort(realAddress: string, k = 8, sessionId = 'default'): string[] {
    const key = `${sessionId}:${realAddress.toLowerCase()}`;
    const decoysNeeded = Math.max(1, k - 1);
    const existing = this.sessionCohorts.get(key);
    if (existing && existing.length === decoysNeeded) {
      return existing;
    }
    const sampled = this.pool.sample(decoysNeeded, realAddress);
    this.sessionCohorts.set(key, sampled);
    return sampled;
  }

  /**
   * Identifies single JSON-RPC queries that leak the user's account address:
   * eth_getBalance, eth_getTransactionCount, eth_getCode.
   */
  isCandidate(req: any): boolean {
    if (!req || typeof req !== 'object' || Array.isArray(req)) return false;
    const method = req.method;
    if (
      method !== 'eth_getBalance' &&
      method !== 'eth_getTransactionCount' &&
      method !== 'eth_getCode'
    ) {
      return false;
    }
    const addr = req.params?.[0];
    return typeof addr === 'string' && /^0x[0-9a-fA-F]{40}$/.test(addr.trim());
  }

  /**
   * Builds a JSON-RPC batch of k requests containing the real request and k-1 decoys,
   * shuffled so the real request position is uniformly distributed across [0, k-1].
   */
  pad(req: any, k = 8, sessionId?: string): PaddedBatch {
    const realAddress = (req.params[0] as string).toLowerCase().trim();
    const realId = req.id;
    const decoys = this.getCohort(realAddress, k, sessionId);

    const method = req.method;
    const paramsTail = Array.isArray(req.params) ? req.params.slice(1) : ['latest'];

    const requests: any[] = [];
    const used = new Set<number>();
    const freshId = (): number => {
      let id = randomId();
      while (used.has(id)) id = randomId();
      used.add(id);
      return id;
    };

    // 1. Real request, under a fresh id like every decoy
    const sentId = freshId();
    requests.push({
      jsonrpc: '2.0',
      id: sentId,
      method,
      params: [realAddress, ...paramsTail],
    });

    // 2. Decoy requests
    for (const decoyAddr of decoys) {
      requests.push({
        jsonrpc: '2.0',
        id: freshId(),
        method,
        params: [decoyAddr, ...paramsTail],
      });
    }

    // 3. Shuffle batch in-place
    for (let i = requests.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const temp = requests[i]!;
      requests[i] = requests[j]!;
      requests[j] = temp;
    }

    return {
      batch: requests,
      realId,
      sentId,
      targetAddress: realAddress,
    };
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
