/**
 * Cross-checking public RPC answers (§5.14, Tier 2).
 *
 * Without Helios, a public node's answer is unverified: one lying node could report a false balance, contract code,
 * `eth_call` result (price feeds, token balances) or receipt (K6). Asking a second, independent provider the same
 * question turns "trust one node" into "trust that two independent operators do not tell the same lie". It is not a
 * proof: two colluding (or both compromised) providers still pass. Helios (Tier 1) is the only VERIFIED tier.
 *
 * Pure functions only; `RpcBackendManager` does the I/O.
 */

/** State reads whose last param is a block tag: compared, and re-asked at one pinned block if the heads differ. */
const BLOCK_TAG_INDEX: Readonly<Record<string, number>> = {
  eth_getBalance: 1,
  eth_getTransactionCount: 1,
  eth_getCode: 1,
  eth_call: 1,
  eth_getProof: 2,
};

/** Lookups by hash: a provider that has not indexed the transaction yet answers null, which is not a disagreement. */
const HASH_LOOKUPS: ReadonlySet<string> = new Set(['eth_getTransactionReceipt', 'eth_getTransactionByHash']);

/**
 * Fields that must be present on both sides and equal. Providers add optional fields of their own
 * (`blockTimestamp`, `blobGasUsed`, ...) and order keys differently; those differences are not lies.
 */
const CORE_KEYS: ReadonlySet<string> = new Set([
  'from', 'to', 'value', 'input', 'data', 'status', 'logs', 'address', 'topics', 'blockHash', 'blockNumber',
  'transactionHash', 'hash', 'nonce', 'contractAddress', 'chainId', 'type', 'gas', 'gasUsed',
]);

export function isCrossChecked(method: unknown): boolean {
  return typeof method === 'string' && (method in BLOCK_TAG_INDEX || HASH_LOOKUPS.has(method));
}

export function isHashLookup(method: string): boolean {
  return HASH_LOOKUPS.has(method);
}

/** True if the request asks about the moving head (`latest`, `pending`, or no tag), so two providers may differ. */
export function isHeadRelative(req: { method?: unknown; params?: unknown }): boolean {
  const idx = typeof req.method === 'string' ? BLOCK_TAG_INDEX[req.method] : undefined;
  if (idx === undefined) return false;
  const tag = Array.isArray(req.params) ? req.params[idx] : undefined;
  return tag === undefined || tag === 'latest' || tag === 'pending';
}

/** The same request asked at one block number (hex), so providers at different heads can be compared. */
export function pinToBlock<T extends { method?: unknown; params?: unknown }>(req: T, blockHex: string): T {
  const idx = typeof req.method === 'string' ? BLOCK_TAG_INDEX[req.method] : undefined;
  if (idx === undefined) return req;
  const params = Array.isArray(req.params) ? [...req.params] : [];
  while (params.length < idx) params.push(undefined);
  params[idx] = blockHex;
  return { ...req, params };
}

const norm = (v: unknown): unknown => (typeof v === 'string' && /^0x/i.test(v) ? v.toLowerCase() : v);

/** Two JSON-RPC results say the same thing (see CORE_KEYS for what may differ). */
export function sameAnswer(a: unknown, b: unknown): boolean {
  a = norm(a);
  b = norm(b);
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return a === b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bb = b as unknown[];
    return a.length === bb.length && a.every((x, i) => sameAnswer(x, bb[i]));
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  for (const k of new Set([...Object.keys(ao), ...Object.keys(bo)])) {
    const inA = k in ao;
    const inB = k in bo;
    if (inA && inB) {
      if (!sameAnswer(ao[k], bo[k])) return false;
    } else if (CORE_KEYS.has(k)) {
      return false;
    }
  }
  return true;
}

/** Fields a transaction gets when it is mined: null in a pending one (`eth_getTransactionByHash`). */
const MINED_FIELDS: ReadonlySet<string> = new Set(['blockHash', 'blockNumber', 'transactionIndex']);
const isTxObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isMined = (tx: Record<string, unknown>) => tx.blockHash !== null && tx.blockHash !== undefined;

/**
 * One provider reports the transaction mined and the other still pending: a node a block behind, not a lie. Without
 * this the two answers differ in blockHash/blockNumber, the cross-check fails closed, and every poll for a transaction
 * that has just been mined gets a 503.
 */
export function minedOnOneSide(a: unknown, b: unknown): boolean {
  return isTxObject(a) && isTxObject(b) && isMined(a) !== isMined(b);
}

/**
 * The same transaction on both sides, apart from what mining adds: the core fields (sender, recipient, value, input,
 * nonce, ...) must still be present on both and equal. `gasPrice` is left out with the rest of the non-core fields,
 * since a node reports the fee cap while pending and the price paid once mined.
 */
export function samePendingTransaction(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const core = (tx: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(tx).filter(([k]) => CORE_KEYS.has(k) && !MINED_FIELDS.has(k)));
  return sameAnswer(core(a), core(b));
}

/** The transaction reported as still pending: neither side's block is passed on until both have it. */
export function asPending(tx: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...tx };
  for (const k of MINED_FIELDS) out[k] = null;
  return out;
}
