import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { keccak256, type Hex } from 'viem';
import {
  DecoyPadder,
  RpcBackendManager,
  SEPOLIA_CHAIN_ID,
} from '../src/index.ts';
import {
  rlpEncodeBytes,
  rlpEncodeList,
  rlpEncodeUint,
  verifyAccountProofData,
  verifyAccount,
} from '../src/merkleVerifier.ts';

function closeHttp(s: HttpServer): Promise<void> {
  return new Promise((r) => {
    s.closeAllConnections?.();
    s.close(() => r());
  });
}

function hexToBytes(hex: string): Uint8Array {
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

function buildLeafNode(key: Hex, value: Uint8Array): { leafRlp: Uint8Array; root: Hex } {
  const keyBytes = hexToBytes(key);
  const nibbles: number[] = [];
  for (const b of keyBytes) {
    nibbles.push((b >> 4) & 0xf);
    nibbles.push(b & 0xf);
  }

  const pathBytes = new Uint8Array(1 + 32);
  pathBytes[0] = 0x20; // leaf, even length
  for (let i = 0; i < 32; i++) {
    pathBytes[1 + i] = ((nibbles[i * 2]! << 4) | nibbles[i * 2 + 1]!) & 0xff;
  }

  const pathRlp = rlpEncodeBytes(pathBytes);
  const valueRlp = rlpEncodeBytes(value);
  const leafRlp = rlpEncodeList([pathRlp, valueRlp]);
  const root = keccak256(bytesToHex(leafRlp));
  return { leafRlp, root };
}

function buildAccountRlp(opts: { nonce?: bigint; balance?: bigint; storageRoot?: Hex; codeHash?: Hex }): Uint8Array {
  const EMPTY_HASH = '0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421';
  const EMPTY_CODE = '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470';

  return rlpEncodeList([
    rlpEncodeUint(opts.nonce ?? 0n),
    rlpEncodeUint(opts.balance ?? 1_000_000_000_000_000_000n),
    rlpEncodeBytes(hexToBytes(opts.storageRoot ?? EMPTY_HASH)),
    rlpEncodeBytes(hexToBytes(opts.codeHash ?? EMPTY_CODE)),
  ]);
}

describe('Tier 1 + Tier 2 Hybrid: Cryptographic Proofs with Tor & Decoy Privacy', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!().catch(() => {});
    }
  });

  describe('1. Decoy Padding for eth_getProof', () => {
    const padder = new DecoyPadder();
    const testAddr = '0x5310E083cC907bCCFbE06710606E9D853F95947E';

    it('identifies eth_getProof as a paddable read candidate', () => {
      expect(padder.isCandidate({ method: 'eth_getProof', params: [testAddr, [], 'latest'] })).toBe(true);
    });

    it('pads eth_getProof into a batch of k=8 requests with distinct active addresses', () => {
      const padded = padder.pad({ jsonrpc: '2.0', id: 42, method: 'eth_getProof', params: [testAddr, [], 'latest'] }, 8);
      expect(padded.batch).toHaveLength(8);
      expect(padded.realId).toBe(42);

      const addrs = padded.batch.map((r) => r.params[0].toLowerCase());
      expect(new Set(addrs).size).toBe(8);
      expect(addrs).toContain(testAddr.toLowerCase());
      for (const req of padded.batch) {
        expect(req.method).toBe('eth_getProof');
        expect(req.params[1]).toEqual([]);
        expect(req.params[2]).toBe('latest');
      }
    });

    it('demuxes the real proof from a batch response', () => {
      const padded = padder.pad({ jsonrpc: '2.0', id: 99, method: 'eth_getProof', params: [testAddr, [], 'latest'] }, 8);
      const batchRes = padded.batch.map((req) => ({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          address: req.params[0],
          balance: req.params[0].toLowerCase() === testAddr.toLowerCase() ? '0x100' : '0x0',
          accountProof: ['0x1234'],
        },
      }));

      const single = padder.demux(batchRes, padded);
      expect(single.id).toBe(99);
      expect(single.result.address.toLowerCase()).toBe(testAddr.toLowerCase());
      expect(single.result.balance).toBe('0x100');
    });
  });

  describe('2. In-process MPT Proof Verification Functions', () => {
    const testAddr = '0xd8da6bf26964af9d7eed9e03e53415d37aa96045' as `0x${string}`;

    it('verifyAccountProofData validates authentic leaf proof and returns balance & nonce', () => {
      const balance = 2_500_000_000_000_000_000n;
      const nonce = 7n;
      const key = keccak256(testAddr);
      const accountRlp = buildAccountRlp({ balance, nonce });
      const { leafRlp, root } = buildLeafNode(key, accountRlp);

      const proof = { accountProof: [bytesToHex(leafRlp)] };
      const res = verifyAccountProofData(testAddr, proof, root);

      expect(res.verified).toBe(true);
      expect(res.balance).toBe(balance);
      expect(res.nonce).toBe(nonce);
      expect(res.stateRoot).toBe(root);
    });

    it('verifyAccountProofData fails closed on forged / tampered proof', () => {
      const key = keccak256(testAddr);
      const accountRlp = buildAccountRlp({ balance: 100n });
      const { leafRlp, root } = buildLeafNode(key, accountRlp);

      // Flip a byte in the proof
      const tampered = new Uint8Array(leafRlp);
      tampered[10] = (tampered[10] ?? 0) ^ 0xff;

      const proof = { accountProof: [bytesToHex(tampered)] };
      const res = verifyAccountProofData(testAddr, proof, root);

      expect(res.verified).toBe(false);
      expect(res.reason).toContain('MPT proof verification failed');
    });

    it('verifyAccount uses trustedStateRoot directly without calling Helios RPC', async () => {
      const balance = 12345n;
      const key = keccak256(testAddr);
      const accountRlp = buildAccountRlp({ balance });
      const { leafRlp, root } = buildLeafNode(key, accountRlp);

      const mockDispatcher = async (_url: string, method: string, _params: unknown[]) => {
        if (method === 'eth_getProof') {
          return {
            accountProof: [bytesToHex(leafRlp)],
            balance: '0x' + balance.toString(16),
            nonce: '0x0',
            storageHash: '0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421',
            codeHash: '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470',
          };
        }
        throw new Error(`Unexpected RPC call: ${method}`);
      };

      const res = await verifyAccount(testAddr, {
        trustedStateRoot: root,
        dispatcher: mockDispatcher,
      });

      expect(res.verified).toBe(true);
      expect(res.balance).toBe(balance);
    });
  });

  describe('3. RpcBackendManager Gateway Integration', () => {
    const testAddr = '0xd8da6bf26964af9d7eed9e03e53415d37aa96045';

    it('dispatches padded eth_getProof in Tier 2, verifies MPT proof, and promotes trust to MPT_VERIFIED', async () => {
      const balance = 42_000_000_000_000_000n;
      const nonce = 1n;
      const key = keccak256(testAddr as `0x${string}`);
      const accountRlp = buildAccountRlp({ balance, nonce });
      const { leafRlp, root } = buildLeafNode(key, accountRlp);

      let lastBatchLength = 0;

      const server = createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          const parsed = JSON.parse(body);
          if (Array.isArray(parsed)) {
            lastBatchLength = parsed.length;
            const answers = parsed.map((item) => {
              const isTarget = item.params?.[0]?.toLowerCase() === testAddr.toLowerCase();
              return {
                jsonrpc: '2.0',
                id: item.id,
                result: {
                  address: item.params[0],
                  accountProof: isTarget ? [bytesToHex(leafRlp)] : ['0x'],
                  balance: isTarget ? '0x' + balance.toString(16) : '0x0',
                  nonce: '0x' + (isTarget ? nonce.toString(16) : '0'),
                  storageHash: '0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421',
                  codeHash: '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470',
                  storageProof: [],
                },
              };
            });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(answers));
            return;
          }

          if (parsed.method === 'eth_getProof') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              result: {
                address: parsed.params?.[0],
                accountProof: ['0x'],
                balance: '0x0',
                nonce: '0x0',
                storageHash: '0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421',
                codeHash: '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470',
                storageProof: [],
              },
            }));
            return;
          }

          if (parsed.method === 'eth_chainId') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: `0x${SEPOLIA_CHAIN_ID.toString(16)}` }));
            return;
          }
          if (parsed.method === 'eth_blockNumber') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: '0x1000' }));
            return;
          }
          if (parsed.method === 'eth_getBlockByNumber') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              result: {
                number: '0x1000',
                stateRoot: root,
              },
            }));
            return;
          }

          res.writeHead(404);
          res.end();
        });
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      cleanups.push(() => closeHttp(server));
      const port = (server.address() as AddressInfo).port;
      const url = `http://127.0.0.1:${port}`;

      const manager = new RpcBackendManager({
        tierOrder: [2],
        tier2PublicRpc: {
          endpoints: [url],
          timeoutMs: 3000,
          crossCheck: false,
          mptVerification: true,
        },
        decoy: { enabled: true, k: 8 },
      });
      cleanups.push(() => manager.stop());

      await manager.start();
      expect(manager.getActiveTier()).toBe(2);

      // Dispatch single eth_getProof
      const req = { jsonrpc: '2.0', id: 55, method: 'eth_getProof', params: [testAddr, [], 'latest'] };
      const res = await manager.dispatch(JSON.stringify(req));

      expect(res.status).toBe(200);
      const data = JSON.parse(res.body);
      expect(data.id).toBe(55);
      expect(data.result.address.toLowerCase()).toBe(testAddr.toLowerCase());
      expect(data.result.accountProof).toEqual([bytesToHex(leafRlp)]);

      // Check decoy batching: exactly 8 requests went out to the node!
      expect(lastBatchLength).toBe(8);

      // Check MPT verification status: promoted to MPT_VERIFIED!
      const status = manager.getStatus();
      expect(status.trust).toBe('MPT_VERIFIED');
      expect(status.mptVerificationActive).toBe(true);
    });

    it('fails closed when an upstream node returns a forged MPT proof', async () => {
      const key = keccak256(testAddr as `0x${string}`);
      const accountRlp = buildAccountRlp({ balance: 1n });
      const { leafRlp, root } = buildLeafNode(key, accountRlp);

      // Tamper the leaf node
      const tampered = new Uint8Array(leafRlp);
      tampered[8] = (tampered[8] ?? 0) ^ 0xff;

      const server = createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          const parsed = JSON.parse(body);
          if (Array.isArray(parsed)) {
            const answers = parsed.map((item) => ({
              jsonrpc: '2.0',
              id: item.id,
              result: {
                address: item.params[0],
                accountProof: [bytesToHex(tampered)],
                balance: '0x1',
                nonce: '0x0',
                storageHash: '0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421',
                codeHash: '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470',
                storageProof: [],
              },
            }));
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(answers));
            return;
          }

          if (parsed.method === 'eth_getProof') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              result: {
                address: parsed.params?.[0],
                accountProof: ['0x'],
                balance: '0x0',
                nonce: '0x0',
                storageHash: '0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421',
                codeHash: '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470',
                storageProof: [],
              },
            }));
            return;
          }

          if (parsed.method === 'eth_chainId') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: `0x${SEPOLIA_CHAIN_ID.toString(16)}` }));
            return;
          }
          if (parsed.method === 'eth_blockNumber') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: '0x1000' }));
            return;
          }
          if (parsed.method === 'eth_getBlockByNumber') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              result: {
                number: '0x1000',
                stateRoot: root,
              },
            }));
            return;
          }

          res.writeHead(404);
          res.end();
        });
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      cleanups.push(() => closeHttp(server));
      const port = (server.address() as AddressInfo).port;
      const url = `http://127.0.0.1:${port}`;

      const manager = new RpcBackendManager({
        tierOrder: [2],
        tier2PublicRpc: {
          endpoints: [url],
          timeoutMs: 3000,
          crossCheck: false,
          mptVerification: true,
        },
        decoy: { enabled: true, k: 8 },
      });
      cleanups.push(() => manager.stop());

      await manager.start();

      // Dispatch single eth_getProof
      const req = { jsonrpc: '2.0', id: 88, method: 'eth_getProof', params: [testAddr, [], 'latest'] };
      const res = await manager.dispatch(JSON.stringify(req));

      // Strict fail-closed!
      expect(res.status).toBe(503);
      const data = JSON.parse(res.body);
      expect(data.error.message).toContain('MPT_VERIFICATION_FAILED');
    });

    it('upgrades eth_getBalance to eth_getProof, mathematically verifies balance, and returns proven balance', async () => {
      const balance = 5_000_000_000_000_000_000n; // 5 ETH
      const nonce = 2n;
      const key = keccak256(testAddr as `0x${string}`);
      const accountRlp = buildAccountRlp({ balance, nonce });
      const { leafRlp, root } = buildLeafNode(key, accountRlp);

      let proofQueried = false;

      const server = createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          const parsed = JSON.parse(body);
          if (Array.isArray(parsed)) {
            if (parsed.some((it) => it.method === 'eth_getProof')) proofQueried = true;
            const answers = parsed.map((item) => {
              const isTarget = item.params?.[0]?.toLowerCase() === testAddr.toLowerCase();
              return {
                jsonrpc: '2.0',
                id: item.id,
                result: {
                  address: item.params[0],
                  accountProof: isTarget ? [bytesToHex(leafRlp)] : ['0x'],
                  balance: isTarget ? '0x' + balance.toString(16) : '0x0',
                  nonce: '0x' + (isTarget ? nonce.toString(16) : '0'),
                  storageHash: '0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421',
                  codeHash: '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470',
                  storageProof: [],
                },
              };
            });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(answers));
            return;
          }

          if (parsed.method === 'eth_getProof') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              result: {
                address: parsed.params?.[0],
                accountProof: ['0x'],
                balance: '0x0',
                nonce: '0x0',
                storageHash: '0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421',
                codeHash: '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470',
                storageProof: [],
              },
            }));
            return;
          }

          if (parsed.method === 'eth_chainId') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: `0x${SEPOLIA_CHAIN_ID.toString(16)}` }));
            return;
          }
          if (parsed.method === 'eth_blockNumber') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: '0x1000' }));
            return;
          }
          if (parsed.method === 'eth_getBlockByNumber') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              result: { number: '0x1000', stateRoot: root },
            }));
            return;
          }

          res.writeHead(404);
          res.end();
        });
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      cleanups.push(() => closeHttp(server));
      const port = (server.address() as AddressInfo).port;
      const url = `http://127.0.0.1:${port}`;

      const manager = new RpcBackendManager({
        tierOrder: [2],
        tier2PublicRpc: {
          endpoints: [url],
          timeoutMs: 3000,
          crossCheck: false,
          mptVerification: true,
        },
        decoy: { enabled: true, k: 8 },
      });
      cleanups.push(() => manager.stop());
      await manager.start();

      // Caller sends standard eth_getBalance query (like MetaMask does)
      const req = { jsonrpc: '2.0', id: 101, method: 'eth_getBalance', params: [testAddr, 'latest'] };
      const res = await manager.dispatch(JSON.stringify(req));

      expect(res.status).toBe(200);
      const data = JSON.parse(res.body);
      expect(data.id).toBe(101);
      // Returns exact verified balance string!
      expect(data.result).toBe('0x' + balance.toString(16));
      expect(proofQueried).toBe(true);
      expect(manager.getStatus().trust).toBe('MPT_VERIFIED');
    });

    it('catches a lying RPC node returning a fake balance in eth_getBalance and fails closed', async () => {
      const realBalance = 100n;
      const key = keccak256(testAddr as `0x${string}`);
      const accountRlp = buildAccountRlp({ balance: realBalance });
      const { leafRlp, root } = buildLeafNode(key, accountRlp);

      const server = createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          const parsed = JSON.parse(body);
          if (Array.isArray(parsed)) {
            // Malicious node reports fake balance (e.g. 9999999) while leaf RLP has realBalance
            const answers = parsed.map((item) => ({
              jsonrpc: '2.0',
              id: item.id,
              result: {
                address: item.params[0],
                accountProof: [bytesToHex(leafRlp)],
                balance: '0x9999999', // LIE!
                nonce: '0x0',
                storageHash: '0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421',
                codeHash: '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470',
                storageProof: [],
              },
            }));
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(answers));
            return;
          }

          if (parsed.method === 'eth_getProof') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              result: {
                address: parsed.params?.[0],
                accountProof: ['0x'],
                balance: '0x0',
                nonce: '0x0',
                storageHash: '0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421',
                codeHash: '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470',
                storageProof: [],
              },
            }));
            return;
          }

          if (parsed.method === 'eth_chainId') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: `0x${SEPOLIA_CHAIN_ID.toString(16)}` }));
            return;
          }
          if (parsed.method === 'eth_blockNumber') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: '0x1000' }));
            return;
          }
          if (parsed.method === 'eth_getBlockByNumber') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              result: { number: '0x1000', stateRoot: root },
            }));
            return;
          }

          res.writeHead(404);
          res.end();
        });
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      cleanups.push(() => closeHttp(server));
      const port = (server.address() as AddressInfo).port;
      const url = `http://127.0.0.1:${port}`;

      const manager = new RpcBackendManager({
        tierOrder: [2],
        tier2PublicRpc: {
          endpoints: [url],
          timeoutMs: 3000,
          crossCheck: false,
          mptVerification: true,
        },
        decoy: { enabled: true, k: 8 },
      });
      cleanups.push(() => manager.stop());
      await manager.start();

      // Caller sends standard eth_getBalance query
      const req = { jsonrpc: '2.0', id: 202, method: 'eth_getBalance', params: [testAddr, 'latest'] };
      const res = await manager.dispatch(JSON.stringify(req));

      // Gateway catches the lying node and fails closed!
      expect(res.status).toBe(503);
      const data = JSON.parse(res.body);
      expect(data.error.message).toContain('Balance mismatch');
    });

    it('switches dynamically between Unified, Tier 2, and Tier 1 layers via selectLayer', async () => {
      const server = createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          const parsed = JSON.parse(body);
          if (parsed.method === 'eth_chainId') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: `0x${SEPOLIA_CHAIN_ID.toString(16)}` }));
            return;
          }
          if (parsed.method === 'eth_blockNumber') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: '0x1000' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: '0x1' }));
        });
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      cleanups.push(() => closeHttp(server));
      const port = (server.address() as AddressInfo).port;
      const url = `http://127.0.0.1:${port}`;

      const manager = new RpcBackendManager({
        tierOrder: [2],
        tier2PublicRpc: {
          endpoints: [url],
          timeoutMs: 3000,
          crossCheck: true,
          mptVerification: true,
        },
        decoy: { enabled: true, k: 8 },
      });
      cleanups.push(() => manager.stop());
      await manager.start();

      // Switch to Tier 2 (Standard Public RPC without MPT verification)
      const res2 = await manager.selectLayer('tier2');
      expect(res2.ok).toBe(true);
      expect(res2.tier).toBe(2);
      expect(manager.getStatus().mptVerificationActive).toBe(false);
      expect(manager.getStatus().trust).toBe('CROSS_CHECKED');

      // Switch back to Unified (Tier 1+2 Hybrid with in-process MPT proofs)
      const resUnified = await manager.selectLayer('unified');
      expect(resUnified.ok).toBe(true);
      expect(resUnified.tier).toBe(2);
      expect(manager.getStatus().mptVerificationActive).toBe(true);
      expect(manager.getStatus().trust).toBe('MPT_VERIFIED');

      // Attempt switch to Tier 1 (Helios)
      const res1 = await manager.selectLayer('tier1');
      if (!res1.ok) {
        expect(res1.reason).toContain('Helios light client binary not found');
      }
    });
  });
});
