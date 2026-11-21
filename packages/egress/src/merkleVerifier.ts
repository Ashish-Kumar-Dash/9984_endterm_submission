/**
 * @experimental Standalone MPT proof verifier for eth_getProof responses (not wired into Tier 2 fallback).
 * Tier 2 is only active when Helios (Tier 1) is unavailable, so no trusted Helios stateRoot exists during Tier 2.
 * Merkle Patricia Trie verifier for eth_getProof responses.
 *
 * Verifies account and storage proofs returned by `eth_getProof` against a
 * Helios-anchored state root, implementing fail-closed verification: if the
 * MPT proof doesn't match the trusted state root the response is rejected.
 *
 * No new npm dependencies — only viem types/keccak256 and Node built-ins.
 */

import { keccak256, type Address, type Hex } from 'viem';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface AccountProofResult {
  verified: boolean;
  stateRoot: `0x${string}`;
  balance?: bigint;
  nonce?: bigint;
  storageHash?: `0x${string}`;
  codeHash?: `0x${string}`;
  reason?: string;
}

export interface StorageProofResult {
  verified: boolean;
  value: `0x${string}`;
  reason?: string;
}

export interface MerkleVerifierConfig {
  /** Source-of-truth for state roots, e.g. http://127.0.0.1:8546 */
  heliosRpcUrl?: string;
  /** Direct trusted state root (e.g. from consensus beacon checkpoint or cross-checked block header) */
  trustedStateRoot?: Hex;
  /** The untrusted node being verified */
  executionRpcUrl?: string;
  /** Optional custom RPC dispatcher (e.g. routing through CentralEgress) */
  dispatcher?: (url: string, method: string, params: unknown[]) => Promise<unknown>;
}

// ---------------------------------------------------------------------------
// Minimal RLP decoder
// ---------------------------------------------------------------------------

type RlpDecoded = Uint8Array | RlpDecoded[];

/**
 * Minimal RLP decoder. Handles:
 *  - Single byte values (0x00–0x7f)
 *  - Short/long byte strings
 *  - Short/long lists (possibly nested one level deep)
 *
 * Throws on malformed input.
 */
export function rlpDecode(data: Uint8Array): RlpDecoded {
  const [result, consumed] = rlpDecodeItem(data, 0);
  if (consumed !== data.length) {
    throw new Error(`RLP: trailing bytes after decoded item (consumed ${consumed} of ${data.length})`);
  }
  return result;
}

function rlpDecodeItem(data: Uint8Array, offset: number): [RlpDecoded, number] {
  if (offset >= data.length) throw new Error('RLP: unexpected end of data');

  const prefix = data[offset]!;

  // Single byte in [0x00, 0x7f] — the byte itself is the payload
  if (prefix <= 0x7f) {
    return [data.slice(offset, offset + 1), offset + 1];
  }

  // Short string: length in [0, 55]
  if (prefix <= 0xb7) {
    const len = prefix - 0x80;
    return [data.slice(offset + 1, offset + 1 + len), offset + 1 + len];
  }

  // Long string: next (prefix - 0xb7) bytes encode the length
  if (prefix <= 0xbf) {
    const lenOfLen = prefix - 0xb7;
    const len = readBigEndian(data, offset + 1, lenOfLen);
    return [data.slice(offset + 1 + lenOfLen, offset + 1 + lenOfLen + len), offset + 1 + lenOfLen + len];
  }

  // Short list: total payload in [0, 55] bytes
  if (prefix <= 0xf7) {
    const totalLen = prefix - 0xc0;
    return decodeList(data, offset + 1, totalLen);
  }

  // Long list
  const lenOfLen = prefix - 0xf7;
  const totalLen = readBigEndian(data, offset + 1, lenOfLen);
  return decodeList(data, offset + 1 + lenOfLen, totalLen);
}

function decodeList(data: Uint8Array, start: number, totalLen: number): [RlpDecoded[], number] {
  const items: RlpDecoded[] = [];
  let pos = start;
  const end = start + totalLen;
  while (pos < end) {
    const [item, next] = rlpDecodeItem(data, pos);
    items.push(item);
    pos = next;
  }
  return [items, end];
}

function readBigEndian(data: Uint8Array, offset: number, len: number): number {
  let n = 0;
  for (let i = 0; i < len; i++) {
    n = (n << 8) | (data[offset + i] ?? 0);
  }
  return n;
}

// ---------------------------------------------------------------------------
// RLP encoder (minimal — only what we need for account encoding in tests)
// ---------------------------------------------------------------------------

/** Encode a single bytes value as RLP. */
export function rlpEncodeBytes(value: Uint8Array): Uint8Array {
  if (value.length === 1 && (value[0]! <= 0x7f)) {
    return value;
  }
  return prefixLength(0x80, value);
}

/** Encode an RLP list of already-encoded items. */
export function rlpEncodeList(items: Uint8Array[]): Uint8Array {
  const payload = concat(items);
  return prefixLength(0xc0, payload);
}

function prefixLength(base: number, payload: Uint8Array): Uint8Array {
  if (payload.length <= 55) {
    const out = new Uint8Array(1 + payload.length);
    out[0] = base + payload.length;
    out.set(payload, 1);
    return out;
  }
  const lenBytes = bigintToBytes(BigInt(payload.length));
  const out = new Uint8Array(1 + lenBytes.length + payload.length);
  out[0] = (base === 0x80 ? 0xb7 : 0xf7) + lenBytes.length;
  out.set(lenBytes, 1);
  out.set(payload, 1 + lenBytes.length);
  return out;
}

function bigintToBytes(n: bigint): Uint8Array {
  if (n === 0n) return new Uint8Array(0);
  const hex = n.toString(16).padStart(2, '0');
  const padded = hex.length % 2 === 0 ? hex : '0' + hex;
  return hexToBytes(('0x' + padded) as Hex);
}

/** Encode a bigint as a minimal-length RLP integer (no leading zeros, special-case 0 → empty string). */
export function rlpEncodeUint(n: bigint): Uint8Array {
  if (n === 0n) return rlpEncodeBytes(new Uint8Array(0));
  const bytes = bigintToBytes(n);
  return rlpEncodeBytes(bytes);
}

function concat(arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((s, a) => s + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Hex / bytes helpers
// ---------------------------------------------------------------------------

function hexToBytes(hex: Hex): Uint8Array {
  const h = hex.startsWith('0x') ? hex.slice(2) : hex;
  const padded = h.length % 2 === 0 ? h : '0' + h;
  const out = new Uint8Array(padded.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(padded.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): Hex {
  return ('0x' + Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('')) as Hex;
}

function uint8ArrayEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// MPT nibble helpers
// ---------------------------------------------------------------------------

/** Convert a 32-byte key (as hex) to an array of nibbles (64 nibbles). */
function keyToNibbles(key: Hex): number[] {
  const bytes = hexToBytes(key);
  const nibbles: number[] = [];
  for (const byte of bytes) {
    nibbles.push((byte >> 4) & 0xf);
    nibbles.push(byte & 0xf);
  }
  return nibbles;
}

/**
 * Decode a Hex-Prefix (HP) encoded path from a compact encoding byte array.
 * Returns { isLeaf, nibbles }.
 *
 * HP encoding:
 *  first nibble 0 → extension, even length → skip one padding nibble
 *  first nibble 1 → extension, odd length  → no padding
 *  first nibble 2 → leaf,      even length → skip one padding nibble
 *  first nibble 3 → leaf,      odd length  → no padding
 */
function decodeHpPath(encoded: Uint8Array): { isLeaf: boolean; nibbles: number[] } {
  if (encoded.length === 0) return { isLeaf: false, nibbles: [] };
  const firstByte = encoded[0]!;
  const flag = (firstByte >> 4) & 0xf;
  const isLeaf = flag >= 2;
  const isOdd = (flag & 1) === 1;

  const nibbles: number[] = [];
  if (isOdd) {
    // first nibble of path is the low nibble of encoded[0]
    nibbles.push(firstByte & 0xf);
  }
  for (let i = 1; i < encoded.length; i++) {
    nibbles.push((encoded[i]! >> 4) & 0xf);
    nibbles.push(encoded[i]! & 0xf);
  }
  return { isLeaf, nibbles };
}

// ---------------------------------------------------------------------------
// Core MPT proof verifier
// ---------------------------------------------------------------------------

/**
 * Verify an MPT proof array against a known root hash.
 *
 * @param proof  Array of RLP-encoded proof nodes from `eth_getProof`.
 * @param root   The trusted state/storage root (from Helios).
 * @param key    keccak256(address) for account trie, keccak256(slot) for storage trie.
 * @returns      The leaf value bytes as hex if valid, or null if the proof is invalid.
 */
/** keccak256(rlp('')): the root of an empty trie. */
export const EMPTY_TRIE_ROOT = '0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421';

export function verifyMptProof(
  proof: Hex[],
  root: Hex,
  key: Hex,
): Hex | null {
  if (proof.length === 0) {
    // An empty proof shows absence only in an empty trie. Against any other root it proves nothing: accepting it let a
    // node answer "no such account, balance 0" for any address.
    return root.toLowerCase() === EMPTY_TRIE_ROOT ? ('0x' as Hex) : null;
  }

  const nibbles = keyToNibbles(key);
  let currentHash: Uint8Array = hexToBytes(root);
  let nibbleIdx = 0;

  for (let nodeIdx = 0; nodeIdx < proof.length; nodeIdx++) {
    const nodeBytes = hexToBytes(proof[nodeIdx]!);
    /** The key is absent: valid only when this hash-checked node is the proof's last, the only place the key could be. */
    const absent = (): Hex | null => (nodeIdx === proof.length - 1 ? ('0x' as Hex) : null);

    // Each node in the proof must hash to the hash we're following.
    // Exception: for "short" nodes embedded inline (<32 bytes), the bytes themselves are the reference.
    const nodeHash = hexToBytes(keccak256(bytesToHex(nodeBytes)));

    if (currentHash.length === 32) {
      if (!uint8ArrayEqual(nodeHash, currentHash)) {
        return null; // Hash mismatch — proof is invalid
      }
    } else {
      // Inline node: the reference IS the node bytes, not its hash
      if (!uint8ArrayEqual(nodeBytes, currentHash)) {
        return null;
      }
    }

    // RLP-decode the node
    let decoded: RlpDecoded;
    try {
      decoded = rlpDecode(nodeBytes);
    } catch {
      return null;
    }

    if (!Array.isArray(decoded)) return null;

    if (decoded.length === 17) {
      // ---- Branch node ----
      if (nibbleIdx >= nibbles.length) {
        // We're at the end of the path — the value is in slot 16
        const val = decoded[16];
        if (!(val instanceof Uint8Array)) return null;
        return bytesToHex(val);
      }

      const nibble = nibbles[nibbleIdx]!;
      nibbleIdx++;

      const child = decoded[nibble];
      if (!(child instanceof Uint8Array)) return null;
      if (child.length === 0) return absent(); // empty slot on the key's path: the key is not in the trie

      currentHash = child;
    } else if (decoded.length === 2) {
      // ---- Extension or Leaf node ----
      const pathEncoded = decoded[0];
      if (!(pathEncoded instanceof Uint8Array)) return null;

      const { isLeaf, nibbles: pathNibbles } = decodeHpPath(pathEncoded);

      if (isLeaf) {
        // Remaining nibbles must match exactly
        // A leaf for another key where this key's path ends shows that this key is absent.
        const remaining = nibbles.slice(nibbleIdx);
        if (remaining.length !== pathNibbles.length) return absent();
        for (let i = 0; i < pathNibbles.length; i++) {
          if (remaining[i] !== pathNibbles[i]) return absent();
        }
        // Return the leaf value
        const val = decoded[1];
        if (!(val instanceof Uint8Array)) return null;
        return bytesToHex(val);
      } else {
        // Extension node: skip path nibbles and follow child
        // An extension that leaves this key's path shows that this key is absent.
        for (let i = 0; i < pathNibbles.length; i++) {
          if (nibbles[nibbleIdx + i] !== pathNibbles[i]) return absent();
        }
        nibbleIdx += pathNibbles.length;

        const child = decoded[1];
        if (!(child instanceof Uint8Array)) return null;
        if (child.length === 0) return null;

        currentHash = child;
      }
    } else {
      return null; // Unexpected node structure
    }
  }

  // If we exhausted all nodes without reaching a leaf, the proof is incomplete
  return null;
}

// ---------------------------------------------------------------------------
// Account RLP decoder
// ---------------------------------------------------------------------------

interface AccountFields {
  nonce: bigint;
  balance: bigint;
  storageRoot: Hex;
  codeHash: Hex;
}

function decodeAccountRlp(rlpBytes: Uint8Array): AccountFields | null {
  let decoded: RlpDecoded;
  try {
    decoded = rlpDecode(rlpBytes);
  } catch {
    return null;
  }

  if (!Array.isArray(decoded) || decoded.length < 4) return null;

  const nonceBytes = decoded[0];
  const balanceBytes = decoded[1];
  const storageRootBytes = decoded[2];
  const codeHashBytes = decoded[3];

  if (
    !(nonceBytes instanceof Uint8Array) ||
    !(balanceBytes instanceof Uint8Array) ||
    !(storageRootBytes instanceof Uint8Array) ||
    !(codeHashBytes instanceof Uint8Array)
  ) {
    return null;
  }

  return {
    nonce: bytesToBigInt(nonceBytes),
    balance: bytesToBigInt(balanceBytes),
    storageRoot: bytesToHex(storageRootBytes) as Hex,
    codeHash: bytesToHex(codeHashBytes) as Hex,
  };
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  if (bytes.length === 0) return 0n;
  let result = 0n;
  for (const byte of bytes) {
    result = (result << 8n) | BigInt(byte);
  }
  return result;
}

// ---------------------------------------------------------------------------
// JSON-RPC helpers
// ---------------------------------------------------------------------------

async function jsonRpc(url: string, method: string, params: unknown[]): Promise<unknown> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  const data = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (data.error) throw new Error(`JSON-RPC error: ${data.error.message}`);
  return data.result;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Fetch the latest verified state root from Helios (the consensus-verified light client).
 */
export async function getVerifiedStateRoot(heliosRpcUrl: string): Promise<Hex> {
  const block = (await jsonRpc(heliosRpcUrl, 'eth_getBlockByNumber', ['latest', false])) as {
    stateRoot?: string;
  } | null;
  if (!block?.stateRoot) {
    throw new Error('getVerifiedStateRoot: could not get stateRoot from Helios');
  }
  return block.stateRoot as Hex;
}

/** eth_getProof response shape (relevant fields only). */
export interface EthProofResponse {
  accountProof: Hex[];
  balance: string;
  nonce: string;
  storageHash: string;
  codeHash: string;
  storageProof?: Array<{
    key: string;
    value: string;
    proof: Hex[];
  }>;
}

/**
 * Synchronously verifies an already-fetched EthProofResponse against a trusted state root.
 * Pure mathematical verification — no network I/O.
 */
export function verifyAccountProofData(
  address: Address,
  proof: { accountProof: Hex[] },
  stateRoot: Hex,
): AccountProofResult {
  const key = keccak256(address);
  const leafValue = verifyMptProof(proof.accountProof, stateRoot, key);

  if (leafValue === null) {
    return { verified: false, stateRoot, reason: 'MPT proof verification failed' };
  }

  // Empty leaf → account does not exist (zero balance)
  if (leafValue === '0x' || leafValue === '0x00' || hexToBytes(leafValue).length === 0) {
    return { verified: true, stateRoot, balance: 0n, nonce: 0n };
  }

  // Decode the account RLP: [nonce, balance, storageRoot, codeHash]
  const accountFields = decodeAccountRlp(hexToBytes(leafValue));
  if (!accountFields) {
    return { verified: false, stateRoot, reason: 'Failed to RLP-decode account leaf' };
  }

  return {
    verified: true,
    stateRoot,
    balance: accountFields.balance,
    nonce: accountFields.nonce,
    storageHash: accountFields.storageRoot,
    codeHash: accountFields.codeHash,
  };
}

/**
 * Verify an account's state (balance, nonce, codeHash, storageRoot) against a trusted state root.
 *
 * Uses `eth_getProof` from `executionRpcUrl` (or `dispatcher`) and verifies the proof against
 * `trustedStateRoot` or `heliosRpcUrl`'s state root.
 * Fail-closed: returns `verified: false` on any anomaly.
 */
export async function verifyAccount(
  address: Address,
  config: MerkleVerifierConfig,
  blockTag: 'latest' | Hex = 'latest',
): Promise<AccountProofResult> {
  let stateRoot: Hex;
  if (config.trustedStateRoot) {
    stateRoot = config.trustedStateRoot;
  } else if (config.heliosRpcUrl) {
    try {
      stateRoot = await getVerifiedStateRoot(config.heliosRpcUrl);
    } catch (err: any) {
      return { verified: false, stateRoot: '0x', reason: `Failed to get Helios state root: ${err.message}` };
    }
  } else {
    return { verified: false, stateRoot: '0x', reason: 'No trustedStateRoot or heliosRpcUrl provided' };
  }

  if (!config.executionRpcUrl && !config.dispatcher) {
    return { verified: false, stateRoot, reason: 'No executionRpcUrl or dispatcher provided' };
  }

  let proof: EthProofResponse;
  try {
    const callRpc = config.dispatcher
      ? (method: string, params: unknown[]) => config.dispatcher!(config.executionRpcUrl ?? '', method, params)
      : (method: string, params: unknown[]) => jsonRpc(config.executionRpcUrl!, method, params);
    proof = (await callRpc('eth_getProof', [address, [], blockTag])) as EthProofResponse;
  } catch (err: any) {
    return { verified: false, stateRoot, reason: `eth_getProof failed: ${err.message}` };
  }

  return verifyAccountProofData(address, proof, stateRoot);
}

/**
 * Verify a specific storage slot against a trusted state root.
 *
 * Returns the verified storage value, or `verified: false` on any anomaly.
 */
export async function verifyStorageSlot(
  address: Address,
  slot: Hex,
  config: MerkleVerifierConfig,
  blockTag: 'latest' | Hex = 'latest',
): Promise<StorageProofResult> {
  let stateRoot: Hex;
  if (config.trustedStateRoot) {
    stateRoot = config.trustedStateRoot;
  } else if (config.heliosRpcUrl) {
    try {
      stateRoot = await getVerifiedStateRoot(config.heliosRpcUrl);
    } catch (err: any) {
      return { verified: false, value: '0x', reason: `Failed to get Helios state root: ${err.message}` };
    }
  } else {
    return { verified: false, value: '0x', reason: 'No trustedStateRoot or heliosRpcUrl provided' };
  }

  if (!config.executionRpcUrl && !config.dispatcher) {
    return { verified: false, value: '0x', reason: 'No executionRpcUrl or dispatcher provided' };
  }

  // First verify the account to get its storageRoot
  let accountProof: EthProofResponse;
  try {
    const callRpc = config.dispatcher
      ? (method: string, params: unknown[]) => config.dispatcher!(config.executionRpcUrl ?? '', method, params)
      : (method: string, params: unknown[]) => jsonRpc(config.executionRpcUrl!, method, params);
    accountProof = (await callRpc('eth_getProof', [address, [slot], blockTag])) as EthProofResponse;
  } catch (err: any) {
    return { verified: false, value: '0x', reason: `eth_getProof failed: ${err.message}` };
  }

  // Verify account proof to obtain the trusted storage root
  const accountKey = keccak256(address);
  const accountLeaf = verifyMptProof(accountProof.accountProof, stateRoot, accountKey);

  if (accountLeaf === null) {
    return { verified: false, value: '0x', reason: 'Account MPT proof verification failed' };
  }

  let storageRoot: Hex;
  if (accountLeaf === '0x' || hexToBytes(accountLeaf).length === 0) {
    // Account doesn't exist → empty storage
    storageRoot = '0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421'; // keccak256(RLP("")) = empty trie root
  } else {
    const accountFields = decodeAccountRlp(hexToBytes(accountLeaf));
    if (!accountFields) {
      return { verified: false, value: '0x', reason: 'Failed to RLP-decode account for storage root' };
    }
    storageRoot = accountFields.storageRoot;
  }

  // The storage proof from eth_getProof
  const storageProofEntry = accountProof.storageProof?.[0];
  if (!storageProofEntry) {
    return { verified: false, value: '0x', reason: 'No storage proof returned' };
  }

  // Storage trie key = keccak256(slot padded to 32 bytes)
  const slotBytes = hexToBytes(slot);
  const paddedSlot = new Uint8Array(32);
  paddedSlot.set(slotBytes, 32 - slotBytes.length);
  const storageKey = keccak256(bytesToHex(paddedSlot));

  const storageLeaf = verifyMptProof(storageProofEntry.proof, storageRoot, storageKey);

  if (storageLeaf === null) {
    return { verified: false, value: '0x', reason: 'Storage MPT proof verification failed' };
  }

  // Storage leaf is RLP-encoded integer (the value)
  if (storageLeaf === '0x' || hexToBytes(storageLeaf).length === 0) {
    return { verified: true, value: '0x0' };
  }

  let storedValue: Hex;
  try {
    const decoded = rlpDecode(hexToBytes(storageLeaf));
    if (decoded instanceof Uint8Array) {
      storedValue = bytesToHex(decoded);
    } else {
      storedValue = storageLeaf;
    }
  } catch {
    storedValue = storageLeaf;
  }

  return { verified: true, value: storedValue };
}
