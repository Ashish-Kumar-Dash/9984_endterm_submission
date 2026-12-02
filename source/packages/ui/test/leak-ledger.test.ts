import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createPublicClient, http as viemHttp, parseEther, zeroAddress } from 'viem';
import { LAUNCH_TOKEN_HEADER, isLocalTier, upstreamIsUsersOwn, newInternalSecret, startCheckingRpcListener } from '@acl/egress';
import { ADDR } from '@acl/interfaces';
import { AuditLog, Orchestrator, createRegistry, createStubs, simulatePayload, type Components, type Settings } from '@acl/orchestrator';
import { UserSettings } from '@acl/settings';
import { feesFor } from '../app/gas.ts';
import { staticGasUpperBound } from '../src/ports.ts';

interface RecordedRpc {
  method: string;
  params: unknown;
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

async function startRecordingPublicUpstream(): Promise<{
  server: HttpServer;
  url: string;
  recorded: RecordedRpc[];
}> {
  const recorded: RecordedRpc[] = [];
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c as Buffer));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const items = Array.isArray(body) ? body : [body];
      for (const item of items) {
        recorded.push({ method: item.method, params: item.params });
      }
      const replyFor = (item: any) => {
        if (item.method === 'eth_chainId') return { jsonrpc: '2.0', id: item.id, result: '0xaa36a7' };
        if (item.method === 'eth_blockNumber') return { jsonrpc: '2.0', id: item.id, result: '0x100' };
        if (item.method === 'eth_feeHistory') {
          return {
            jsonrpc: '2.0',
            id: item.id,
            result: {
              oldestBlock: '0xfb',
              baseFeePerGas: ['0x3b9aca00', '0x3b9aca00', '0x3b9aca00', '0x3b9aca00', '0x3b9aca00', '0x3b9aca00'],
              reward: [['0x5f5e100', '0x3b9aca00', '0x77359400']],
            },
          };
        }
        if (item.method === 'eth_simulateV1') {
          return { jsonrpc: '2.0', id: item.id, result: [{ calls: [{ status: '0x1', logs: [] }] }] };
        }
        return { jsonrpc: '2.0', id: item.id, result: '0x0' };
      };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(Array.isArray(body) ? items.map(replyFor) : replyFor(items[0])));
    });
  });
  const port = await new Promise<number>((resolvePort, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolvePort((server.address() as AddressInfo).port));
  });
  return { server, url: `http://127.0.0.1:${port}`, recorded };
}

function closeHttp(s: HttpServer): Promise<void> {
  return new Promise((r) => {
    s.closeAllConnections?.();
    s.close(() => r());
  });
}

describe('Phase 4d: LEAK-LEDGER acceptance test', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!().catch(() => {});
    }
  });

  async function runScenario(opts: { preSignSimulation: 'AUTO' | 'ON' | 'OFF'; torUnreachable?: boolean }) {
    const upstream = await startRecordingPublicUpstream();
    cleanups.push(() => closeHttp(upstream.server));

    const { RpcBackendManager } = await import('@acl/egress');
    const closedPort = opts.torUnreachable ? await getClosedPort() : 0;
    const manager = new RpcBackendManager({
      tierOrder: [2],
      tier2PublicRpc: { endpoints: [upstream.url], timeoutMs: 2000 },
      tor: opts.torUnreachable
        ? { enabled: true, proxyUrl: `socks5h://127.0.0.1:${closedPort}`, strictFailClosed: true }
        : { enabled: false, strictFailClosed: true },
    });
    await manager.start();
    cleanups.push(() => manager.stop());

    const token = 'd'.repeat(64);
    const listener = startCheckingRpcListener({
      listenPort: 0,
      uiOrigin: 'http://127.0.0.1:5173',
      metamaskOrigin: 'chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn',
      launchToken: token,
      internalSecret: newInternalSecret(),
      secretsToBlock: [],
      onEgressRecord: () => {},
      backendManager: manager,
      allowAnvilMethods: false,
    });
    const gwPort = await new Promise<number>((resolvePort) =>
      listener.once('listening', () => resolvePort((listener.address() as AddressInfo).port))
    );
    cleanups.push(() => closeHttp(listener));

    const client = createPublicClient({
      transport: viemHttp(`http://127.0.0.1:${gwPort}`, {
        fetchOptions: { headers: { [LAUNCH_TOKEN_HEADER]: token } },
      }),
    });

    const dir = mkdtempSync(join(tmpdir(), 'leak-ledger-'));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
    const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'aa'.repeat(32) });
    cleanups.push(async () => log.close());

    const settings: Settings = {
      from: ADDR.user,
      chain_id: 11155111,
      limits: [{
        token: 'ETH',
        per_tx: parseEther('1').toString(),
        daily_remaining: parseEther('2').toString(),
        hard_cap: parseEther('2').toString(),
        approve_max: parseEther('1').toString(),
      }],
      path: 'PER_ACTION',
      act_mode: false,
      within_delegation_scope: null,
    };

    const stubs = createStubs({
      chain_id: 11155111,
      addressBook: [{ contact_id: 'alice', label: 'Alice', address: ADDR.alice }],
      pastCounterparties: [ADDR.alice],
    });

    const simulate = async (payload: Parameters<typeof simulatePayload>[1]) => {
      if (opts.preSignSimulation === 'OFF') return null;
      if (opts.preSignSimulation === 'AUTO') {
        const activeTier = manager.getActiveTier() ?? manager.getStatus().tier;
        if (!upstreamIsUsersOwn(activeTier, manager.getStatus().trust)) return null;
      }
      return simulatePayload((args) => (client as any).request(args), payload);
    };

    const components: Components = {
      ...stubs,
      verifier: async (payload, spec, resolved) => {
        const sim = await simulate(payload);
        const { simulateAndVerify } = await import('@acl/verifier');
        return simulateAndVerify({
          ...(sim ? { simulatedStateDiff: sim.state_diff, simulatedEvents: sim.events, simulationReverted: sim.reverted } : { simulationSkipped: true }),
          requestId: resolved.request_id,
          payload,
          action: 'TRANSFER_NATIVE',
          user: ADDR.user,
          token: zeroAddress,
          target: ADDR.alice,
          amount: parseEther('0.05'),
          assertionSpec: spec,
          configuredChainId: 11155111,
          knownContracts: [],
          atomicCapability: 'unsupported',
          renderModelJson: '',
          publicDisclosure: ['your address', 'recipient', 'amount', 'time', 'gas'],
        });
      },
    };

    const orchestrator = new Orchestrator({
      registry: createRegistry(
        Object.fromEntries(['sanitizer', 'understand', 'assertions', 'builder', 'verifier', 'postVerify'].map((n) => [n, 'stub'])),
        components
      ),
      log,
      settings,
    });

    const submission = await orchestrator.submit({ request_id: 'req-leak-1', turn: 1, text: 'send 0.05 ETH to Alice' });
    expect(submission.state).toBe('AWAITING_CONFIRM');

    // Compute pending fee the way server.ts /api/fee does on non-local tiers (static upper bound + eth_feeHistory)
    const activeTier = manager.getActiveTier() ?? manager.getStatus().tier;
    const gasUnits = isLocalTier(activeTier)
      ? 21_000n
      : staticGasUpperBound(submission.pending!.payload, submission.resolved?.action);
    expect(gasUnits).toBe(25_000n);
    const fees = await feesFor((a) => (client as any).request(a), 'medium');
    expect(fees.maxFeePerGas).toBeGreaterThan(0n);

    // User rejects at AWAITING_CONFIRM
    submission.flow.deny('USER_REJECTED');
    expect(submission.flow.state).toBe('DENIED');

    return { upstream };
  }

  it('Case 1 (defaults): sends NO recipient, amount, or calldata to public RPC before Confirm/Reject', async () => {
    const { upstream } = await runScenario({ preSignSimulation: 'AUTO' });

    // Fixed allowlist of generic block-level reads permitted on public tiers:
    // - eth_chainId: Tier 2 health check
    // - eth_blockNumber: Tier 2 staleness check
    // - eth_feeHistory: generic base fee / priority fee percentiles for static upper-bound pricing
    const GENERIC_ALLOWED_READS = new Set(['eth_chainId', 'eth_blockNumber', 'eth_feeHistory']);
    for (const call of upstream.recorded) {
      expect(GENERIC_ALLOWED_READS.has(call.method), `unexpected pre-approval RPC method: ${call.method}`).toBe(true);
      const serialized = JSON.stringify(call.params ?? []).toLowerCase();
      expect(serialized).not.toContain(ADDR.alice.toLowerCase());
      expect(serialized).not.toContain(ADDR.user.toLowerCase());
      expect(serialized).not.toContain('50000000000000000');
      expect(serialized).not.toContain('b1a2bc2ec50000'); // 0.05 ETH in hex
    }
    expect(upstream.recorded.some((c) => c.method === 'eth_estimateGas')).toBe(false);
    expect(upstream.recorded.some((c) => c.method === 'eth_simulateV1')).toBe(false);
  });

  it('Case 2 (preSignSimulation ON): proves eth_simulateV1 leaks recipient and amount when opted in', async () => {
    const { upstream } = await runScenario({ preSignSimulation: 'ON' });
    const simCall = upstream.recorded.find((c) => c.method === 'eth_simulateV1');
    expect(simCall).toBeDefined();
    const serialized = JSON.stringify(simCall!.params).toLowerCase();
    expect(serialized).toContain(ADDR.alice.toLowerCase());
    expect(serialized).toContain('b1a2bc2ec50000'); // 0.05 ETH in hex
  });

  it('Case 3 (TOR selected, SOCKS proxy unreachable): fails closed and sends nothing directly', async () => {
    const upstream = await startRecordingPublicUpstream();
    cleanups.push(() => closeHttp(upstream.server));
    const closedPort = await getClosedPort();

    const { CentralEgress, ProxyUnreachableError } = await import('@acl/egress');
    const egress = new CentralEgress({
      allowedHosts: ['ethereum-sepolia-rpc.publicnode.com'],
      proxyConfig: {
        enabled: true,
        proxyUrl: `socks5h://127.0.0.1:${closedPort}`,
        circuitIsolation: true,
        fallbackOnUnreachable: false,
      },
    });

    await expect(
      egress.dispatch('https://ethereum-sepolia-rpc.publicnode.com', {
        method: 'POST',
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
        timeoutMs: 1000,
      })
    ).rejects.toThrow(ProxyUnreachableError);
    expect(upstream.recorded).toHaveLength(0);
  });

  it('Case 4 (backward compatibility): old settings files without trafficJitter or broadcast default safely', () => {
    const legacy = UserSettings.parse({
      version: 'US.v1',
      permission: 'CONFIRM_ALL',
      limits: [{
        token: 'ETH',
        symbol: 'ETH',
        decimals: 18,
        per_tx: '100000000000000000',
        daily: '500000000000000000',
        hard_cap: '500000000000000000',
        approve_max: '100000000000000000',
      }],
      privacy: { model: 'LOCAL_ONLY', transcripts: 'OFF' },
    });
    expect(legacy.privacy.broadcast).toBe('DIRECT');
    expect(legacy.trafficJitter ?? 'OFF').toBe('OFF');
    expect(legacy.preSignSimulation).toBe('AUTO');
  });
});
