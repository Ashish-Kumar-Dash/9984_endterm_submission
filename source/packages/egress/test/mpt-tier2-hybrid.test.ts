/**
 * Account proofs (Tier 2, opt-in): balance and nonce reads answered from an eth_getProof checked in this process
 * against the state root of a block header that two providers agree on.
 *
 * What these tests hold the gateway to:
 * - the state root comes from two providers that agree on the block, never from the provider that sends the proof;
 * - the second provider is asked for a block header only: it never sees the account;
 * - a proof that does not match the agreed root, an answer that differs from its own proof, an empty proof for a
 *   non-empty trie, or two providers reporting different roots: nothing is answered (503);
 * - a read the proofs cannot cover (`pending`, no eth_getProof at the provider) takes the usual cross-checked path;
 * - off by default; trust stays CROSS_CHECKED (a proof against an agreed root is not a consensus proof).
 */
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { keccak256, type Hex } from 'viem';
import { DecoyPadder, RpcBackendManager, SEPOLIA_CHAIN_ID, type RpcInputConfig } from '../src/index.ts';
import {
  EMPTY_TRIE_ROOT,
  rlpEncodeBytes,
  rlpEncodeList,
  rlpEncodeUint,
  verifyAccountProofData,
  verifyMptProof,
} from '../src/merkleVerifier.ts';

const EMPTY_CODE = '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470';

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
  for (let i = 0; i < out.length; i++) out[i] = parseInt(padded.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): Hex {
  return ('0x' + Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('')) as Hex;
}

/** A trie of one leaf (the account at `key`): its root is the hash of the leaf. */
function buildLeafNode(key: Hex, value: Uint8Array): { leafRlp: Uint8Array; root: Hex } {
  const keyBytes = hexToBytes(key);
  const pathBytes = new Uint8Array(1 + 32);
  pathBytes[0] = 0x20; // leaf, even length
  pathBytes.set(keyBytes, 1);
  const leafRlp = rlpEncodeList([rlpEncodeBytes(pathBytes), rlpEncodeBytes(value)]);
  return { leafRlp, root: keccak256(bytesToHex(leafRlp)) };
}

function buildAccountRlp(opts: { nonce?: bigint; balance?: bigint; codeHash?: Hex }): Uint8Array {
  return rlpEncodeList([
    rlpEncodeUint(opts.nonce ?? 0n),
    rlpEncodeUint(opts.balance ?? 1_000_000_000_000_000_000n),
    rlpEncodeBytes(hexToBytes(EMPTY_TRIE_ROOT)),
    rlpEncodeBytes(hexToBytes(opts.codeHash ?? EMPTY_CODE)),
  ]);
}

const hex = (n: bigint | number) => `0x${n.toString(16)}`;

describe('account proofs (Tier 2)', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!().catch(() => {});
  });

  describe('decoy padding for eth_getProof', () => {
    const padder = new DecoyPadder();
    const testAddr = '0x5310E083cC907bCCFbE06710606E9D853F95947E';

    it('identifies eth_getProof as a paddable read candidate', () => {
      expect(padder.isCandidate({ method: 'eth_getProof', params: [testAddr, [], 'latest'] })).toBe(true);
    });

    it('pads eth_getProof into a batch of k=8 requests with distinct addresses, keys and block kept', () => {
      const padded = padder.pad({ jsonrpc: '2.0', id: 42, method: 'eth_getProof', params: [testAddr, [], '0x10'] }, 8);
      expect(padded.batch).toHaveLength(8);
      const addrs = padded.batch.map((r) => r.params[0].toLowerCase());
      expect(new Set(addrs).size).toBe(8);
      expect(addrs).toContain(testAddr.toLowerCase());
      for (const req of padded.batch) {
        expect(req.method).toBe('eth_getProof');
        expect(req.params[1]).toEqual([]);
        expect(req.params[2]).toBe('0x10');
      }
    });

    it('demuxes the real proof from a batch response', () => {
      const padded = padder.pad({ jsonrpc: '2.0', id: 99, method: 'eth_getProof', params: [testAddr, [], 'latest'] }, 8);
      const batchRes = padded.batch.map((req) => ({
        jsonrpc: '2.0',
        id: req.id,
        result: { address: req.params[0], balance: req.params[0].toLowerCase() === testAddr.toLowerCase() ? '0x100' : '0x0', accountProof: ['0x1234'] },
      }));
      const single = padder.demux(batchRes, padded);
      expect(single.id).toBe(99);
      expect(single.result.balance).toBe('0x100');
    });
  });

  describe('the proof verifier', () => {
    const addr = '0xd8da6bf26964af9d7eed9e03e53415d37aa96045' as const;
    const other = '0x5310e083cc907bccfbe06710606e9d853f95947e' as const;

    it('verifies a leaf proof and returns the balance and nonce', () => {
      const { leafRlp, root } = buildLeafNode(keccak256(addr), buildAccountRlp({ balance: 2_500n, nonce: 7n }));
      const res = verifyAccountProofData(addr, { accountProof: [bytesToHex(leafRlp)] }, root);
      expect(res).toMatchObject({ verified: true, balance: 2_500n, nonce: 7n, stateRoot: root });
    });

    it('rejects a tampered proof', () => {
      const { leafRlp, root } = buildLeafNode(keccak256(addr), buildAccountRlp({ balance: 100n }));
      const tampered = new Uint8Array(leafRlp);
      tampered[10] = (tampered[10] ?? 0) ^ 0xff;
      expect(verifyAccountProofData(addr, { accountProof: [bytesToHex(tampered)] }, root).verified).toBe(false);
    });

    it('rejects an empty proof unless the trie is empty: it proved "balance 0" for any account', () => {
      const { root } = buildLeafNode(keccak256(addr), buildAccountRlp({ balance: 100n }));
      expect(verifyMptProof([], root, keccak256(other))).toBeNull();
      expect(verifyAccountProofData(other, { accountProof: [] }, root).verified).toBe(false);
      expect(verifyAccountProofData(other, { accountProof: [] }, EMPTY_TRIE_ROOT)).toMatchObject({ verified: true, balance: 0n, nonce: 0n });
    });

    it('accepts a leaf of another key as proof that an account is absent, only as the last node', () => {
      const { leafRlp, root } = buildLeafNode(keccak256(addr), buildAccountRlp({ balance: 100n }));
      expect(verifyMptProof([bytesToHex(leafRlp)], root, keccak256(other))).toBe('0x');
      expect(verifyAccountProofData(other, { accountProof: [bytesToHex(leafRlp)] }, root)).toMatchObject({ verified: true, balance: 0n });
      // Trailing nodes after the point of divergence are not a valid proof.
      expect(verifyMptProof([bytesToHex(leafRlp), bytesToHex(leafRlp)], root, keccak256(other))).toBeNull();
    });

  });

  describe('the gateway', () => {
    const addr = '0xd8da6bf26964af9d7eed9e03e53415d37aa96045';
    const balance = 42_000_000_000_000_000n;
    const nonce = 3n;
    const { leafRlp, root: ROOT } = buildLeafNode(keccak256(addr), buildAccountRlp({ balance, nonce }));
    const goodProof = () => ({
      address: addr,
      accountProof: [bytesToHex(leafRlp)],
      balance: hex(balance),
      nonce: hex(nonce),
      storageHash: EMPTY_TRIE_ROOT,
      codeHash: EMPTY_CODE,
      storageProof: [],
    });

    interface NodeOpts {
      head?: number;
      /** State root this node reports for a block. */
      rootAt?: (n: number) => string;
      /** Answer to eth_getProof for the real account (decoys get an empty-account answer). */
      proof?: (tag: string) => { result?: unknown; error?: unknown };
      /** Answer to eth_getCode for any address (default `0x`: an account with no code). */
      code?: (address: string, tag: string) => string;
    }

    /** A fake Sepolia node; every request it gets is kept in `calls`. */
    async function node(opts: NodeOpts = {}) {
      const head = opts.head ?? 0x1000;
      const rootAt = opts.rootAt ?? (() => ROOT);
      const calls: Array<{ method: string; params: unknown[] }> = [];
      const answer = (item: any) => {
        const params: unknown[] = item.params ?? [];
        calls.push({ method: item.method, params });
        const ok = (result: unknown) => ({ jsonrpc: '2.0', id: item.id, result });
        switch (item.method) {
          case 'eth_chainId':
            return ok(hex(SEPOLIA_CHAIN_ID));
          case 'eth_blockNumber':
            return ok(hex(head));
          case 'eth_getBlockByNumber': {
            const n = params[0] === 'latest' ? head : Number(BigInt(params[0] as string));
            if (n > head) return ok(null);
            return ok({ number: hex(n), hash: `0x${n.toString(16).padStart(64, 'b')}`, stateRoot: rootAt(n), timestamp: hex(Math.floor(Date.now() / 1000)), transactions: [] });
          }
          case 'eth_getProof': {
            if (String(params[0]).toLowerCase() !== addr) {
              return ok({ address: params[0], accountProof: [], balance: '0x0', nonce: '0x0', storageHash: EMPTY_TRIE_ROOT, codeHash: EMPTY_CODE, storageProof: [] });
            }
            const r = opts.proof ? opts.proof(String(params[2])) : { result: goodProof() };
            return { jsonrpc: '2.0', id: item.id, ...r };
          }
          case 'eth_getCode':
            return ok(opts.code ? opts.code(String(params[0]), String(params[1])) : '0x');
          case 'eth_getBalance':
            return ok(String(params[0]).toLowerCase() === addr ? hex(balance) : '0x0');
          case 'eth_getTransactionCount':
            return ok(hex(nonce));
          default:
            return { jsonrpc: '2.0', id: item.id, error: { code: -32601, message: 'method not found' } };
        }
      };
      const server = createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          const parsed = JSON.parse(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(Array.isArray(parsed) ? parsed.map(answer) : answer(parsed)));
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      cleanups.push(() => closeHttp(server));
      return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls };
    }

    async function manager(urls: string[], extra: Partial<RpcInputConfig> = {}, accountProofs = true) {
      const m = new RpcBackendManager({
        tierOrder: [2],
        tier2PublicRpc: { endpoints: urls, timeoutMs: 5000, crossCheck: true, accountProofs },
        decoy: { enabled: false },
        jitter: { enabled: false },
        ...extra,
      });
      cleanups.push(() => m.stop());
      await m.start();
      expect(m.getActiveTier()).toBe(2);
      return m;
    }

    const send = async (m: RpcBackendManager, method: string, params: unknown[]) => {
      const res = await m.dispatch(JSON.stringify({ jsonrpc: '2.0', id: 7, method, params }));
      return { status: res.status, body: JSON.parse(res.body) };
    };
    const sawAccount = (calls: Array<{ params: unknown[] }>) => JSON.stringify(calls).toLowerCase().includes(addr.slice(2));

    it('answers eth_getBalance from a proof checked against a block both providers report; the second never sees the account', async () => {
      const read = await node();
      const witness = await node();
      const m = await manager([read.url, witness.url]);

      const r = await send(m, 'eth_getBalance', [addr, 'latest']);
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ id: 7, result: hex(balance) });
      expect(read.calls.find((c) => c.method === 'eth_getProof')?.params).toEqual([addr, [], '0x1000']);
      expect(witness.calls.some((c) => c.method === 'eth_getBlockByNumber')).toBe(true);
      expect(sawAccount(witness.calls)).toBe(false);
      // A proof against a root two providers agree on is cross-checking's trust, not a consensus proof.
      expect(m.getStatus()).toMatchObject({ trust: 'CROSS_CHECKED', accountProofs: true });
    });

    it('answers the nonce at latest, and eth_getProof itself, the same way', async () => {
      const read = await node();
      const witness = await node();
      const m = await manager([read.url, witness.url]);
      expect((await send(m, 'eth_getTransactionCount', [addr, 'latest'])).body.result).toBe(hex(nonce));
      expect((await send(m, 'eth_getProof', [addr, [], 'latest'])).body.result.balance).toBe(hex(balance));
      expect(sawAccount(witness.calls)).toBe(false);
    });

    it('answers eth_getCode from code whose keccak256 is the codeHash in the account proof', async () => {
      const code = '0x60016000556001600055' as Hex;
      const codeHash = keccak256(code);
      const account = buildLeafNode(keccak256(addr), buildAccountRlp({ balance, nonce, codeHash }));
      const read = await node({
        rootAt: () => account.root,
        proof: () => ({ result: { ...goodProof(), accountProof: [bytesToHex(account.leafRlp)], codeHash } }),
        code: () => code,
      });
      const witness = await node({ rootAt: () => account.root });
      const m = await manager([read.url, witness.url]);

      const r = await send(m, 'eth_getCode', [addr, 'latest']);
      expect(r.status).toBe(200);
      expect(r.body.result).toBe(code);
      // The code is read at the block whose root the two providers agreed on.
      expect(read.calls.find((c) => c.method === 'eth_getCode')?.params).toEqual([addr, '0x1000']);
      expect(sawAccount(witness.calls)).toBe(false);
    });

    it('fails closed when the code is not the one the proof commits to', async () => {
      const codeHash = keccak256('0x6001' as Hex);
      const account = buildLeafNode(keccak256(addr), buildAccountRlp({ balance, nonce, codeHash }));
      const read = await node({
        rootAt: () => account.root,
        proof: () => ({ result: { ...goodProof(), accountProof: [bytesToHex(account.leafRlp)], codeHash } }),
        // A node claiming this address holds other code than the account proof commits to.
        code: () => '0x6002600055',
      });
      const witness = await node({ rootAt: () => account.root });
      const m = await manager([read.url, witness.url]);

      const r = await send(m, 'eth_getCode', [addr, 'latest']);
      expect(r.status).toBe(503);
      expect(r.body.error.message).toMatch(/MPT_VERIFICATION_FAILED: the code does not match/);
    });

    it('answers eth_getCode 0x for an account whose proof has the empty code hash', async () => {
      const read = await node();
      const witness = await node();
      const m = await manager([read.url, witness.url]);
      const r = await send(m, 'eth_getCode', [addr, 'latest']);
      expect(r.status).toBe(200);
      expect(r.body.result).toBe('0x');
    });

    it('asks for the proof at the lower head when the two providers are at different heights', async () => {
      const read = await node({ head: 0x1002 });
      const witness = await node({ head: 0x1000 });
      const m = await manager([read.url, witness.url]);
      expect((await send(m, 'eth_getBalance', [addr, 'latest'])).body.result).toBe(hex(balance));
      expect(read.calls.find((c) => c.method === 'eth_getProof')?.params[2]).toBe('0x1000');
    });

    it('fails closed when the read provider sends a proof that does not match the agreed root', async () => {
      const forged = buildLeafNode(keccak256(addr), buildAccountRlp({ balance: 10n ** 24n, nonce }));
      const read = await node({ proof: () => ({ result: { ...goodProof(), accountProof: [bytesToHex(forged.leafRlp)], balance: hex(10n ** 24n) } }) });
      const witness = await node();
      const m = await manager([read.url, witness.url]);
      const r = await send(m, 'eth_getBalance', [addr, 'latest']);
      expect(r.status).toBe(503);
      expect(r.body.error.message).toMatch(/^MPT_VERIFICATION_FAILED/);
    });

    it('fails closed when the answer differs from its own valid proof', async () => {
      const read = await node({ proof: () => ({ result: { ...goodProof(), balance: hex(balance * 1000n) } }) });
      const witness = await node();
      const m = await manager([read.url, witness.url]);
      const r = await send(m, 'eth_getBalance', [addr, 'latest']);
      expect(r.status).toBe(503);
      expect(r.body.error.message).toContain('differs from what its proof shows');
    });

    it('fails closed on an empty proof ("no such account, balance 0") for a non-empty state root', async () => {
      const read = await node({ proof: () => ({ result: { ...goodProof(), accountProof: [], balance: '0x0', nonce: '0x0' } }) });
      const witness = await node();
      const m = await manager([read.url, witness.url]);
      const r = await send(m, 'eth_getBalance', [addr, 'latest']);
      expect(r.status).toBe(503);
      expect(r.body.error.message).toMatch(/^MPT_VERIFICATION_FAILED/);
    });

    it('fails closed when the two providers report different state roots for the block', async () => {
      const read = await node({ rootAt: () => `0x${'ab'.repeat(32)}` });
      const witness = await node();
      const m = await manager([read.url, witness.url]);
      const r = await send(m, 'eth_getBalance', [addr, 'latest']);
      expect(r.status).toBe(503);
      expect(r.body.error.message).toBe('RPC providers disagree about chain state');
      expect(read.calls.some((c) => c.method === 'eth_getProof')).toBe(false);
    });

    it('a pending nonce read (a wallet\'s next nonce) takes the usual cross-checked path', async () => {
      const read = await node();
      const witness = await node();
      const m = await manager([read.url, witness.url]);
      expect((await send(m, 'eth_getTransactionCount', [addr, 'pending'])).body.result).toBe(hex(nonce));
      expect(read.calls.some((c) => c.method === 'eth_getProof')).toBe(false);
      expect(witness.calls.some((c) => c.method === 'eth_getTransactionCount')).toBe(true);
    });

    it('a provider without eth_getProof: the read is cross-checked as before, and the proof is not asked again', async () => {
      const read = await node({ proof: () => ({ error: { code: -32601, message: 'the method eth_getProof does not exist' } }) });
      const witness = await node();
      const m = await manager([read.url, witness.url]);
      expect((await send(m, 'eth_getBalance', [addr, 'latest'])).body.result).toBe(hex(balance));
      expect((await send(m, 'eth_getBalance', [addr, 'latest'])).body.result).toBe(hex(balance));
      expect(read.calls.filter((c) => c.method === 'eth_getProof')).toHaveLength(1);
      expect(witness.calls.some((c) => c.method === 'eth_getBalance')).toBe(true);
    });

    it('is off by default: reads are cross-checked as before and no proof is asked', async () => {
      const read = await node();
      const witness = await node();
      const m = await manager([read.url, witness.url], {}, false);
      expect((await send(m, 'eth_getBalance', [addr, 'latest'])).body.result).toBe(hex(balance));
      expect(read.calls.some((c) => c.method === 'eth_getProof')).toBe(false);
      expect(m.getStatus().accountProofs).toBe(false);
    });

    it('pads the proof request with decoys like any read', async () => {
      const read = await node();
      const witness = await node();
      const m = await manager([read.url, witness.url], { decoy: { enabled: true, k: 8 } });
      expect((await send(m, 'eth_getBalance', [addr, 'latest'])).body.result).toBe(hex(balance));
      const proofs = read.calls.filter((c) => c.method === 'eth_getProof');
      expect(proofs).toHaveLength(8);
      expect(new Set(proofs.map((c) => String(c.params[0]).toLowerCase())).size).toBe(8);
      expect(sawAccount(witness.calls)).toBe(false);
    });

    it('selectLayer turns proofs on and off; refused with one provider or with your own node', async () => {
      const read = await node();
      const witness = await node();
      const m = await manager([read.url, witness.url], {}, false);
      expect(await m.selectLayer('tier2-proofs')).toEqual({ ok: true });
      expect(m.getStatus().accountProofs).toBe(true);
      expect(await m.selectLayer('tier2')).toEqual({ ok: true });
      expect(m.getStatus().accountProofs).toBe(false);

      const single = new RpcBackendManager({ tierOrder: [2], tier2PublicRpc: { endpoints: [read.url], crossCheck: true } });
      expect((await single.selectLayer('tier2-proofs')).ok).toBe(false);
      const own = new RpcBackendManager({ ownNode: { url: read.url } });
      const refused = await own.selectLayer('tier1');
      expect(refused.ok).toBe(false);
      expect(refused.reason).toContain('own node');
    });
  });
});
