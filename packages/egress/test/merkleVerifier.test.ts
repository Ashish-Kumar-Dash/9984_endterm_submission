/**
 * Tests for the Merkle Patricia Trie verifier (merkleVerifier.ts).
 *
 * All tests are offline — no live node required.
 * Test vectors are built from scratch using the same RLP/keccak primitives.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { keccak256 } from 'viem';
import {
  EMPTY_TRIE_ROOT,
  rlpDecode,
  rlpEncodeBytes,
  rlpEncodeList,
  rlpEncodeUint,
  verifyMptProof,
  verifyAccount,
  verifyStorageSlot,
} from '../src/merkleVerifier.ts';

// ---------------------------------------------------------------------------
// Re-export helpers needed to build test vectors
// ---------------------------------------------------------------------------

function hexToBytes(hex: string): Uint8Array {
  const h = hex.startsWith('0x') ? hex.slice(2) : hex;
  const padded = h.length % 2 === 0 ? h : '0' + h;
  const out = new Uint8Array(padded.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(padded.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): `0x${string}` {
  return ('0x' + Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('')) as `0x${string}`;
}


// ---------------------------------------------------------------------------
// Test vector builder: minimal 1-node MPT proof (leaf only)
// ---------------------------------------------------------------------------
//
// For a trie with only one entry, the structure is a single leaf node:
//   leafNode = RLP([hp_path, value])
// where hp_path encodes the full 64-nibble path with leaf flag (prefix 2 or 3).
//
// root = keccak256(rlp(leafNode))  (or the rlp bytes themselves if < 32 bytes)
//
// key = keccak256(address) — this is the 32-byte path into the trie.

function buildLeafNode(key: `0x${string}`, value: Uint8Array): { leafRlp: Uint8Array; root: `0x${string}` } {
  // Convert key to nibbles
  const keyBytes = hexToBytes(key);
  const nibbles: number[] = [];
  for (const b of keyBytes) {
    nibbles.push((b >> 4) & 0xf);
    nibbles.push(b & 0xf);
  }

  // HP-encode the full path as a leaf (all 64 nibbles, prefix flag 2 = leaf even)
  // flag 2 = leaf, even → first byte = 0x20, then pack remaining nibbles
  // flag 3 = leaf, odd
  // Since 64 nibbles is even, we use flag=2: first byte 0x20, then 32 bytes of nibbles
  const pathBytes = new Uint8Array(1 + 32);
  pathBytes[0] = 0x20; // leaf, even
  for (let i = 0; i < 32; i++) {
    pathBytes[1 + i] = ((nibbles[i * 2]! << 4) | nibbles[i * 2 + 1]!) & 0xff;
  }

  const pathRlp = rlpEncodeBytes(pathBytes);
  const valueRlp = rlpEncodeBytes(value);
  const leafRlp = rlpEncodeList([pathRlp, valueRlp]);

  const root = keccak256(bytesToHex(leafRlp));
  return { leafRlp, root };
}

// Build a valid Ethereum account RLP for testing
function buildAccountRlp(opts: {
  nonce?: bigint;
  balance?: bigint;
  storageRoot?: `0x${string}`;
  codeHash?: `0x${string}`;
}): Uint8Array {
  const EMPTY_HASH = '0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421';
  const EMPTY_CODE = '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470';

  const nonce = opts.nonce ?? 0n;
  const balance = opts.balance ?? 1_000_000_000_000_000_000n; // 1 ETH
  const storageRoot = opts.storageRoot ?? EMPTY_HASH;
  const codeHash = opts.codeHash ?? EMPTY_CODE;

  return rlpEncodeList([
    rlpEncodeUint(nonce),
    rlpEncodeUint(balance),
    rlpEncodeBytes(hexToBytes(storageRoot)),
    rlpEncodeBytes(hexToBytes(codeHash)),
  ]);
}

// ---------------------------------------------------------------------------
// 1. RLP decoder tests
// ---------------------------------------------------------------------------

describe('rlpDecode', () => {
  it('decodes a single byte (≤0x7f)', () => {
    const input = new Uint8Array([0x42]);
    const result = rlpDecode(input);
    expect(result).toBeInstanceOf(Uint8Array);
    expect(Array.from(result as Uint8Array)).toEqual([0x42]);
  });

  it('decodes empty string (0x80)', () => {
    const input = new Uint8Array([0x80]);
    const result = rlpDecode(input);
    expect(result).toBeInstanceOf(Uint8Array);
    expect((result as Uint8Array).length).toBe(0);
  });

  it('decodes a short string', () => {
    // RLP of "dog" = 0x83 0x64 0x6f 0x67
    const input = new Uint8Array([0x83, 0x64, 0x6f, 0x67]);
    const result = rlpDecode(input);
    expect(result).toBeInstanceOf(Uint8Array);
    expect(Array.from(result as Uint8Array)).toEqual([0x64, 0x6f, 0x67]);
  });

  it('decodes an empty list (0xc0)', () => {
    const input = new Uint8Array([0xc0]);
    const result = rlpDecode(input);
    expect(Array.isArray(result)).toBe(true);
    expect((result as unknown[]).length).toBe(0);
  });

  it('decodes a list of two bytes items', () => {
    // RLP(["cat", "dog"]) = 0xc8 0x83 "cat" 0x83 "dog"
    const input = new Uint8Array([0xc8, 0x83, 0x63, 0x61, 0x74, 0x83, 0x64, 0x6f, 0x67]);
    const result = rlpDecode(input);
    expect(Array.isArray(result)).toBe(true);
    const items = result as Uint8Array[];
    expect(items.length).toBe(2);
    expect(Array.from(items[0]!)).toEqual([0x63, 0x61, 0x74]);
    expect(Array.from(items[1]!)).toEqual([0x64, 0x6f, 0x67]);
  });

  it('decodes nested list', () => {
    // RLP([[], [[]]]) — well-known test vector
    // = 0xc3 0xc0 0xc1 0xc0
    const input = new Uint8Array([0xc3, 0xc0, 0xc1, 0xc0]);
    const result = rlpDecode(input);
    expect(Array.isArray(result)).toBe(true);
    const outer = result as unknown[];
    expect(outer.length).toBe(2);
    expect(Array.isArray(outer[0])).toBe(true);
    expect(Array.isArray(outer[1])).toBe(true);
    const inner = outer[1] as unknown[];
    expect(inner.length).toBe(1);
    expect(Array.isArray(inner[0])).toBe(true);
  });

  it('decodes a 32-byte hash', () => {
    const hash = hexToBytes('0xa94f5374fce5edbc8e2a8697c15331677e6ebf0b000000000000000000000000');
    const encoded = new Uint8Array([0xa0, ...hash]); // 0xa0 = 0x80 + 32
    const result = rlpDecode(encoded);
    expect(result).toBeInstanceOf(Uint8Array);
    expect(Array.from(result as Uint8Array)).toEqual(Array.from(hash));
  });

  it('throws on trailing bytes', () => {
    const input = new Uint8Array([0x83, 0x64, 0x6f, 0x67, 0xff]); // extra byte
    expect(() => rlpDecode(input)).toThrow();
  });
});

// ---------------------------------------------------------------------------
// 2. verifyMptProof — valid single-leaf proof
// ---------------------------------------------------------------------------

describe('verifyMptProof', () => {
  const TEST_ADDRESS = '0xd8da6bf26964af9d7eed9e03e53415d37aa96045' as `0x${string}`;

  it('verifies a valid 1-node leaf proof', () => {
    const address = TEST_ADDRESS;
    const key = keccak256(address);
    const accountRlp = buildAccountRlp({ balance: 1_000_000_000_000_000_000n });
    const { leafRlp, root } = buildLeafNode(key, accountRlp);

    const proof = [bytesToHex(leafRlp)];
    const result = verifyMptProof(proof, root, key);

    expect(result).not.toBeNull();
    expect(typeof result).toBe('string');
    expect(result!.startsWith('0x')).toBe(true);
    // The returned value should be the account RLP
    expect(result!.length).toBeGreaterThan(2);
  });

  it('returns null for a tampered proof node', () => {
    const address = TEST_ADDRESS;
    const key = keccak256(address);
    const accountRlp = buildAccountRlp({ balance: 42n });
    const { leafRlp, root } = buildLeafNode(key, accountRlp);

    // Tamper: flip a byte in the middle of the leaf RLP
    const tampered = new Uint8Array(leafRlp);
    const mid = Math.floor(tampered.length / 2);
    tampered[mid] = (tampered[mid] ?? 0) ^ 0xff;

    const proof = [bytesToHex(tampered)];
    const result = verifyMptProof(proof, root, key);

    expect(result).toBeNull();
  });

  it('returns null for a wrong root', () => {
    const address = TEST_ADDRESS;
    const key = keccak256(address);
    const accountRlp = buildAccountRlp({ balance: 1n });
    const { leafRlp } = buildLeafNode(key, accountRlp);

    const wrongRoot = '0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef' as `0x${string}`;
    const proof = [bytesToHex(leafRlp)];
    const result = verifyMptProof(proof, wrongRoot, key);

    expect(result).toBeNull();
  });

  it("proves another key absent from a one-leaf trie, never returning the leaf's value", () => {
    const address1 = TEST_ADDRESS;
    const address2 = '0x1234567890123456789012345678901234567890' as `0x${string}`;
    const key1 = keccak256(address1);
    const key2 = keccak256(address2);
    const accountRlp = buildAccountRlp({ balance: 999n });
    // Build proof for key1 but verify with key2
    const { leafRlp, root } = buildLeafNode(key1, accountRlp);

    // The trie's only leaf is key1's, on key2's path: key2 is absent (as geth's VerifyProof reads it).
    const proof = [bytesToHex(leafRlp)];
    const result = verifyMptProof(proof, root, key2);

    expect(result).toBe('0x');
  });

  it('accepts an empty proof only for the empty trie: against any other root it proves nothing', () => {
    expect(verifyMptProof([], '0xaabbcc' as `0x${string}`, '0xdeadbeef' as `0x${string}`)).toBeNull();
    const { root } = buildLeafNode(keccak256(TEST_ADDRESS), buildAccountRlp({ balance: 999n }));
    expect(verifyMptProof([], root, keccak256(TEST_ADDRESS))).toBeNull();
    expect(verifyMptProof([], EMPTY_TRIE_ROOT, keccak256(TEST_ADDRESS))).toBe('0x');
  });

  it('verifies proof for an account with zero balance', () => {
    const address = '0x0000000000000000000000000000000000000001' as `0x${string}`;
    const key = keccak256(address);
    const accountRlp = buildAccountRlp({ balance: 0n, nonce: 0n });
    const { leafRlp, root } = buildLeafNode(key, accountRlp);

    const proof = [bytesToHex(leafRlp)];
    const result = verifyMptProof(proof, root, key);

    expect(result).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 3. verifyAccount — mocked fetch
// ---------------------------------------------------------------------------

describe('verifyAccount (mocked fetch)', () => {
  const TEST_ADDRESS = '0xd8da6bf26964af9d7eed9e03e53415d37aa96045' as `0x${string}`;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns verified=true with correct balance when proof is valid', async () => {
    const address = TEST_ADDRESS;
    const key = keccak256(address);
    const balance = 5_000_000_000_000_000_000n; // 5 ETH
    const nonce = 3n;

    const accountRlp = buildAccountRlp({ balance, nonce });
    const { leafRlp, root } = buildLeafNode(key, accountRlp);

    const mockStateRoot = root;
    const mockProof = [bytesToHex(leafRlp)];

    // First fetch call: Helios eth_getBlockByNumber (to get stateRoot)
    // Second fetch call: execution node eth_getProof
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          result: { stateRoot: mockStateRoot },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          result: {
            accountProof: mockProof,
            balance: '0x' + balance.toString(16),
            nonce: '0x' + nonce.toString(16),
            storageHash: '0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421',
            codeHash: '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470',
            storageProof: [],
          },
        }),
      });

    const result = await verifyAccount(address, {
      heliosRpcUrl: 'http://127.0.0.1:8546',
      executionRpcUrl: 'http://127.0.0.1:8545',
    });

    expect(result.verified).toBe(true);
    expect(result.balance).toBe(balance);
    expect(result.nonce).toBe(nonce);
    expect(result.stateRoot).toBe(mockStateRoot);
  });

  it('returns verified=false when proof does not match state root', async () => {
    const address = TEST_ADDRESS;
    const key = keccak256(address);
    const accountRlp = buildAccountRlp({ balance: 1n });
    const { leafRlp } = buildLeafNode(key, accountRlp);

    const wrongStateRoot = '0x1111111111111111111111111111111111111111111111111111111111111111' as `0x${string}`;

    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ result: { stateRoot: wrongStateRoot } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          result: {
            accountProof: [bytesToHex(leafRlp)],
            balance: '0x1',
            nonce: '0x0',
            storageHash: '0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421',
            codeHash: '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470',
            storageProof: [],
          },
        }),
      });

    const result = await verifyAccount(address, {
      heliosRpcUrl: 'http://127.0.0.1:8546',
      executionRpcUrl: 'http://127.0.0.1:8545',
    });

    expect(result.verified).toBe(false);
    expect(result.reason).toContain('MPT proof verification failed');
  });

  it('returns verified=false if Helios RPC fails', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 503,
      json: async () => ({ error: { message: 'unavailable' } }),
    });

    const result = await verifyAccount(TEST_ADDRESS, {
      heliosRpcUrl: 'http://127.0.0.1:8546',
      executionRpcUrl: 'http://127.0.0.1:8545',
    });

    expect(result.verified).toBe(false);
    expect(result.reason).toMatch(/Helios state root/i);
  });

  it('returns verified=false if eth_getProof fails', async () => {
    const mockStateRoot = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' as `0x${string}`;
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ result: { stateRoot: mockStateRoot } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ error: { message: 'node error' } }),
      });

    const result = await verifyAccount(TEST_ADDRESS, {
      heliosRpcUrl: 'http://127.0.0.1:8546',
      executionRpcUrl: 'http://127.0.0.1:8545',
    });

    expect(result.verified).toBe(false);
    expect(result.reason).toContain('eth_getProof failed');
  });
});

// ---------------------------------------------------------------------------
// 4. verifyStorageSlot — mocked fetch
// ---------------------------------------------------------------------------

describe('verifyStorageSlot (mocked fetch)', () => {
  const TEST_ADDRESS = '0xd8da6bf26964af9d7eed9e03e53415d37aa96045' as `0x${string}`;
  const TEST_SLOT = '0x0000000000000000000000000000000000000000000000000000000000000001' as `0x${string}`;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('verifies storage slot proof end-to-end', async () => {
    const address = TEST_ADDRESS;
    const accountKey = keccak256(address);

    // Build storage trie: single-slot with value 0x42
    const storageValue = new Uint8Array([0x42]);
    // rlp-encode the storage value: single byte 0x42 <= 0x7f so it encodes as itself
    const storageLeafValue = rlpEncodeBytes(storageValue);

    const slotBytes = hexToBytes(TEST_SLOT);
    const paddedSlot = new Uint8Array(32);
    paddedSlot.set(slotBytes, 32 - slotBytes.length);
    const storageKey = keccak256(bytesToHex(paddedSlot));

    const { leafRlp: storageLeafRlp, root: storageRoot } = buildLeafNode(storageKey, storageLeafValue);

    // Build account with this storageRoot
    const EMPTY_CODE = '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470' as `0x${string}`;
    const accountRlp = buildAccountRlp({
      balance: 1n,
      storageRoot,
      codeHash: EMPTY_CODE,
    });
    const { leafRlp: accountLeafRlp, root: stateRoot } = buildLeafNode(accountKey, accountRlp);

    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ result: { stateRoot } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          result: {
            accountProof: [bytesToHex(accountLeafRlp)],
            balance: '0x1',
            nonce: '0x0',
            storageHash: storageRoot,
            codeHash: EMPTY_CODE,
            storageProof: [
              {
                key: TEST_SLOT,
                value: '0x42',
                proof: [bytesToHex(storageLeafRlp)],
              },
            ],
          },
        }),
      });

    const result = await verifyStorageSlot(address, TEST_SLOT, {
      heliosRpcUrl: 'http://127.0.0.1:8546',
      executionRpcUrl: 'http://127.0.0.1:8545',
    });

    expect(result.verified).toBe(true);
    // Value should be decodable (0x42 as hex)
    expect(result.value).toBeTruthy();
  });

  it('returns verified=false when account proof fails for storage verification', async () => {
    const wrongStateRoot = '0x9999999999999999999999999999999999999999999999999999999999999999' as `0x${string}`;
    const dummyProof = ['0xdeadbeef' as `0x${string}`];

    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ result: { stateRoot: wrongStateRoot } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          result: {
            accountProof: dummyProof,
            balance: '0x1',
            nonce: '0x0',
            storageHash: '0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421',
            codeHash: '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470',
            storageProof: [{ key: TEST_SLOT, value: '0x0', proof: [] }],
          },
        }),
      });

    const result = await verifyStorageSlot(address, TEST_SLOT, {
      heliosRpcUrl: 'http://127.0.0.1:8546',
      executionRpcUrl: 'http://127.0.0.1:8545',
    });

    expect(result.verified).toBe(false);
  });

  // The address variable used in the test above needs to be in scope
  const address = TEST_ADDRESS;
});

// ---------------------------------------------------------------------------
// 5. rlpEncodeUint / rlpEncodeList round-trip
// ---------------------------------------------------------------------------

describe('RLP encode/decode round-trip', () => {
  it('encodes and decodes uint 0', () => {
    const encoded = rlpEncodeUint(0n);
    const decoded = rlpDecode(encoded);
    expect(decoded).toBeInstanceOf(Uint8Array);
    expect((decoded as Uint8Array).length).toBe(0);
  });

  it('encodes and decodes uint 1', () => {
    const encoded = rlpEncodeUint(1n);
    const decoded = rlpDecode(encoded);
    expect(decoded).toBeInstanceOf(Uint8Array);
    // 0x01 single byte
    expect(Array.from(decoded as Uint8Array)).toEqual([0x01]);
  });

  it('encodes and decodes a large balance (1 ETH = 1e18)', () => {
    const balance = 1_000_000_000_000_000_000n;
    const encoded = rlpEncodeUint(balance);
    const decoded = rlpDecode(encoded) as Uint8Array;
    // Convert back to bigint
    let result = 0n;
    for (const b of decoded) result = (result << 8n) | BigInt(b);
    expect(result).toBe(balance);
  });

  it('encodes and decodes a list of items', () => {
    const items = [
      rlpEncodeUint(42n),
      rlpEncodeUint(1_000_000n),
    ];
    const encoded = rlpEncodeList(items);
    const decoded = rlpDecode(encoded);
    expect(Array.isArray(decoded)).toBe(true);
    const arr = decoded as Uint8Array[];
    expect(arr.length).toBe(2);
  });
});
