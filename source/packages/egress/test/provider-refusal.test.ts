import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildAllowedHosts,
  CentralEgress,
  DEFAULT_ROLE_SPLIT,
  providerRefused,
  RpcBackendConfigSchema,
  RpcBackendManager,
} from '../src/index.ts';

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
    ['HTTP 402, batch on a keyless plan (tatum)', 402, rpcError(-16402, 'Batch calls are available for paid plans only.')],
    ['HTTP 200, bare string error and no id (zan, 2026-11-28)', 200, JSON.stringify({ timestamp: '2026-11-27T20:39:51Z', status: 200, error: 'cu limit exceeded; Request too fast per second. Please visit https://zan.top/ and register to unlock more.', path: '/eth-sepolia' })],
    ['HTTP 401, unauthorized plain text', 401, 'Unauthorized'],
    ['HTTP 402, payment required', 402, 'Payment Required'],
    ['HTTP 403, Cloudflare HTML challenge', 403, '<html><title>Attention Required! | Cloudflare</title></html>'],
    ['HTTP 403, empty body', 403, ''],
    ['HTTP 200, unregistered account (zan.top)', 200, JSON.stringify({ status: 200, error: 'Method "eth_sendRawTransaction" is not available for unregistered accounts.' })],
  ])('%s: ask another provider', (_name, status, body) => {
    expect(providerRefused(status, body)).toBe(true);
  });

  it('does not treat EVM reverts mentioning "blocked" as provider refusal', () => {
    expect(providerRefused(400, rpcError(3, 'execution reverted: Transfer blocked by policy'))).toBe(false);
    expect(providerRefused(200, rpcError(-32000, 'execution reverted: Transfer blocked'))).toBe(false);
  });

  it.each([
    ['a normal answer', 200, JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x1' })],
    ['nonce too low', 200, rpcError(-32000, 'nonce too low')],
    ['a revert', 200, rpcError(3, 'execution reverted: ERC20: transfer amount exceeds balance')],
    ['insufficient funds', 200, rpcError(-32000, 'insufficient funds for gas * price + value')],
    ['a bad parameter, HTTP 400', 400, rpcError(-32602, 'invalid argument 0: hex string has odd length')],
    ['over the block gas limit', 200, rpcError(-32000, 'exceeds block gas limit')],
    ['"cu limit" inside a word', 200, rpcError(-32000, 'ecu limit')],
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

describe('5-provider cyclic 2-active broadcast/receipt pool with cross-check', () => {
  const RECEIPT = {
    transactionHash: HASH,
    status: '0x1',
    to: `0x${'22'.repeat(20)}`,
    logs: [],
    blockHash: `0x${'11'.repeat(32)}`,
    blockNumber: '0x64',
  };

  async function roleManager(
    broadcastUrls: string[],
    readUrls: string[],
    verifyUrls: string[]
  ): Promise<RpcBackendManager> {
    const allReal = [...new Set([...readUrls, ...verifyUrls, ...broadcastUrls])];
    const toVirtual = new Map<string, string>();
    const toReal = new Map<string, string>();
    allReal.forEach((real, i) => {
      const virt = `https://rpc-${i + 1}.example`;
      toVirtual.set(real, virt);
      toReal.set(virt, real);
    });
    const mapUrls = (xs: string[]) => xs.map((u) => toVirtual.get(u)!);

    const m = new RpcBackendManager({
      tierOrder: [2],
      tier2PublicRpc: {
        endpoints: mapUrls(allReal),
        timeoutMs: 15_000,
        crossCheck: true,
      },
      roleSplit: {
        read: mapUrls(readUrls),
        verify: mapUrls(verifyUrls),
        broadcast: mapUrls(broadcastUrls),
      },
      jitter: { enabled: false },
      decoy: { enabled: false },
    });
    const origDispatch = (m as any).centralEgress.dispatch.bind((m as any).centralEgress);
    (m as any).centralEgress.dispatch = (url: string, opts: unknown) => origDispatch(toReal.get(url) ?? url, opts);
    (m as any)._toVirtual = (u: string) => toVirtual.get(u) ?? u;
    managers.push(m);
    await m.start();
    return m;
  }

  const getReceipt = (m: RpcBackendManager) =>
    m
      .dispatch(JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'eth_getTransactionReceipt', params: [HASH] }))
      .then((r) => ({ status: r.status, body: JSON.parse(r.body) }));

  it('DEFAULT_ROLE_SPLIT.broadcast includes all 5 providers, 1rpc last, and all hosts are allowlisted', () => {
    expect(DEFAULT_ROLE_SPLIT.broadcast).toEqual([
      'https://ethereum-sepolia.gateway.tatum.io',
      'https://ethereum-sepolia-public.nodies.app',
      'https://api.zan.top/eth-sepolia',
      'https://0xrpc.io/sep',
      'https://1rpc.io/sepolia',
    ]);
    const allowed = buildAllowedHosts(RpcBackendConfigSchema.parse({ roleSplit: DEFAULT_ROLE_SPLIT }));
    expect(allowed).toEqual(
      expect.arrayContaining([
        'ethereum-sepolia.gateway.tatum.io',
        '1rpc.io',
        'ethereum-sepolia-public.nodies.app',
        '0xrpc.io',
        'api.zan.top',
      ])
    );
  });

  it('uses only the 2 active providers for receipts, succeeds when they agree, and fails closed if they disagree', async () => {
    const receiptAnswer = (r: unknown) => ({ status: 200, body: (id: unknown) => JSON.stringify({ jsonrpc: '2.0', id, result: r }) });
    const read = await node(() => receiptAnswer(RECEIPT));
    const verify = await node(() => receiptAnswer(RECEIPT));
    const p1 = await node(() => receiptAnswer(RECEIPT));
    const p2 = await node(() => receiptAnswer(RECEIPT));
    const p3 = await node(() => receiptAnswer(RECEIPT));
    const p4 = await node(() => receiptAnswer(RECEIPT));
    const p5 = await node(() => receiptAnswer(RECEIPT));

    const m = await roleManager([p1.url, p2.url, p3.url, p4.url, p5.url], [read.url], [verify.url]);
    const res = await getReceipt(m);

    expect(res.status).toBe(200);
    expect(res.body.result.status).toBe('0x1');
    expect(p1.calls).toContain('eth_getTransactionReceipt');
    expect(p2.calls).toContain('eth_getTransactionReceipt');
    expect(p3.calls).not.toContain('eth_getTransactionReceipt');
    expect(p4.calls).not.toContain('eth_getTransactionReceipt');
    expect(p5.calls).not.toContain('eth_getTransactionReceipt');

    const bad = await node(() => receiptAnswer({ ...RECEIPT, status: '0x0' }));
    const mDisagree = await roleManager([p1.url, bad.url, p3.url, p4.url, p5.url], [read.url], [verify.url]);
    const resBad = await getReceipt(mDisagree);
    expect(resBad.status).toBe(503);
    expect(resBad.body.error.message).toMatch(/disagree/);
  });

  it('replaces a rate-limited witness (1rpc) in-flight without failing and keeps only the new pair active', async () => {
    const okReceipt = () => ({ status: 200, body: (id: unknown) => JSON.stringify({ jsonrpc: '2.0', id, result: RECEIPT }) });
    const usageLimited = () => ({
      status: 200,
      body: (id: unknown) =>
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          error: {
            code: -32001,
            message: "You've reached the usage limit for your current plan. upgrade here: https://www.1rpc.io/#pricing",
          },
        }),
    });

    const read = await node(okReceipt);
    const verify = await node(okReceipt);
    const p1 = await node(okReceipt);
    const p2 = await node(usageLimited);
    const p3 = await node(okReceipt);
    const p4 = await node(okReceipt);
    const p5 = await node(okReceipt);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const m = await roleManager([p1.url, p2.url, p3.url, p4.url, p5.url], [read.url], [verify.url]);

      const first = await getReceipt(m);
      expect(first.status).toBe(200);
      expect(first.body.result.status).toBe('0x1');
      expect(p1.calls).toContain('eth_getTransactionReceipt');
      expect(p2.calls).toContain('eth_getTransactionReceipt');
      expect(p3.calls).toContain('eth_getTransactionReceipt');
      expect(p4.calls).not.toContain('eth_getTransactionReceipt');
      expect(p5.calls).not.toContain('eth_getTransactionReceipt');

      // Subsequent receipt poll uses only [p1, p3]; rate-limited p2 rests
      p1.calls.length = 0;
      p2.calls.length = 0;
      p3.calls.length = 0;
      const second = await getReceipt(m);
      expect(second.status).toBe(200);
      expect(p1.calls).toContain('eth_getTransactionReceipt');
      expect(p3.calls).toContain('eth_getTransactionReceipt');
      expect(p2.calls).not.toContain('eth_getTransactionReceipt');

      // Rotation logs never leak raw URLs
      const rotationWarnings = warnSpy.mock.calls.map((c) => String(c[0])).filter((s) => s.includes('[RoleSplit] Rotated'));
      expect(rotationWarnings.length).toBeGreaterThanOrEqual(1);
      for (const w of rotationWarnings) {
        expect(w).not.toContain('https://www.1rpc.io');
        expect(w).not.toContain(p2.url);
      }
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('cycles through all 5 providers two at a time as active providers hit limits', async () => {
    const okReceipt = () => ({ status: 200, body: (id: unknown) => JSON.stringify({ jsonrpc: '2.0', id, result: RECEIPT }) });
    const rateLimited = () => ({
      status: 429,
      body: (id: unknown) => JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32005, message: 'rate limit exceeded' } }),
    });

    const modes = ['ok', 'ok', 'ok', 'ok', 'ok'] as Array<'ok' | 'limit'>;
    const makePoolNode = (idx: number) =>
      node(() => (modes[idx] === 'limit' ? rateLimited() : okReceipt()));

    const read = await node(okReceipt);
    const verify = await node(okReceipt);
    const nodes = await Promise.all([0, 1, 2, 3, 4].map(makePoolNode));

    const m = await roleManager(nodes.map((n) => n.url), [read.url], [verify.url]);

    // Step 1: [0, 1] active; 1 hits limit -> [0, 2]
    modes[1] = 'limit';
    expect((await getReceipt(m)).status).toBe(200);
    const v = (m as any)._toVirtual as (u: string) => string;
    expect((m as any).roleSplitManager.getActivePair('broadcast')).toEqual([v(nodes[0]!.url), v(nodes[2]!.url)]);

    // Step 2: 0 hits limit -> [2, 3]
    modes[0] = 'limit';
    expect((await getReceipt(m)).status).toBe(200);
    expect((m as any).roleSplitManager.getActivePair('broadcast')).toEqual([v(nodes[2]!.url), v(nodes[3]!.url)]);

    // Step 3: 2 hits limit -> [3, 4]
    modes[2] = 'limit';
    expect((await getReceipt(m)).status).toBe(200);
    expect((m as any).roleSplitManager.getActivePair('broadcast')).toEqual([v(nodes[3]!.url), v(nodes[4]!.url)]);

    // Step 4: 1 recovers, 3 hits limit -> [4, 1] (cycles back to longest-rested)
    modes[1] = 'ok';
    modes[3] = 'limit';
    expect((await getReceipt(m)).status).toBe(200);
    expect((m as any).roleSplitManager.getActivePair('broadcast')).toEqual([v(nodes[4]!.url), v(nodes[1]!.url)]);
  });
});

describe('Tor HTML/WAF block handling and read pool redundancy', () => {
  it('providerRefused treats non-JSON HTML blocks (403 Forbidden, 200 challenge) as refusals', () => {
    expect(providerRefused(403, '\n<html><head><title>403 Forbidden</title></head></html>')).toBe(true);
    expect(providerRefused(200, ' <html><head><title>Just a moment...</title></head></html>')).toBe(true);
  });

  it('DEFAULT_ROLE_SPLIT.read includes 4 distinct keyless endpoints (including blockreq and blockvectra)', () => {
    expect(DEFAULT_ROLE_SPLIT.read).toEqual([
      'https://ethereum-sepolia-rpc.publicnode.com',
      'https://gateway.tenderly.co/public/sepolia',
      'https://ethereum-sepolia-rpc.blockreq.com/v1/rpc/public',
      'https://api.blockvectra.com/v1/eth_sepolia/public',
    ]);
  });

  it('fails over when primary returns 403 HTML on eth_feeHistory and never forwards raw HTML on total refusal', async () => {
    const html403 = () => ({
      status: 403,
      body: () => '\n<html><head><title>403 Forbidden</title></head><body>Forbidden</body></html>',
    });
    const okFee = () => ({
      status: 200,
      body: (id: unknown) => JSON.stringify({ jsonrpc: '2.0', id, result: { baseFeePerGas: ['0x1'] } }),
    });

    const htmlPrimary = await node(html403);
    const healthyBackup = await node(okFee);
    const m = await manager(htmlPrimary.url, healthyBackup.url);

    const res = await m
      .dispatch(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_feeHistory', params: [1, 'latest', []] }))
      .then((r) => ({ status: r.status, body: JSON.parse(r.body) }));
    expect(res.status).toBe(200);
    expect(res.body.result).toEqual({ baseFeePerGas: ['0x1'] });

    const htmlA = await node(html403);
    const htmlB = await node(html403);
    const mAllHtml = await manager(htmlA.url, htmlB.url);
    const allRefused = await mAllHtml
      .dispatch(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'eth_feeHistory', params: [1, 'latest', []] }))
      .then((r) => ({ status: r.status, body: JSON.parse(r.body) }));
    expect(allRefused.status).toBe(503);
    expect(allRefused.body.error.message).toBe('cannot verify chain state right now');
  });

  it('CentralEgress.rotateRoleCircuit rotates only the affected role SOCKS5 credentials', () => {
    const egress = new CentralEgress({ allowedHosts: [] });
    egress.setCircuitIsolation({ username: 'acl-test', password: 'pw' });
    const read0 = egress.credentialsFor('read')?.username;
    const bcast0 = egress.credentialsFor('broadcast')?.username;
    egress.rotateRoleCircuit('read');
    const read1 = egress.credentialsFor('read')?.username;
    const bcast1 = egress.credentialsFor('broadcast')?.username;
    expect(read1).not.toBe(read0);
    expect(bcast1).toBe(bcast0);
  });
});
