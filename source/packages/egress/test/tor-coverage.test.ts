/**
 * What Tor covers in the egress gateway: Helios is never used while Tor is on (it would connect upstream outside the
 * proxy), the Tor status says "connected" only after a request really went through the proxy, and proxied requests
 * carry per-session SOCKS credentials so Tor isolates their circuits.
 */
import { spawn } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer, type AddressInfo, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { CentralEgress, RpcBackendManager, SocksTargetError } from '../src/index.ts';

async function closedPort(): Promise<number> {
  return new Promise((r) => {
    const s = createNetServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => r(port));
    });
  });
}

async function mockRpc(chainIdHex: string) {
  const methods: string[] = [];
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c as Buffer));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      methods.push(body.method);
      const result = body.method === 'eth_chainId' ? chainIdHex : body.method === 'eth_blockNumber' ? '0x10' : '0x1';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
    });
  });
  const port = await new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)));
  return { server, url: `http://127.0.0.1:${port}`, methods };
}

/**
 * A SOCKS5 server that records the auth methods each client offers and the username it sends (RFC 1929), then
 * refuses the CONNECT. `acceptAuth: false` picks NO_AUTH, as a proxy without authentication would.
 */
async function recordingSocks(acceptAuth: boolean) {
  const offered: number[][] = [];
  const usernames: string[] = [];
  let connects = 0;
  const refuse = (sock: Socket) => sock.once('data', () => {
    connects++;
    sock.end(Buffer.from([0x05, 0x01, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
  });
  const server = createNetServer((sock: Socket) => {
    sock.once('data', (hello) => {
      const methods = [...hello.subarray(2, 2 + hello[1]!)];
      offered.push(methods);
      if (acceptAuth && methods.includes(0x02)) {
        sock.write(Buffer.from([0x05, 0x02]));
        sock.once('data', (auth) => {
          usernames.push(auth.subarray(2, 2 + auth[1]!).toString('utf8'));
          sock.write(Buffer.from([0x01, 0x00]));
          refuse(sock);
        });
      } else {
        sock.write(Buffer.from([0x05, 0x00]));
        refuse(sock);
      }
    });
  });
  const port = await new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)));
  return { server, port, offered, usernames, connects: () => connects };
}

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe('Tor coverage in the egress gateway', () => {
  it('never tries Helios while Tor is on, and serves from the next tier instead', async () => {
    const execution = await mockRpc('0xaa36a7');
    const publicNode = await mockRpc('0xaa36a7');
    cleanups.push(() => execution.server.close(), () => publicNode.server.close());
    const m = new RpcBackendManager({
      tierOrder: [1, 2],
      // Any existing file passes the "binary installed" check; Tier 1 must refuse before it is used.
      tier1Helios: { binaryPath: process.execPath, executionRpcUrls: [execution.url] },
      tier2PublicRpc: { endpoints: [publicNode.url], timeoutMs: 1000 },
      tor: { enabled: true, proxyUrl: `socks5h://127.0.0.1:${await closedPort()}`, strictFailClosed: true },
    });
    await m.start();
    cleanups.push(() => m.stop());
    expect(execution.methods).not.toContain('eth_getProof');
    expect(m.getStatus().tier).toBe(2);
  });

  it('when Tor is switched on while Helios serves, stops Helios and serves the next request from the next tier', async () => {
    const helios = await mockRpc('0xaa36a7');
    const publicNode = await mockRpc('0xaa36a7');
    cleanups.push(() => helios.server.close(), () => publicNode.server.close());
    const m = new RpcBackendManager({ tierOrder: [1, 2], tier2PublicRpc: { endpoints: [publicNode.url], timeoutMs: 1000 } });
    // Helios as start() leaves it once healthy: a running process, Tier 1 active, its local RPC as the backend.
    const fakeHelios = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e6)'], { stdio: 'ignore' });
    cleanups.push(() => fakeHelios.kill());
    const internal = m as unknown as { heliosProcess: unknown; activeInternalUrl: string; status: Record<string, unknown> };
    internal.heliosProcess = fakeHelios;
    internal.activeInternalUrl = helios.url;
    internal.status = { ...internal.status, tier: 1, mode: 'HELIOS', trust: 'VERIFIED', healthy: true, chainId: 11155111 };
    const exited = new Promise((r) => fakeHelios.once('exit', r));

    // A local proxy URL that accepts nothing: Tier 2's mock is on loopback, so it is reached without the proxy.
    m.updatePrivacyTransport({ torEnabled: true, torProxyUrl: `socks5h://127.0.0.1:${await closedPort()}`, jitterEnabled: false });
    await exited;
    const res = await m.dispatch(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }));
    expect(res.status).toBe(200);
    expect(m.getStatus().tier).toBe(2);
    expect(helios.methods).toHaveLength(0);
    expect(publicNode.methods).toContain('eth_blockNumber');
  });

  it('does not report Tor as connected after a request that reached a loopback backend directly', async () => {
    const rpc = await mockRpc('0xaa36a7');
    cleanups.push(() => rpc.server.close());
    const m = new RpcBackendManager({ tierOrder: [2], tier2PublicRpc: { endpoints: [rpc.url], timeoutMs: 1000 } });
    await m.start();
    cleanups.push(() => m.stop());
    m.updatePrivacyTransport({ torEnabled: true, torProxyUrl: `socks5h://127.0.0.1:${await closedPort()}`, jitterEnabled: false });
    expect(await m.probeTorStatus()).toBe('unreachable');
    const res = await m.dispatch(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }));
    expect(res.status).toBe(200);
    expect(m.getStatus().torStatus).toBe('unreachable');
  });

  it('sends per-session SOCKS credentials: the same within a session, new after newCircuitSession', async () => {
    const socks = await recordingSocks(true);
    cleanups.push(() => socks.server.close());
    const m = new RpcBackendManager({
      tierOrder: [2],
      tier2PublicRpc: { endpoints: ['https://rpc-a.example.test'], timeoutMs: 1000 },
      tor: { enabled: true, proxyUrl: `socks5h://127.0.0.1:${socks.port}`, strictFailClosed: true },
    });
    const egress = m.getCentralEgress();
    const send = () => egress.dispatch('https://rpc-a.example.test/', { method: 'POST', body: '{}', timeoutMs: 1000 }).catch(() => null);
    await send();
    await send();
    m.newCircuitSession();
    await send();
    expect(socks.offered.every((methods) => methods.includes(0x02))).toBe(true);
    expect(socks.usernames).toHaveLength(3);
    expect(socks.usernames[0]).toBe(socks.usernames[1]);
    expect(socks.usernames[2]).not.toBe(socks.usernames[0]);
  });

  it('gives each role its own SOCKS credentials (own Tor circuits), all of them new after newCircuitSession', async () => {
    const socks = await recordingSocks(true);
    cleanups.push(() => socks.server.close());
    const m = new RpcBackendManager({
      tierOrder: [2],
      tier2PublicRpc: { endpoints: ['https://rpc-a.example.test'], timeoutMs: 1000 },
      tor: { enabled: true, proxyUrl: `socks5h://127.0.0.1:${socks.port}`, strictFailClosed: true },
    });
    const egress = m.getCentralEgress();
    const send = (role?: 'read' | 'verify' | 'broadcast') =>
      egress.dispatch('https://rpc-a.example.test/', { method: 'POST', body: '{}', timeoutMs: 1000, ...(role ? { role } : {}) }).catch(() => null);
    for (const role of ['read', 'verify', 'broadcast', 'read', undefined] as const) await send(role);
    m.newCircuitSession();
    await send('read');
    await send('broadcast');

    const [read, verify, broadcast, readAgain, noRole, readNext, broadcastNext] = socks.usernames;
    expect(socks.usernames).toHaveLength(7);
    // A read provider and a broadcast provider never share a circuit, so they never see the same exit for the account.
    expect(new Set([read, verify, broadcast, noRole]).size).toBe(4);
    expect(readAgain).toBe(read);
    // A new session changes every role's circuit, and the roles stay apart in it.
    expect(readNext).not.toBe(read);
    expect(broadcastNext).not.toBe(broadcast);
    expect(readNext).not.toBe(broadcastNext);
  });

  it('rotateRoleCircuit refreshes only the specified role circuit', async () => {
    const socks = await recordingSocks(true);
    cleanups.push(() => socks.server.close());
    const m = new RpcBackendManager({
      tierOrder: [2],
      tier2PublicRpc: { endpoints: ['https://rpc-a.example.test'], timeoutMs: 1000 },
      tor: { enabled: true, proxyUrl: `socks5h://127.0.0.1:${socks.port}`, strictFailClosed: true },
    });
    const egress = m.getCentralEgress();
    const send = (role: 'read' | 'broadcast') =>
      egress.dispatch('https://rpc-a.example.test/', { method: 'POST', body: '{}', timeoutMs: 1000, role }).catch(() => null);
    await send('read');
    await send('broadcast');
    egress.rotateRoleCircuit('broadcast');
    await send('read');
    await send('broadcast');

    const [read1, broadcast1, read2, broadcast2] = socks.usernames;
    expect(socks.usernames).toHaveLength(4);
    expect(read2).toBe(read1);
    expect(broadcast2).not.toBe(broadcast1);
    expect(broadcast2).not.toBe(read2);
  });

  it('fails over across all 5 broadcast endpoints, witnesses beyond 3, and rotates circuits under Tor', async () => {
    const READ = ['https://read-1.example', 'https://read-2.example'];
    const VERIFY = 'https://verify-1.example';
    const BROADCAST = [
      'https://b-1.example',
      'https://b-2.example',
      'https://b-3.example',
      'https://b-4.example',
      'https://b-5.example',
    ];
    const m = new RpcBackendManager({
      tierOrder: [2],
      tier2PublicRpc: { endpoints: [...READ, VERIFY, ...BROADCAST], timeoutMs: 1000, crossCheck: true },
      roleSplit: { read: READ, verify: [VERIFY], broadcast: BROADCAST },
      tor: { enabled: true, proxyUrl: 'socks5h://127.0.0.1:9050', strictFailClosed: true },
      jitter: { enabled: false },
      decoy: { enabled: false },
    });
    const egress = m.getCentralEgress() as unknown as {
      dispatch: (url: string, o: { body?: string; role?: string }) => Promise<{ status: number; body: string; headers: Record<string, string> }>;
      rotateRoleCircuit: (role: string) => void;
    };
    const origRotate = egress.rotateRoleCircuit.bind(egress);
    const rotatedRoles: string[] = [];
    egress.rotateRoleCircuit = (role: string) => {
      rotatedRoles.push(role);
      origRotate(role);
    };

    const broadcastAttempts: string[] = [];
    const receiptAttempts: string[] = [];
    let sendWinner = '';
    const failingWitnesses = new Set<string>();
    egress.dispatch = async (url: string, o: { body?: string; role?: string }) => {
      const req = JSON.parse(o.body ?? '{}');
      const host = new URL(url).host;
      if (req.method === 'eth_chainId') return { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: req.id, result: '0xaa36a7' }), headers: {} };
      if (req.method === 'eth_blockNumber') return { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: req.id, result: '0x64' }), headers: {} };
      if (req.method === 'eth_sendRawTransaction') {
        broadcastAttempts.push(host);
        if (broadcastAttempts.length === 1) return { status: 403, body: '<title>Attention Required! | Cloudflare</title>', headers: {} };
        if (broadcastAttempts.length === 2) return { status: 429, body: 'Too Many Requests', headers: {} };
        if (broadcastAttempts.length === 3) {
          return {
            status: 200,
            body: JSON.stringify({ status: 200, error: 'Method "eth_sendRawTransaction" is not available for unregistered accounts.' }),
            headers: {},
          };
        }
        if (broadcastAttempts.length === 4) return { status: 401, body: 'Unauthorized', headers: {} };
        sendWinner = host;
        return { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: req.id, result: '0xdeadbeef' }), headers: {} };
      }
      if (req.method === 'eth_getTransactionReceipt') {
        receiptAttempts.push(host);
        if (host === sendWinner) {
          return { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { status: '0x1', blockNumber: '0x64' } }), headers: {} };
        }
        // First 3 distinct witnesses refuse so witness #4 (5th broadcast endpoint overall) must be tried.
        if (failingWitnesses.has(host) || failingWitnesses.size < 3) {
          failingWitnesses.add(host);
          return { status: 403, body: 'Forbidden', headers: {} };
        }
        return { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { status: '0x1', blockNumber: '0x64' } }), headers: {} };
      }
      return { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: req.id, result: '0x1' }), headers: {} };
    };

    await m.start();
    cleanups.push(() => m.stop());

    const txRes = await m.dispatch(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_sendRawTransaction', params: ['0x02f8'] }));
    expect(txRes.status).toBe(200);
    expect(JSON.parse(txRes.body).result).toBe('0xdeadbeef');
    expect(broadcastAttempts).toHaveLength(5);
    expect(new Set(broadcastAttempts).size).toBe(5);
    expect(rotatedRoles.filter((r) => r === 'broadcast').length).toBeGreaterThanOrEqual(4);

    const receiptRes = await m.dispatch(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'eth_getTransactionReceipt', params: ['0xdeadbeef'] }));
    expect(receiptRes.status).toBe(200);
    expect(JSON.parse(receiptRes.body).result).toEqual({ status: '0x1', blockNumber: '0x64' });
    expect(receiptAttempts).toHaveLength(5);
    expect(new Set(receiptAttempts).size).toBe(5);
  });

  it('the gateway sends every request with the role it serves: primary, cross-check witness and broadcast', async () => {
    const READ = ['https://read-1.example', 'https://read-2.example'];
    const VERIFY = 'https://verify-1.example';
    const BROADCAST = 'https://broadcast-1.example';
    const m = new RpcBackendManager({
      tierOrder: [2],
      tier2PublicRpc: { endpoints: [...READ, VERIFY, BROADCAST], timeoutMs: 1000, crossCheck: true },
      roleSplit: { read: READ, verify: [VERIFY], broadcast: [BROADCAST] },
      jitter: { enabled: false },
      decoy: { enabled: false },
    });
    const seen: Array<{ host: string; method: string; role: string | undefined }> = [];
    (m as unknown as { centralEgress: { dispatch: unknown } }).centralEgress.dispatch = async (url: string, o: { body?: string; role?: string }) => {
      const r = JSON.parse(o.body ?? '{}');
      seen.push({ host: new URL(url).host, method: r.method, role: o.role });
      const result = r.method === 'eth_chainId' ? '0xaa36a7' : r.method === 'eth_blockNumber' ? '0x64' : '0x1';
      return { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: r.id, result }), headers: {} };
    };
    await m.start();
    cleanups.push(() => m.stop());
    seen.length = 0;

    const send = (method: string, params: unknown[]) => m.dispatch(JSON.stringify({ jsonrpc: '2.0', id: 9, method, params }));
    await send('eth_getBalance', [`0x${'11'.repeat(20)}`, 'latest']);
    await send('eth_sendRawTransaction', ['0x02f8']);

    const balance = seen.filter((s) => s.method === 'eth_getBalance');
    // The read provider and its cross-check witness (the other read provider), both on the read circuit.
    expect(new Set(balance.map((s) => s.host))).toEqual(new Set(['read-1.example', 'read-2.example']));
    expect(balance.every((s) => s.role === 'read')).toBe(true);
    expect(seen.filter((s) => s.method === 'eth_sendRawTransaction')).toEqual([{ host: 'broadcast-1.example', method: 'eth_sendRawTransaction', role: 'broadcast' }]);
  });

  it('still works with a SOCKS proxy that takes no authentication', async () => {
    const socks = await recordingSocks(false);
    cleanups.push(() => socks.server.close());
    const egress = new CentralEgress({
      allowedHosts: ['rpc-a.example.test'],
      proxyConfig: { enabled: true, proxyUrl: `socks5h://127.0.0.1:${socks.port}`, fallbackOnUnreachable: false },
    });
    egress.setCircuitIsolation({ username: 'acl-test', password: 'x' });
    await egress.dispatch('https://rpc-a.example.test/', { method: 'POST', body: '{}', timeoutMs: 1000 }).catch(() => null);
    expect(socks.usernames).toHaveLength(0);
    expect(socks.connects()).toBe(1);
  });

  it('classifies post-handshake SOCKS CONNECT target refusals as SocksTargetError (not ProxyUnreachableError) and fails over witnesses + rotates circuits', async () => {
    const socks = await recordingSocks(true);
    cleanups.push(() => socks.server.close());

    // 1. Even if fallbackOnUnreachable were true, a target-specific SOCKS CONNECT refusal rejects with SocksTargetError (never falls back to direct).
    const egressOnly = new CentralEgress({
      allowedHosts: ['rpc-a.example.test'],
      proxyConfig: { enabled: true, proxyUrl: `socks5h://127.0.0.1:${socks.port}`, fallbackOnUnreachable: true },
    });
    await expect(egressOnly.dispatch('https://rpc-a.example.test', { method: 'POST', body: '{"method":"eth_blockNumber"}', timeoutMs: 1000 })).rejects.toBeInstanceOf(SocksTargetError);

    // Dead SOCKS5 proxy port still rejects with ProxyUnreachableError.
    const { ProxyUnreachableError } = await import('../src/index.ts');
    const deadEgress = new CentralEgress({
      allowedHosts: ['rpc-a.example.test'],
      proxyConfig: { enabled: true, proxyUrl: `socks5h://127.0.0.1:${await closedPort()}`, fallbackOnUnreachable: false },
    });
    await expect(deadEgress.dispatch('https://rpc-a.example.test', { method: 'POST', body: '{"method":"eth_blockNumber"}', timeoutMs: 1000 })).rejects.toBeInstanceOf(ProxyUnreachableError);

    // 2. Under RpcBackendManager + Tor, a witness failing with SocksTargetError (e.g. 0x04 Host unreachable / circuit timeout)
    // rotates the role's Tor circuit and fails over to the next broadcast witness instead of stalling or flagging torStatus unreachable.
    const READ = ['https://read-1.example', 'https://read-2.example'];
    const VERIFY = 'https://verify-1.example';
    const BROADCAST = ['https://b-1.example', 'https://b-2.example', 'https://b-3.example'];
    const m = new RpcBackendManager({
      tierOrder: [2],
      tier2PublicRpc: { endpoints: [...READ, VERIFY, ...BROADCAST], timeoutMs: 1000, crossCheck: true },
      roleSplit: { read: READ, verify: [VERIFY], broadcast: BROADCAST },
      tor: { enabled: true, proxyUrl: `socks5h://127.0.0.1:${socks.port}`, strictFailClosed: true },
      jitter: { enabled: false },
      decoy: { enabled: false },
    });
    const egress = m.getCentralEgress() as unknown as {
      dispatch: (url: string, o: { body?: string; role?: string }) => Promise<{ status: number; body: string; headers: Record<string, string> }>;
      rotateRoleCircuit: (role: string) => void;
    };
    const origRotate = egress.rotateRoleCircuit.bind(egress);
    let broadcastRotations = 0;
    egress.rotateRoleCircuit = (role: string) => {
      if (role === 'broadcast') broadcastRotations++;
      origRotate(role);
    };
    const seenWitnesses: string[] = [];
    egress.dispatch = async (url: string, o: { body?: string }) => {
      const req = JSON.parse(o.body ?? '{}');
      const host = new URL(url).host;
      if (req.method === 'eth_chainId') return { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: req.id, result: '0xaa36a7' }), headers: {} };
      if (req.method === 'eth_blockNumber') return { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: req.id, result: '0x64' }), headers: {} };
      if (req.method === 'eth_getTransactionByHash') {
        if (host !== 'b-1.example') seenWitnesses.push(host);
        if (host === 'b-2.example') throw new SocksTargetError('SOCKS5 CONNECT to b-2.example rejected with status code 0x4');
        return {
          status: 200,
          body: JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { hash: '0xabc', blockNumber: '0x64', from: '0x1', to: '0x2', value: '0x1', input: '0x' } }),
          headers: {},
        };
      }
      return { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: req.id, result: '0x1' }), headers: {} };
    };

    await m.start();
    cleanups.push(() => m.stop());
    const txRes = await m.dispatch(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getTransactionByHash', params: ['0xabc'] }));
    expect(txRes.status).toBe(200);
    expect(seenWitnesses).toContain('b-2.example');
    expect(seenWitnesses).toContain('b-3.example');
    expect(broadcastRotations).toBeGreaterThanOrEqual(1);
    expect(m.getStatus().torStatus).toBe('connected');
  });
});
