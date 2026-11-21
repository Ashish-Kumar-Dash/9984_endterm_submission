import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { providerRefused, RpcBackendManager } from '../src/index.ts';

/**
 * A provider that refuses for its own reasons (capacity, plan) is skipped for the next one; a refusal of the request
 * itself goes back to the caller. Seen on 2026-11-20: 1rpc answered HTTP 400 "chain is not available on free plan" (a
 * drpc message) for a receipt, and HTTP 200 with -32005 "rate limit exceeded" for a broadcast. Only 429 and 5xx used to
 * move to the next provider, so both reached MetaMask as errors.
 */
const rpcError = (code: number, message: string) => JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code, message } });

describe('providerRefused', () => {
  it.each([
    ['HTTP 429', 429, ''],
    ['HTTP 503', 503, ''],
    ['HTTP 400, free plan (drpc behind 1rpc)', 400, rpcError(35, 'chain is not available on free plan, please upgrade to paid plan')],
    ['HTTP 200, -32005 rate limit (1rpc)', 200, rpcError(-32005, 'rate limit exceeded')],
    ['HTTP 200, -32001 usage limit (1rpc)', 200, rpcError(-32001, "You've reached the usage limit for your current plan. To continue with higher limits and uninterrupted access, please upgrade here: https://www.1rpc.io/#pricing")],
    ['HTTP 200, out of sync (helios)', 200, rpcError(-32000, 'out of sync: 400 seconds behind')],
    ['HTTP 200, credits exhausted', 200, rpcError(-32000, 'Daily credits exhausted, please upgrade your plan')],
    ['HTTP 200, too many requests (onfinality)', 200, rpcError(-32029, 'Too Many Requests, Please apply an OnFinality API key')],
    ['HTTP 200, batch with one rate-limited item', 200, JSON.stringify([{ jsonrpc: '2.0', id: 1, result: '0x1' }, { jsonrpc: '2.0', id: 2, error: { code: -32005, message: 'limit' } }])],
    ['HTTP 403, plain-text rate limit', 403, 'Rate limit reached'],
  ])('%s: ask another provider', (_name, status, body) => {
    expect(providerRefused(status, body)).toBe(true);
  });

  it.each([
    ['a normal answer', 200, JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x1' })],
    ['nonce too low', 200, rpcError(-32000, 'nonce too low')],
    ['a revert', 200, rpcError(3, 'execution reverted: ERC20: transfer amount exceeds balance')],
    ['insufficient funds', 200, rpcError(-32000, 'insufficient funds for gas * price + value')],
    ['a bad parameter, HTTP 400', 400, rpcError(-32602, 'invalid argument 0: hex string has odd length')],
  ])('%s: goes back to the caller as it is', (_name, status, body) => {
    expect(providerRefused(status, body)).toBe(false);
  });
});

const servers: Server[] = [];
const managers: RpcBackendManager[] = [];
afterEach(async () => {
  for (const m of managers.splice(0)) await m.stop();
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
});

/** A fake Sepolia node: chain id and head answered, every other method answered by `other`. */
async function node(other: (method: string) => { status: number; body: (id: unknown) => string }): Promise<{ url: string; calls: string[] }> {
  const calls: string[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const r = JSON.parse(body);
      calls.push(r.method);
      if (r.method === 'eth_chainId' || r.method === 'eth_blockNumber') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: r.id, result: r.method === 'eth_chainId' ? '0xaa36a7' : '0x64' }));
        return;
      }
      const a = other(r.method);
      res.writeHead(a.status, { 'Content-Type': 'application/json' });
      res.end(a.body(r.id));
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls };
}

// A generous timeout: under full-suite load a loopback reply can take over a second, and a timeout fails over to the next
// provider, which is not what these tests are about.
async function manager(...urls: string[]) {
  const m = new RpcBackendManager({ tierOrder: [2], tier2PublicRpc: { endpoints: urls, timeoutMs: 15_000, crossCheck: false }, jitter: { enabled: false } });
  managers.push(m);
  await m.start();
  return m;
}

const HASH = `0x${'ab'.repeat(32)}`;
const broadcast = (m: RpcBackendManager) =>
  m.dispatch(JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'eth_sendRawTransaction', params: ['0x02f8'] })).then((r) => ({ status: r.status, body: JSON.parse(r.body) }));

describe('the gateway asks the next provider when one refuses for capacity', () => {
  it('a rate-limited broadcast (HTTP 200, -32005) goes to the next provider', async () => {
    const limited = await node(() => ({ status: 200, body: (id) => JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32005, message: 'rate limit exceeded' } }) }));
    const fine = await node(() => ({ status: 200, body: (id) => JSON.stringify({ jsonrpc: '2.0', id, result: HASH }) }));
    const r = await broadcast(await manager(limited.url, fine.url));
    expect(r.status).toBe(200);
    expect(r.body.result).toBe(HASH);
    expect(fine.calls).toContain('eth_sendRawTransaction');
  });

  it('a real rejection of the transaction is not retried elsewhere', async () => {
    const rejects = await node(() => ({ status: 200, body: (id) => JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: 'nonce too low' } }) }));
    const other = await node(() => ({ status: 200, body: (id) => JSON.stringify({ jsonrpc: '2.0', id, result: HASH }) }));
    const r = await broadcast(await manager(rejects.url, other.url));
    expect(rejects.calls).toContain('eth_sendRawTransaction');
    expect(r.body.error.message).toBe('nonce too low');
    expect(other.calls).not.toContain('eth_sendRawTransaction');
  });

  it('when every provider refuses, the caller gets the provider error, not a generic 503', async () => {
    const plan = (id: unknown) => JSON.stringify({ jsonrpc: '2.0', id, error: { code: 35, message: 'chain is not available on free plan, please upgrade to paid plan' } });
    const a = await node(() => ({ status: 400, body: plan }));
    const b = await node(() => ({ status: 400, body: plan }));
    const r = await broadcast(await manager(a.url, b.url));
    expect(r.status).toBe(400);
    expect(r.body.error.message).toMatch(/free plan/);
  });
});
