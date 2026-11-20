import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ActiveDecoyPool,
  DecoyPadder,
  ACTIVE_SEPOLIA_DECOYS,
  RpcBackendManager,
  SEPOLIA_CHAIN_ID,
  ANVIL_CHAIN_ID,
} from '../src/index.ts';

function closeHttp(s: HttpServer): Promise<void> {
  return new Promise((r) => {
    s.closeAllConnections?.();
    s.close(() => r());
  });
}

describe('Active Decoy Padder (§PHASE 2B.5)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!().catch(() => {});
    }
  });

  describe('ActiveDecoyPool', () => {
    it('initializes with seed active addresses and samples k distinct decoys excluding target', () => {
      const pool = new ActiveDecoyPool();
      expect(pool.size()).toBeGreaterThanOrEqual(16);

      const target = ACTIVE_SEPOLIA_DECOYS[0]!;
      const samples = pool.sample(7, target);
      expect(samples).toHaveLength(7);
      expect(samples).not.toContain(target.toLowerCase());
      const unique = new Set(samples);
      expect(unique.size).toBe(7);
    });

    it('ingests active senders (not recipients, often contracts) from block transactions', () => {
      const pool = new ActiveDecoyPool(['0x1111111111111111111111111111111111111111']);
      expect(pool.size()).toBe(1);

      pool.ingestBlock({
        transactions: [
          {
            from: '0x2222222222222222222222222222222222222222',
            to: '0x3333333333333333333333333333333333333333',
          },
          {
            from: '0x4444444444444444444444444444444444444444',
            to: null, // contract creation
          },
        ],
      });

      // Two live senders plus the one seed; the recipient 0x3333... is not a decoy (a token or router answers
      // eth_getCode unlike a wallet).
      expect(pool.size()).toBe(3);
      expect(pool.liveSize()).toBe(2);
      const samples = pool.sample(3, '0x1111111111111111111111111111111111111111');
      expect(samples).toHaveLength(2);
      expect(samples).toContain('0x2222222222222222222222222222222222222222');
      expect(samples).toContain('0x4444444444444444444444444444444444444444');
      expect(samples).not.toContain('0x3333333333333333333333333333333333333333');
    });
  });

  describe('DecoyPadder', () => {
    const padder = new DecoyPadder();

    it('identifies candidate single-address reads correctly', () => {
      const validAddr = '0x95222290DD7878C71B886995F9b5be3266DD4239';

      expect(padder.isCandidate({ method: 'eth_getBalance', params: [validAddr, 'latest'] })).toBe(true);
      expect(padder.isCandidate({ method: 'eth_getTransactionCount', params: [validAddr, 'pending'] })).toBe(true);
      expect(padder.isCandidate({ method: 'eth_getCode', params: [validAddr, 'latest'] })).toBe(true);

      // Non-candidates: batch requests, non-address methods, or malformed params
      expect(padder.isCandidate([{ method: 'eth_getBalance', params: [validAddr, 'latest'] }])).toBe(false);
      expect(padder.isCandidate({ method: 'eth_call', params: [{ to: validAddr }, 'latest'] })).toBe(false);
      expect(padder.isCandidate({ method: 'eth_blockNumber', params: [] })).toBe(false);
      expect(padder.isCandidate({ method: 'eth_sendRawTransaction', params: ['0x1234'] })).toBe(false);
      expect(padder.isCandidate({ method: 'eth_getBalance', params: ['not-an-address', 'latest'] })).toBe(false);
      expect(padder.isCandidate(null)).toBe(false);
    });

    it('pads candidate read into batch of 8 with 1 real query and 7 active decoys', () => {
      const realReq = {
        jsonrpc: '2.0',
        id: 42,
        method: 'eth_getBalance',
        params: ['0x95222290DD7878C71B886995F9b5be3266DD4239', 'latest'],
      };

      const padded = padder.pad(realReq, 8);
      expect(padded.batch).toHaveLength(8);
      expect(padded.realId).toBe(42);
      expect(padded.targetAddress).toBe(realReq.params[0]!.toLowerCase());

      const realInBatch = padded.batch.find((r) => r.id === padded.sentId);
      expect(realInBatch).toBeDefined();
      expect(realInBatch!.params[0]).toBe(realReq.params[0]!.toLowerCase());
      expect(realInBatch!.params[1]).toBe('latest');

      const decoysInBatch = padded.batch.filter((r) => r.id !== padded.sentId);
      expect(decoysInBatch).toHaveLength(7);
      for (const d of decoysInBatch) {
        expect(d.method).toBe('eth_getBalance');
        expect(d.params[1]).toBe('latest');
        expect(d.params[0]).not.toBe(realReq.params[0]!.toLowerCase());
        expect(/^0x[0-9a-fA-F]{40}$/.test(d.params[0]!)).toBe(true);
      }
    });

    it('gives the real request an id the read node cannot tell from the id of a decoy', () => {
      const padded = padder.pad({ jsonrpc: '2.0', id: 42, method: 'eth_getBalance', params: ['0x95222290DD7878C71B886995F9b5be3266DD4239', 'latest'] }, 8);
      // The caller's id never leaves the machine; every id is a fresh, distinct safe integer.
      expect(padded.batch.some((r) => r.id === 42)).toBe(false);
      expect(new Set(padded.batch.map((r) => r.id)).size).toBe(8);
      for (const r of padded.batch) {
        expect(Number.isSafeInteger(r.id)).toBe(true);
        expect(Object.keys(r).sort()).toEqual(['id', 'jsonrpc', 'method', 'params']);
      }
    });

    it('demuxes batch response and extracts only the real answer, under the id of the caller', () => {
      const padded = { realId: 42, sentId: 777 };
      const batchResponse = [
        { jsonrpc: '2.0', id: 111, result: '0x10' },
        { jsonrpc: '2.0', id: 777, result: '0x999999' },
        { jsonrpc: '2.0', id: 222, result: '0x20' },
      ];
      expect(padder.demux(batchResponse, padded)).toEqual({ jsonrpc: '2.0', id: 42, result: '0x999999' });

      // A string caller id is restored as it was
      expect(padder.demux([{ jsonrpc: '2.0', id: 777, result: '0x456' }], { realId: 'req_123', sentId: 777 })).toEqual({ jsonrpc: '2.0', id: 'req_123', result: '0x456' });
    });

    it('answers with an error, never the answer for a decoy, when the real answer is missing', () => {
      const out = padder.demux([{ jsonrpc: '2.0', id: 111, result: '0x10' }, { jsonrpc: '2.0', id: 222, result: '0x20' }], { realId: 42, sentId: 777 });
      expect(out.id).toBe(42);
      expect(out.result).toBeUndefined();
      expect(out.error.code).toBe(-32603);
      // Non-array error response is preserved
      const errorObj = { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Provider rate limited' } };
      expect(padder.demux(errorObj, { realId: 42, sentId: 777 })).toEqual(errorObj);
    });
  });

  describe('RpcBackendManager Integration with Active Decoy Reads', () => {
    it('dispatches balance query as batch of 8 to upstream and returns only real answer to caller', async () => {
      let receivedBody: any = null;

      const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c as Buffer));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          res.writeHead(200, { 'content-type': 'application/json' });

          if (body?.method === 'eth_chainId') {
            res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: '0xaa36a7' }));
            return;
          }
          if (body?.method === 'eth_blockNumber') {
            res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: '0x10' }));
            return;
          }

          // Read node receiving padded batch of 8
          if (Array.isArray(body)) {
            receivedBody = body;
            const answers = body.map((r: any) => ({
              jsonrpc: '2.0',
              id: r.id,
              result: r.params?.[0] === '0x95222290dd7878c71b886995f9b5be3266dd4239' ? '0x5af3107a4000' : '0x0',
            }));
            res.end(JSON.stringify(answers));
            return;
          }

          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: '0x1' }));
        });
      });

      const port = await new Promise<number>((resolvePort, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolvePort((server.address() as AddressInfo).port));
      });
      cleanups.push(() => closeHttp(server));

      const manager = new RpcBackendManager({
        tierOrder: [2],
        tier2PublicRpc: { endpoints: [`http://127.0.0.1:${port}`], timeoutMs: 1000 },
        decoy: { enabled: true, k: 8 },
      });
      await manager.start();
      cleanups.push(() => manager.stop());

      const userAddr = '0x95222290DD7878C71B886995F9b5be3266DD4239';
      const clientReq = JSON.stringify({
        jsonrpc: '2.0',
        id: 101,
        method: 'eth_getBalance',
        params: [userAddr, 'latest'],
      });

      const dispatchRes = await manager.dispatch(clientReq);
      expect(dispatchRes.status).toBe(200);

      // Verify that upstream node saw a batch of 8
      expect(receivedBody).toBeDefined();
      expect(Array.isArray(receivedBody)).toBe(true);
      expect(receivedBody).toHaveLength(8);
      expect(receivedBody.some((r: any) => r.id === 101)).toBe(false);

      // Verify client received only their single answer
      const clientAnswer = JSON.parse(dispatchRes.body);
      expect(Array.isArray(clientAnswer)).toBe(false);
      expect(clientAnswer.id).toBe(101);
      expect(clientAnswer.result).toBe('0x5af3107a4000');
    });

    it('bypasses decoy padding when decoy.enabled is false', async () => {
      let receivedBody: any = null;

      const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c as Buffer));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          res.writeHead(200, { 'content-type': 'application/json' });

          if (body?.method === 'eth_chainId') {
            res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: '0xaa36a7' }));
            return;
          }
          if (body?.method === 'eth_blockNumber') {
            res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: '0x10' }));
            return;
          }

          receivedBody = body;
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: '0x123' }));
        });
      });

      const port = await new Promise<number>((resolvePort, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolvePort((server.address() as AddressInfo).port));
      });
      cleanups.push(() => closeHttp(server));

      const manager = new RpcBackendManager({
        tierOrder: [2],
        tier2PublicRpc: { endpoints: [`http://127.0.0.1:${port}`], timeoutMs: 1000 },
        decoy: { enabled: false, k: 8 },
      });
      await manager.start();
      cleanups.push(() => manager.stop());

      const userAddr = '0x95222290DD7878C71B886995F9b5be3266DD4239';
      const clientReq = JSON.stringify({
        jsonrpc: '2.0',
        id: 102,
        method: 'eth_getBalance',
        params: [userAddr, 'latest'],
      });

      const dispatchRes = await manager.dispatch(clientReq);
      expect(dispatchRes.status).toBe(200);

      // Verify upstream node saw a single request, NOT a batch
      expect(receivedBody).toBeDefined();
      expect(Array.isArray(receivedBody)).toBe(false);
      expect(receivedBody.id).toBe(102);
    });
  });
});
