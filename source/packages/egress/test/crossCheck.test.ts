import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { RpcBackendManager, type EgressRecord } from '../src/index.ts';
import { sameAnswer } from '../src/crossCheck.ts';

const ALICE = '0x00000000000000000000000000000000000a11ce';
const TX = `0x${'ab'.repeat(32)}`;

type Answer = (method: string, params: any[]) => unknown;

/** A fake Sepolia node: chain id and head fixed, everything else from `answer`. `null` from answer = JSON-RPC error. */
async function node(head: number, answer: Answer): Promise<{ url: string; server: Server; calls: string[] }> {
  const calls: string[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const one = (r: any) => {
        calls.push(r.method);
        if (r.method === 'eth_chainId') return { jsonrpc: '2.0', id: r.id, result: '0xaa36a7' };
        if (r.method === 'eth_blockNumber') return { jsonrpc: '2.0', id: r.id, result: `0x${head.toString(16)}` };
        const result = answer(r.method, r.params ?? []);
        return result === undefined
          ? { jsonrpc: '2.0', id: r.id, error: { code: -32005, message: 'rate limited' } }
          : { jsonrpc: '2.0', id: r.id, result };
      };
      const parsed = JSON.parse(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(Array.isArray(parsed) ? parsed.map(one) : one(parsed)));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server, calls };
}

const servers: Server[] = [];
const managers: RpcBackendManager[] = [];
afterEach(async () => {
  for (const m of managers.splice(0)) await m.stop();
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
});

async function manager(...nodes: Array<{ url: string; server: Server }>) {
  servers.push(...nodes.map((n) => n.server));
  const records: EgressRecord[] = [];
  const m = new RpcBackendManager(
    { tierOrder: [2], tier2PublicRpc: { endpoints: nodes.map((n) => n.url), timeoutMs: 1000 }, jitter: { enabled: false } },
    { onEgressRecord: (r) => records.push(r) }
  );
  managers.push(m);
  await m.start();
  return { m, records };
}

const ask = async (m: RpcBackendManager, method: string, params: unknown[]) => {
  const res = await m.dispatch(JSON.stringify({ jsonrpc: '2.0', id: 7, method, params }));
  return { status: res.status, body: JSON.parse(res.body) };
};

const balance = (v: string): Answer => (method) => (method === 'eth_getBalance' ? v : undefined);

describe('Tier 2 cross-check', () => {
  it('two providers that agree: the answer is returned and the tier says CROSS_CHECKED', async () => {
    const a = await node(100, balance('0x10'));
    const b = await node(100, balance('0x10'));
    const { m, records } = await manager(a, b);
    expect(m.getStatus().trust).toBe('CROSS_CHECKED');
    const r = await ask(m, 'eth_getBalance', [ALICE, 'latest']);
    expect(r.body.result).toBe('0x10');
    expect(b.calls).toContain('eth_getBalance');
    expect(records.some((x) => x.purpose === 'cross-check:eth_getBalance')).toBe(true);
  });

  it('a provider lying about a balance fails closed: no answer reaches the caller', async () => {
    const a = await node(100, balance('0x10'));
    const b = await node(100, balance('0xffffff'));
    const { m } = await manager(a, b);
    const r = await ask(m, 'eth_getBalance', [ALICE, '0x64']);
    expect(r.status).toBe(503);
    expect(r.body.result).toBeUndefined();
    expect(r.body.error.message).toMatch(/disagree/);
  });

  it('a lie at "latest" is still caught after pinning both providers to one block', async () => {
    const a = await node(100, balance('0x10'));
    const b = await node(101, balance('0xffffff'));
    const { m } = await manager(a, b);
    const r = await ask(m, 'eth_getBalance', [ALICE, 'latest']);
    expect(r.status).toBe(503);
  });

  it('providers at different heads: compared again at the lower head, and that answer is returned', async () => {
    // Balance changed at block 101; A is at 100, B at 101.
    const at = (head: number): Answer => (method, params) => {
      if (method !== 'eth_getBalance') return undefined;
      const block = params[1] === 'latest' ? head : Number(BigInt(params[1]));
      return block >= 101 ? '0x20' : '0x10';
    };
    const a = await node(100, at(100));
    const b = await node(101, at(101));
    const { m } = await manager(a, b);
    const r = await ask(m, 'eth_getBalance', [ALICE, 'latest']);
    expect(r.status).toBe(200);
    expect(r.body.result).toBe('0x10');
    expect(r.body.id).toBe(7);
  });

  it('a witness that cannot answer is skipped; with none left the request fails closed', async () => {
    const a = await node(100, balance('0x10'));
    const down = await node(100, () => undefined);
    const c = await node(100, balance('0x10'));
    const ok = await manager(a, down, c);
    expect((await ask(ok.m, 'eth_getBalance', [ALICE, '0x64'])).body.result).toBe('0x10');

    const a2 = await node(100, balance('0x10'));
    const down2 = await node(100, () => undefined);
    const none = await manager(a2, down2);
    const r = await ask(none.m, 'eth_getBalance', [ALICE, '0x64']);
    expect(r.status).toBe(503);
    expect(r.body.error.message).toMatch(/cannot cross-check/);
  });

  it('receipts: extra fields and key order are fine, a changed recipient is not, a missing one means "not yet"', async () => {
    const receipt = { transactionHash: TX, status: '0x1', to: ALICE, logs: [], blockHash: `0x${'11'.repeat(32)}` };
    const answer = (r: unknown): Answer => (method) => (method === 'eth_getTransactionReceipt' ? r : undefined);

    const a = await node(100, answer(receipt));
    const b = await node(100, answer({ blockTimestamp: '0x1', ...receipt, to: ALICE.toUpperCase().replace('0X', '0x') }));
    expect((await ask((await manager(a, b)).m, 'eth_getTransactionReceipt', [TX])).body.result.to).toBe(ALICE);

    const c = await node(100, answer(receipt));
    const d = await node(100, answer({ ...receipt, to: `0x${'66'.repeat(20)}` }));
    expect((await ask((await manager(c, d)).m, 'eth_getTransactionReceipt', [TX])).status).toBe(503);

    const e = await node(100, answer(receipt));
    const f = await node(100, answer(null));
    const r = await ask((await manager(e, f)).m, 'eth_getTransactionReceipt', [TX]);
    expect(r.status).toBe(200);
    expect(r.body.result).toBeNull();
  });

  it('a transaction mined on one provider and pending on the other is "pending", not a disagreement', async () => {
    const pending = { hash: TX, from: ALICE, to: `0x${'22'.repeat(20)}`, value: '0x1', input: '0x', nonce: '0x5', gasPrice: '0x77359400', blockHash: null, blockNumber: null, transactionIndex: null };
    const mined = { ...pending, gasPrice: '0x3b9aca00', blockHash: `0x${'11'.repeat(32)}`, blockNumber: '0x64', transactionIndex: '0x0' };
    const answer = (t: unknown): Answer => (method) => (method === 'eth_getTransactionByHash' ? t : undefined);

    // Before: blockHash/blockNumber differ, the cross-check failed closed, and every poll right after mining got a 503.
    const a = await node(100, answer(mined));
    const b = await node(100, answer(pending));
    const r = await ask((await manager(a, b)).m, 'eth_getTransactionByHash', [TX]);
    expect(r.status).toBe(200);
    expect(r.body.result).toMatchObject({ hash: TX, from: ALICE, blockHash: null, blockNumber: null, transactionIndex: null });

    // The transaction itself must still agree: a pending copy with another recipient is a lie, not lag.
    const c = await node(100, answer(mined));
    const d = await node(100, answer({ ...pending, to: `0x${'66'.repeat(20)}` }));
    expect((await ask((await manager(c, d)).m, 'eth_getTransactionByHash', [TX])).status).toBe(503);

    // Mined on both: the block is reported.
    const e = await node(100, answer(mined));
    const f = await node(100, answer(mined));
    expect((await ask((await manager(e, f)).m, 'eth_getTransactionByHash', [TX])).body.result.blockNumber).toBe('0x64');
  });

  it('only state reads and receipts are cross-checked; a single provider stays UNVERIFIED', async () => {
    const a = await node(100, (method) => (method === 'eth_gasPrice' ? '0x5' : undefined));
    const b = await node(100, () => undefined);
    const { m } = await manager(a, b);
    expect((await ask(m, 'eth_gasPrice', [])).body.result).toBe('0x5');
    expect(b.calls).not.toContain('eth_gasPrice');

    const solo = await manager(await node(100, balance('0x10')));
    expect(solo.m.getStatus().trust).toBe('UNVERIFIED');
    expect((await ask(solo.m, 'eth_getBalance', [ALICE, 'latest'])).body.result).toBe('0x10');
  });

  it('sameAnswer: hex case and optional fields do not matter, core fields do', () => {
    expect(sameAnswer('0xAB', '0xab')).toBe(true);
    expect(sameAnswer({ status: '0x1', extra: 1 }, { status: '0x1' })).toBe(true);
    expect(sameAnswer({ status: '0x1', logs: [] }, { status: '0x1' })).toBe(false);
    expect(sameAnswer({ logs: [{ data: '0x01' }] }, { logs: [{ data: '0x02' }] })).toBe(false);
    expect(sameAnswer([1, 2], [1])).toBe(false);
  });
});
