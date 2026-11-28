/**
 * Unlinkability Adversaries (§PHASE 2A.5).
 *
 * Implements:
 * 1. Weak Adversary: Exact key or exact IP clustering.
 * 2. Strong Adversary: Multi-heuristic Union-Find clustering:
 *    - Same API key
 *    - Same IP within temporal window (not a public Tor exit)
 *    - Shared queried address, or the one known sender among several
 *    - Action sequence heuristic (nonce read followed by broadcast)
 *    - Same padded address set (a decoy cohort reused across batches names its account's batches)
 *    - Activity ranking: top-1 guess in a padded batch is its most frequently seen address
 * 3. Collusion Variant: Merges logs across all observers.
 *
 * HARD RULE: Strictly consumes ProviderViewRecord[] only.
 * Runtime schema check validates no ground-truth label fields are accessible.
 */

import type { ProviderViewRecord } from './types.ts';
import { TOR_EXIT_POOL } from './conditions.ts';

export class UnionFind {
  private parent: Map<string, string> = new Map();

  find(item: string): string {
    if (!this.parent.has(item)) {
      this.parent.set(item, item);
      return item;
    }
    const p = this.parent.get(item)!;
    if (p === item) return item;
    const root = this.find(p);
    this.parent.set(item, root);
    return root;
  }

  union(a: string, b: string): void {
    const rootA = this.find(a);
    const rootB = this.find(b);
    if (rootA !== rootB) {
      this.parent.set(rootA, rootB);
    }
  }

  getClusters(): Map<string, string[]> {
    const clusters = new Map<string, string[]>();
    for (const key of this.parent.keys()) {
      const root = this.find(key);
      if (!clusters.has(root)) clusters.set(root, []);
      clusters.get(root)!.push(key);
    }
    return clusters;
  }
}

/**
 * Validates at runtime that the adversary is given ONLY ProviderViewRecords
 * with zero ground-truth label fields.
 */
export function assertProviderViewOnly(records: ProviderViewRecord[]): void {
  const forbiddenKeys = ['userId', 'sessionId', 'isDecoy', 'groundTruth', 'realAddress'];
  for (const r of records) {
    for (const k of forbiddenKeys) {
      if (k in r) {
        throw new Error(`SECURITY VIOLATION: Adversary accessed ground-truth field '${k}'!`);
      }
    }
  }
}

export interface AdversaryClusterResult {
  clusters: Map<string, string[]>; // clusterRoot -> requestIds
  requestToCluster: Map<string, string>; // requestId -> clusterRoot
  top1Guesses: Map<string, string>; // requestId -> guessed real address
}

/**
 * Weak Adversary: Clusters by exact API key or exact source IP.
 */
export function runWeakAdversary(records: ProviderViewRecord[]): AdversaryClusterResult {
  assertProviderViewOnly(records);
  const uf = new UnionFind();
  const byKey = new Map<string, string>();
  const byIp = new Map<string, string>();

  for (const rec of records) {
    uf.find(rec.id);

    // 1. Link by API key
    if (rec.apiKey) {
      if (byKey.has(rec.apiKey)) {
        uf.union(rec.id, byKey.get(rec.apiKey)!);
      } else {
        byKey.set(rec.apiKey, rec.id);
      }
    }

    // 2. Link by IP
    if (rec.sourceIp) {
      if (byIp.has(rec.sourceIp)) {
        uf.union(rec.id, byIp.get(rec.sourceIp)!);
      } else {
        byIp.set(rec.sourceIp, rec.id);
      }
    }
  }

  const clusters = uf.getClusters();
  const requestToCluster = new Map<string, string>();
  for (const [root, members] of clusters.entries()) {
    for (const m of members) {
      requestToCluster.set(m, root);
    }
  }

  return { clusters, requestToCluster, top1Guesses: new Map() };
}

/**
 * Strong Adversary: Union-find clustering using:
 * - API key
 * - IP temporal window (15 minutes), skipped for public Tor exits
 * - Queried address co-occurrence, attributing a multi-address request to its one known sender
 * - Nonce-then-broadcast sequence pattern
 * - Identical padded address set (same decoy cohort)
 * - Top-1 guess in a padded batch: its most frequently seen address
 */
export function runStrongAdversary(
  records: ProviderViewRecord[],
  ipWindowMs = 900_000 // 15 minutes
): AdversaryClusterResult {
  assertProviderViewOnly(records);
  const uf = new UnionFind();

  // Initialize all requests in UnionFind
  for (const r of records) uf.find(r.id);

  // Heuristic 1: Exact API key
  const byKey = new Map<string, string[]>();
  for (const r of records) {
    if (r.apiKey) {
      if (!byKey.has(r.apiKey)) byKey.set(r.apiKey, []);
      byKey.get(r.apiKey)!.push(r.id);
    }
  }
  for (const group of byKey.values()) {
    for (let i = 1; i < group.length; i++) uf.union(group[0]!, group[i]!);
  }

  // Heuristic 2: Same IP within temporal window
  const byIp = new Map<string, ProviderViewRecord[]>();
  for (const r of records) {
    if (r.sourceIp) {
      if (!byIp.has(r.sourceIp)) byIp.set(r.sourceIp, []);
      byIp.get(r.sourceIp)!.push(r);
    }
  }
  // Not for a Tor exit: thousands of users share one, and the exit list is public, so an adversary does not read
  // "same exit, same 15 minutes" as "same user". Chaining on it merges every user into one cluster.
  const torExits = new Set(TOR_EXIT_POOL);
  for (const [ip, group] of byIp.entries()) {
    if (torExits.has(ip)) continue;
    group.sort((a, b) => a.timestamp - b.timestamp);
    for (let i = 0; i < group.length - 1; i++) {
      for (let j = i + 1; j < group.length; j++) {
        if (group[j]!.timestamp - group[i]!.timestamp <= ipWindowMs) {
          uf.union(group[i]!.id, group[j]!.id);
        } else {
          break; // Since sorted by timestamp
        }
      }
    }
  }

  // Heuristic 3: Shared queried address (when not masked by decoys).
  // A request naming several addresses (a gas estimate's from/to, a decoy-padded read) is attributed to the one of them
  // this observer has seen send a transaction: a provider recovers the sender of every raw transaction it relays.
  const senders = new Set(records.filter((r) => r.method === 'eth_sendRawTransaction').flatMap((r) => r.addressParams));
  const ownAddress = (r: ProviderViewRecord): string | undefined => {
    const own = r.addressParams.length === 1 ? r.addressParams : r.addressParams.filter((a) => senders.has(a.toLowerCase()));
    return own.length === 1 ? own[0]!.toLowerCase() : undefined;
  };
  const byAddress = new Map<string, string[]>();
  for (const r of records) {
    const addr = ownAddress(r);
    if (addr) {
      if (!byAddress.has(addr)) byAddress.set(addr, []);
      byAddress.get(addr)!.push(r.id);
    }
  }
  for (const group of byAddress.values()) {
    for (let i = 1; i < group.length; i++) uf.union(group[0]!, group[i]!);
  }

  // Heuristic 4: Action Sequence (Nonce read of X followed by Broadcast mentioning X within 60s)
  const nonceReads = records.filter(
    (r) => r.method === 'eth_getTransactionCount' && r.addressParams.length >= 1
  );
  const broadcasts = records.filter((r) => r.method === 'eth_sendRawTransaction');

  for (const nr of nonceReads) {
    for (const bc of broadcasts) {
      const dt = bc.timestamp - nr.timestamp;
      if (dt >= 0 && dt <= 60_000) {
        // Check if any address in nonce read appears in broadcast
        for (const addr of nr.addressParams) {
          if (bc.addressParams.includes(addr) || bc.method.includes(addr.slice(2, 10))) {
            uf.union(nr.id, bc.id);
          }
        }
      }
    }
  }

  // Heuristic 5: Same padded address set. A batch naming several addresses is padded with decoys; when a wallet reuses
  // its decoy cohort, every batch it sends names the same set, which links those batches to one account (though not to
  // which of the addresses it is).
  const bySet = new Map<string, string[]>();
  for (const r of records) {
    if (!r.method.startsWith('batch[') || r.addressParams.length < 2) continue;
    const key = r.addressParams.map((a) => a.toLowerCase()).sort().join(',');
    if (!bySet.has(key)) bySet.set(key, []);
    bySet.get(key)!.push(r.id);
  }
  for (const group of bySet.values()) {
    for (let i = 1; i < group.length; i++) uf.union(group[0]!, group[i]!);
  }

  // Heuristic 6: Decoy Intersection across requests
  // For requests that have multiple addressParams (decoy-padded reads),
  // count address frequencies per IP or per temporal cluster
  const addressFrequency = new Map<string, number>();
  for (const r of records) {
    for (const a of r.addressParams) {
      const low = a.toLowerCase();
      addressFrequency.set(low, (addressFrequency.get(low) || 0) + 1);
    }
  }

  // For decoy-padded requests, guess top-1 real address as the highest frequency address
  const top1Guesses = new Map<string, string>();
  for (const r of records) {
    const own = ownAddress(r);
    if (own) {
      top1Guesses.set(r.id, own);
    } else if (r.addressParams.length > 1) {
      let bestAddr = r.addressParams[0]!;
      let bestCount = -1;
      for (const a of r.addressParams) {
        const count = addressFrequency.get(a.toLowerCase()) || 0;
        if (count > bestCount) {
          bestCount = count;
          bestAddr = a;
        }
      }
      top1Guesses.set(r.id, bestAddr.toLowerCase());
    }
  }

  const clusters = uf.getClusters();
  const requestToCluster = new Map<string, string>();
  for (const [root, members] of clusters.entries()) {
    for (const m of members) {
      requestToCluster.set(m, root);
    }
  }

  return { clusters, requestToCluster, top1Guesses };
}

/**
 * Collusion Adversary: Merges provider-view records from all role observers
 * and executes strong adversary clustering.
 */
export function runCollusionAdversary(
  allRoleRecords: ProviderViewRecord[]
): AdversaryClusterResult {
  return runStrongAdversary(allRoleRecords);
}

