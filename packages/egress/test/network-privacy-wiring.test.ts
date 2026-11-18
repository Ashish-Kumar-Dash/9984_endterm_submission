import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { Clock } from '../../../experiments/linkability/clock.ts';
import {
  ANVIL_CHAIN_ID,
  CentralEgress,
  EgressDeniedError,
  RoleSplitManager,
  RpcBackendManager,
  SEPOLIA_CHAIN_ID,
  roleSplitFromEnv,
  type EgressRecord,
} from '../src/index.ts';

class FakeClock implements Clock {
  nowMs = 1_000_000;
  readonly sleeps: number[] = [];
  now(): number {
    return this.nowMs;
  }
  async sleep(ms: number): Promise<void> {
    this.sleeps.push(ms);
    this.nowMs += ms;
  }
}

async function getClosedPort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const s = createNetServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

async function startMockRpc(chainIdHex: string): Promise<{
  server: HttpServer;
  url: string;
  methods: string[];
}> {
  const methods: string[] = [];
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c as Buffer));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      methods.push(body.method);
      res.writeHead(200, { 'content-type': 'application/json' });
      if (body.method === 'eth_chainId') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: chainIdHex }));
        return;
      }
      if (body.method === 'eth_blockNumber') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: '0x10' }));
        return;
      }
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: '0x1' }));
    });
  });
  const port = await new Promise<number>((resolvePort, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolvePort((server.address() as AddressInfo).port));
  });
  return { server, url: `http://127.0.0.1:${port}`, methods };
}

function closeHttp(s: HttpServer): Promise<void> {
  return new Promise((r) => {
    s.closeAllConnections?.();
    s.close(() => r());
  });
}

describe('Phase 3: Network-Privacy Module Wiring', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!().catch(() => {});
    }
  });

  it('3a: CentralEgress denies hosts outside configured tier allowlist and records an egress event', async () => {
    const egressRecords: EgressRecord[] = [];
    const rpc = await startMockRpc('0xaa36a7');
    cleanups.push(() => closeHttp(rpc.server));

    const manager = new RpcBackendManager(
      {
        tierOrder: [2],
        tier2PublicRpc: { endpoints: [rpc.url], timeoutMs: 1000 },
      },
      { onEgressRecord: (r) => egressRecords.push(r) }
    );
    await manager.start();
    cleanups.push(() => manager.stop());

    // Direct call to an unlisted external host via manager's CentralEgress fails closed and records egress
    await expect(
      manager.getCentralEgress().dispatch('https://unlisted-tracker.example.com/rpc', {
        method: 'POST',
        body: '{}',
      })
    ).rejects.toThrow(EgressDeniedError);

    expect(egressRecords.some((r) => r.purpose === 'EGRESS_DENIED' && r.dest.includes('unl***'))).toBe(true);

    // Loopback (127.0.0.1) is exempt in CentralEgress even if allowedHosts is empty
    const localOnly = new CentralEgress({ allowedHosts: [], onEgressRecord: () => {} });
    const res = await localOnly.dispatch(rpc.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
    });
    expect(res.status).toBe(200);
  });

  it('3b: Tor strict fail-closed rejects when SOCKS5 proxy is unreachable and sends nothing directly', async () => {
    const rpc = await startMockRpc('0xaa36a7');
    cleanups.push(() => closeHttp(rpc.server));
    const closedPort = await getClosedPort();

    const manager = new RpcBackendManager({
      tierOrder: [2],
      tier2PublicRpc: { endpoints: [rpc.url], timeoutMs: 1000 },
      tor: { enabled: false, strictFailClosed: true },
    });
    await manager.start();
    cleanups.push(() => manager.stop());
    rpc.methods.length = 0;

    // Enable Tor pointing at an unreachable SOCKS5 port
    manager.updatePrivacyTransport({
      torEnabled: true,
      torProxyUrl: `socks5h://127.0.0.1:${closedPort}`,
      jitterEnabled: false,
    });
    expect(await manager.probeTorStatus()).toBe('unreachable');

    // Note: localhost/127.0.0.1 is loopback, so test non-loopback host via CentralEgress directly
    // to verify SOCKS5 is dialed and direct fallback is strictly blocked
    await expect(
      manager.getCentralEgress().dispatch('https://ethereum-sepolia-rpc.publicnode.com', {
        method: 'POST',
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
        timeoutMs: 1000,
      })
    ).rejects.toThrow(/FAIL-CLOSED/);
    expect(rpc.methods).toHaveLength(0);
  });

  it('3c: Jitter uses fake clock on non-local tiers when enabled/Tor, and never delays local tier', async () => {
    const publicRpc = await startMockRpc('0xaa36a7');
    cleanups.push(() => closeHttp(publicRpc.server));
    const anvilRpc = await startMockRpc('0x7a69');
    cleanups.push(() => closeHttp(anvilRpc.server));

    // 1. Non-local Tier 2 with jitter OFF -> 0 sleeps
    const clockOff = new FakeClock();
    const mgrOff = new RpcBackendManager(
      { tierOrder: [2], tier2PublicRpc: { endpoints: [publicRpc.url], timeoutMs: 1000 }, jitter: { enabled: false } },
      { clock: clockOff }
    );
    await mgrOff.start();
    await mgrOff.dispatch(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }));
    expect(clockOff.sleeps).toHaveLength(0);
    await mgrOff.stop();

    // 2. Non-local Tier 2 with jitter ON -> bounded pre-read [20, 150] and pre-broadcast [100, 600]
    const clockOn = new FakeClock();
    const mgrOn = new RpcBackendManager(
      { tierOrder: [2], tier2PublicRpc: { endpoints: [publicRpc.url], timeoutMs: 1000 }, jitter: { enabled: true } },
      { clock: clockOn }
    );
    await mgrOn.start();
    await mgrOn.dispatch(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }));
    expect(clockOn.sleeps).toHaveLength(1);
    expect(clockOn.sleeps[0]).toBeGreaterThanOrEqual(20);
    expect(clockOn.sleeps[0]).toBeLessThanOrEqual(150);

    await mgrOn.dispatch(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'eth_sendRawTransaction', params: ['0x01'] }));
    expect(clockOn.sleeps).toHaveLength(2);
    expect(clockOn.sleeps[1]).toBeGreaterThanOrEqual(100);
    expect(clockOn.sleeps[1]).toBeLessThanOrEqual(600);
    await mgrOn.stop();

    // 3. Local Tier 3 (Anvil) even with jitter enabled -> NEVER delays
    const clockLocal = new FakeClock();
    const anvilPort = Number(new URL(anvilRpc.url).port);
    const mgrLocal = new RpcBackendManager(
      {
        tierOrder: [3],
        tier3LocalAnvil: { internalPort: anvilPort, chainId: ANVIL_CHAIN_ID },
        jitter: { enabled: true },
      },
      { clock: clockLocal }
    );
    await mgrLocal.start();
    await mgrLocal.dispatch(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }));
    expect(clockLocal.sleeps).toHaveLength(0);
    await mgrLocal.stop();
  });

  it('3d: RoleSplit refuses overlapping hostnames and single-host configs, and routes methods when distinct hosts are set', () => {
    // Unconfigured env returns null (unchanged behavior)
    expect(roleSplitFromEnv({})).toBeNull();

    // Overlapping hostname across roles is refused
    expect(() =>
      roleSplitFromEnv({
        ROLE_SPLIT_READ_RPCS: 'https://shared.rpc.example/v1',
        ROLE_SPLIT_VERIFY_RPCS: 'https://verify.rpc.example/v1',
        ROLE_SPLIT_BROADCAST_RPCS: 'https://shared.rpc.example/v1',
      })
    ).toThrow(/appears in multiple roles/);

    // Constructor refuses overlapping hosts inside RpcBackendManager too
    expect(
      () =>
        new RpcBackendManager({
          tierOrder: [2],
          roleSplit: {
            read: ['https://same.example'],
            verify: ['https://same.example'],
            broadcast: ['https://other.example'],
          },
        })
    ).toThrow(/appears in multiple roles/);

    // Distinct hostnames validate cleanly
    const cfg = roleSplitFromEnv({
      ROLE_SPLIT_READ_RPCS: 'https://read.example',
      ROLE_SPLIT_VERIFY_RPCS: 'https://verify.example',
      ROLE_SPLIT_BROADCAST_RPCS: 'https://broadcast.example',
    });
    expect(cfg).not.toBeNull();
    const rsm = new RoleSplitManager(cfg!);
    expect(rsm.routeMethod('eth_blockNumber')).toBe('read');
    expect(rsm.routeMethod('eth_estimateGas')).toBe('verify');
    expect(rsm.routeMethod('eth_sendRawTransaction')).toBe('broadcast');
  });
});
