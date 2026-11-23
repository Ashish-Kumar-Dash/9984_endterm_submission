import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { RpcBackendConfigSchema, RpcBackendManager, DEFAULT_ROLE_SPLIT, buildAllowedHosts, withOwnNode, upstreamIsUsersOwn } from '../src/index.ts';

const ALICE = '0x00000000000000000000000000000000000a11ce';

interface FakeNode { url: string; server: Server; calls: string[] }

/** A fake Sepolia node. `syncing` makes eth_syncing report progress; `chainId` defaults to Sepolia. */
async function node(opts: { chainId?: string; syncing?: boolean; balance?: string } = {}): Promise<FakeNode> {
  const calls: string[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const one = (r: any) => {
        calls.push(r.method);
        const result =
          r.method === 'eth_chainId' ? (opts.chainId ?? '0xaa36a7')
          : r.method === 'eth_blockNumber' ? '0x100'
          : r.method === 'eth_syncing' ? (opts.syncing ? { currentBlock: '0x10', highestBlock: '0x100' } : false)
          : r.method === 'eth_getBalance' ? (opts.balance ?? '0x10')
          : null;
        return { jsonrpc: '2.0', id: r.id, result };
      };
      const parsed = JSON.parse(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(Array.isArray(parsed) ? parsed.map(one) : one(parsed)));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  servers.push(server);
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server, calls };
}

const servers: Server[] = [];
const managers: RpcBackendManager[] = [];
afterEach(async () => {
  for (const m of managers.splice(0)) await m.stop();
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
});

function manager(own: FakeNode, publicPool: FakeNode[], extra: Record<string, unknown> = {}) {
  const m = new RpcBackendManager({
    tierOrder: [1, 2],
    tier2PublicRpc: { endpoints: publicPool.map((n) => n.url), timeoutMs: 1000 },
    roleSplit: { read: [publicPool[0]!.url], verify: [publicPool[1]!.url], broadcast: [publicPool[1]!.url] },
    jitter: { enabled: false },
    decoy: { enabled: false },
    ownNode: { url: own.url },
    ...extra,
  });
  managers.push(m);
  return m;
}

const ask = async (m: RpcBackendManager, method: string, params: unknown[]) => {
  const res = await m.dispatch(JSON.stringify({ jsonrpc: '2.0', id: 7, method, params }));
  return { status: res.status, body: JSON.parse(res.body) };
};

describe('own node (SEPOLIA_RPC_URL): the one upstream, no public provider', () => {
  it('serves every read from the user node, labelled USER_NODE, and never asks the public pool', async () => {
    const own = await node({ balance: '0x2a' });
    const pubA = await node();
    const pubB = await node();
    const m = manager(own, [pubA, pubB]);
    await m.start();

    const st = m.getStatus();
    expect(st).toMatchObject({ tier: 2, mode: 'USER_NODE', trust: 'USER_NODE', healthy: true, roleSplitActive: false });
    // A state read and a receipt are cross-checked on the public pool; here there is no second provider to ask.
    expect((await ask(m, 'eth_getBalance', [ALICE, 'latest'])).body.result).toBe('0x2a');
    await ask(m, 'eth_getTransactionReceipt', [`0x${'ab'.repeat(32)}`]);
    expect(own.calls).toEqual(expect.arrayContaining(['eth_chainId', 'eth_syncing', 'eth_getBalance', 'eth_getTransactionReceipt']));
    expect(pubA.calls).toEqual([]);
    expect(pubB.calls).toEqual([]);
  });

  it('replaces the Helios, Tier 2 and role-split lists, and CentralEgress may reach only that host', () => {
    const cfg = withOwnNode(RpcBackendConfigSchema.parse({ roleSplit: DEFAULT_ROLE_SPLIT, ownNode: { url: 'https://my-node.example:8545/' } }));
    expect(cfg.tierOrder).toEqual([2]);
    expect(cfg.roleSplit).toBeUndefined();
    expect(cfg.tier2PublicRpc).toMatchObject({ endpoints: ['https://my-node.example:8545/'], crossCheck: false });
    expect(cfg.tier1Helios.executionRpcUrls).toEqual(['https://my-node.example:8545/']);
    expect(buildAllowedHosts(cfg)).toEqual(['my-node.example']);
    // Without it, the public providers are allowed as before.
    expect(buildAllowedHosts(RpcBackendConfigSchema.parse({}))).toContain('ethereum-sepolia-rpc.publicnode.com');
  });

  it('a node that is still syncing fails closed: no tier, and the public pool is not used in its place', async () => {
    const own = await node({ syncing: true });
    const pubA = await node();
    const pubB = await node();
    const m = manager(own, [pubA, pubB]);
    await m.start();
    expect(m.getStatus()).toMatchObject({ tier: null, mode: 'NONE', healthy: false });
    expect(m.getStatus().lastSwitchReason).toMatch(/Your node .* failed its health check/);
    expect(pubA.calls).toEqual([]);
    expect(pubB.calls).toEqual([]);
  });

  it('a node on another chain fails closed the same way', async () => {
    const own = await node({ chainId: '0x1' });
    const pub = await node();
    const m = manager(own, [pub, await node()]);
    await m.start();
    expect(m.getStatus().tier).toBeNull();
    expect(pub.calls).toEqual([]);
  });

  it('strict Helios and an own node cannot both be asked for', () => {
    expect(() => new RpcBackendManager({ strictHelios: true, ownNode: { url: 'http://127.0.0.1:8547' } })).toThrow(/Strict Helios/);
  });

  it('without an own node nothing changes: two public providers are cross-checked', async () => {
    const a = await node();
    const b = await node();
    const m = new RpcBackendManager({ tierOrder: [2], tier2PublicRpc: { endpoints: [a.url, b.url], timeoutMs: 1000 }, jitter: { enabled: false }, decoy: { enabled: false } });
    managers.push(m);
    await m.start();
    expect(m.getStatus()).toMatchObject({ mode: 'PUBLIC_RPC', trust: 'CROSS_CHECKED' });
  });

  // Decoys hide the real account from a third-party provider; the user's own node is not one (F-01, PR #165).
  it('sends no decoy reads to the own node and fetches no blocks from it for the decoy pool', async () => {
    const own = await node({ balance: '0x2a' });
    const pubA = await node();
    const pubB = await node();
    const m = manager(own, [pubA, pubB], { decoy: { enabled: true, k: 8 } });
    await m.start();
    const res = await ask(m, 'eth_getBalance', [ALICE, 'latest']);
    expect(res.body.result).toBe('0x2a');
    await m.refreshDecoyPool();
    expect(own.calls.filter((c) => c === 'eth_getBalance')).toHaveLength(1);
    expect(own.calls).not.toContain('eth_getBlockByNumber');
  });

  it('public providers are still padded with decoys and still refresh the pool', async () => {
    const a = await node({ balance: '0x10' });
    const b = await node({ balance: '0x10' });
    const m = new RpcBackendManager({ tierOrder: [2], tier2PublicRpc: { endpoints: [a.url, b.url], timeoutMs: 1000 }, jitter: { enabled: false }, decoy: { enabled: true, k: 8 } });
    managers.push(m);
    await m.start();
    await ask(m, 'eth_getBalance', [ALICE, 'latest']);
    const reads = a.calls.filter((c) => c === 'eth_getBalance').length + b.calls.filter((c) => c === 'eth_getBalance').length;
    expect(reads).toBeGreaterThanOrEqual(8);
    expect(a.calls.includes('eth_getBlockByNumber') || b.calls.includes('eth_getBlockByNumber')).toBe(true);
  });
});

describe('pre-sign simulation under AUTO (upstreamIsUsersOwn): only where no third party sees the transaction', () => {
  it('the user node counts as the user\'s own; the public pool, Helios and no upstream do not', async () => {
    const own = await node();
    const pubA = await node();
    const pubB = await node();
    const withOwn = manager(own, [pubA, pubB]);
    await withOwn.start();
    const st = withOwn.getStatus();
    expect(upstreamIsUsersOwn(st.tier, st.trust)).toBe(true);

    const pub = new RpcBackendManager({ tierOrder: [2], tier2PublicRpc: { endpoints: [pubA.url, pubB.url], timeoutMs: 1000 }, jitter: { enabled: false }, decoy: { enabled: false } });
    managers.push(pub);
    await pub.start();
    expect(upstreamIsUsersOwn(pub.getStatus().tier, pub.getStatus().trust)).toBe(false);

    expect(upstreamIsUsersOwn(3, 'LOCAL')).toBe(true);
    expect(upstreamIsUsersOwn(1, 'VERIFIED')).toBe(false);
    expect(upstreamIsUsersOwn(2, 'UNVERIFIED')).toBe(false);
    expect(upstreamIsUsersOwn(null, 'NONE')).toBe(false);
  });

  it('an own node that fails closed is not the user\'s upstream: no tier, nothing simulated', async () => {
    const own = await node({ syncing: true });
    const m = manager(own, [await node(), await node()]);
    await m.start().catch(() => undefined);
    expect(upstreamIsUsersOwn(m.getStatus().tier, m.getStatus().trust)).toBe(false);
  });
});
