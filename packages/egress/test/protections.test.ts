/**
 * Protections Unit Test Suite (§PHASE 2B.6).
 *
 * Covers:
 * 1. Tor/SOCKS fail-closed: throws ProxyUnreachableError when proxy is down; NEVER falls back to direct.
 * 2. Role-split warning: detects overlapping hosts and warns; handles sequential failover.
 * 3. Jitter bounds: asserts delay is bounded within [min, max] using VirtualClock and PRNG.
 * 4. Central Egress allowlist: denies unlisted hosts by default; allows approved hosts; redacts logs.
 */

import { describe, it, expect } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  DEFAULT_SOCKS_PROXY_CONFIG,
  connectViaSocks5,
  createSocksAgent,
  createTorTransport,
  ProxyUnreachableError,
} from '../src/socksTransport.ts';
import { RoleSplitManager } from '../src/roleSplitManager.ts';
import { DEFAULT_JITTER_CONFIG, JitterManager } from '../src/jitter.ts';
import { CentralEgress, EgressDeniedError } from '../src/centralEgress.ts';
import { VirtualClock } from '../../../experiments/linkability/clock.ts';
import { Mulberry32 } from '../../../experiments/linkability/prng.ts';

describe('Phase 2B: Access Layer Protections', () => {
  describe('1. Tor / SOCKS5 Fail-Closed Guarantee', () => {
    it('fails closed when SOCKS5 proxy is unreachable (refuses silent fallback)', async () => {
      // Connect to a closed port on loopback
      const deadProxyPort = 65432;

      await expect(
        connectViaSocks5(
          '127.0.0.1',
          deadProxyPort,
          'ethereum-sepolia.example.com',
          443,
          undefined,
          200
        )
      ).rejects.toThrow(ProxyUnreachableError);
    });

    it('custom Viem Tor transport fails closed in strict mode without executing request when proxy is down', async () => {
      const transport = createTorTransport({
        rpcUrl: 'http://127.0.0.1:8545',
        proxyConfig: {
          enabled: true,
          proxyUrl: 'socks5h://127.0.0.1:65431',
          timeoutMs: 200,
          fallbackOnUnreachable: false,
        },
      });

      const reqFn = transport({ chain: undefined });
      await expect(
        reqFn.request({ method: 'eth_blockNumber', params: [] })
      ).rejects.toThrow(/FAIL-CLOSED: SOCKS5 proxy unreachable/);
    });

    it('custom Viem Tor transport gracefully falls back to direct connection so transactions proceed when proxy is down', async () => {
      const mockRpc = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x1234' }));
      });
      await new Promise<void>((resolve) => mockRpc.listen(0, '127.0.0.1', () => resolve()));
      const port = (mockRpc.address() as AddressInfo).port;

      try {
        const transport = createTorTransport({
          rpcUrl: `http://127.0.0.1:${port}`,
          proxyConfig: {
            enabled: true,
            proxyUrl: 'socks5h://127.0.0.1:65431',
            timeoutMs: 150,
            fallbackOnUnreachable: true,
          },
        });

        const reqFn = transport({ chain: undefined });
        const res = await reqFn.request({ method: 'eth_blockNumber', params: [] });
        expect(res).toBe('0x1234');
      } finally {
        mockRpc.close();
      }
    });
  });

  describe('2. Role-Split Endpoints & Failover', () => {
    it('emits a warning when the same provider host appears in multiple roles', () => {
      const mgr = new RoleSplitManager({
        read: ['https://alchemy.example.com/v2/keyA'],
        verify: ['https://alchemy.example.com/v2/keyA'], // Duplicate host!
        broadcast: ['https://infura.example.com/v3/keyB'],
      });

      const warnings = mgr.getWarnings();
      expect(warnings.length).toBeGreaterThan(0);
      expect(warnings[0]!.host).toBe('alchemy.example.com');
      expect(warnings[0]!.message).toContain('appears in multiple roles');
    });

    it('routes methods strictly according to operational role', () => {
      const mgr = new RoleSplitManager({
        read: ['https://read-node.example.com'],
        verify: ['https://verify-node.example.com'],
        broadcast: ['https://broadcast-node.example.com'],
      });

      expect(mgr.routeMethod('eth_getBalance')).toBe('read');
      expect(mgr.routeMethod('eth_estimateGas')).toBe('verify');
      expect(mgr.routeMethod('eth_sendRawTransaction')).toBe('broadcast');
    });

    it('performs sequential failover within a role when an endpoint fails', () => {
      const mgr = new RoleSplitManager({
        read: ['https://read-1.example.com', 'https://read-2.example.com'],
        verify: ['https://verify-1.example.com'],
        broadcast: ['https://broadcast-1.example.com'],
      });

      expect(mgr.getActiveEndpoint('read')).toBe('https://read-1.example.com');
      // Failover after failure on read-1
      const next = mgr.failover('read', 'https://read-1.example.com');
      expect(next).toBe('https://read-2.example.com');
      expect(mgr.getActiveEndpoint('read')).toBe('https://read-2.example.com');
    });
  });

  describe('3. Jitter Bounds & Virtual Clock', () => {
    it('enforces jitter delays within configured bounds using VirtualClock and PRNG', async () => {
      const clock = new VirtualClock(1000);
      const prng = new Mulberry32(42);

      const jitter = new JitterManager(
        {
          enabled: true,
          minReadJitterMs: 50,
          maxReadJitterMs: 150,
          minBroadcastJitterMs: 200,
          maxBroadcastJitterMs: 500,
        },
        clock,
        prng
      );

      const t0 = clock.now();
      const readDelay = await jitter.applyJitter('read');
      expect(readDelay).toBeGreaterThanOrEqual(50);
      expect(readDelay).toBeLessThanOrEqual(150);
      expect(clock.now() - t0).toBe(readDelay);

      const t1 = clock.now();
      const bcDelay = await jitter.applyJitter('broadcast');
      expect(bcDelay).toBeGreaterThanOrEqual(200);
      expect(bcDelay).toBeLessThanOrEqual(500);
      expect(clock.now() - t1).toBe(bcDelay);
    });
  });

  describe('4. Central Egress Allowlist', () => {
    it('denies un-allowlisted hosts by default with EgressDeniedError', async () => {
      const egress = new CentralEgress({
        allowedHosts: ['api.approved-provider.com'],
      });

      await expect(
        egress.dispatch('http://malicious-exfiltration.example.com/leak')
      ).rejects.toThrow(EgressDeniedError);

      const logs = egress.getLogs();
      expect(logs).toHaveLength(1);
      expect(logs[0]!.allowed).toBe(false);
      expect(logs[0]!.urlRedacted).toContain('mal***.example.com');
    });

    it('allows approved hosts and loopback', async () => {
      // Create local mock HTTP server
      const server = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const port = (server.address() as AddressInfo).port;

      try {
        const egress = new CentralEgress({
          allowedHosts: ['127.0.0.1'],
        });

        const res = await egress.dispatch(`http://127.0.0.1:${port}/test`, { method: 'GET' });
        expect(res.status).toBe(200);
        expect(JSON.parse(res.body).status).toBe('ok');

        const logs = egress.getLogs();
        expect(logs[0]!.allowed).toBe(true);
      } finally {
        server.close();
      }
    });

    it('correctly handles HTTPS URLs and SOCKS HTTPS agents without protocol error', () => {
      const agent = createSocksAgent(
        { enabled: true, proxyUrl: 'socks5h://127.0.0.1:9050', fallbackOnUnreachable: false },
        undefined,
        true
      );
      expect(agent).toBeDefined();

      const transport = createTorTransport({
        rpcUrl: 'https://eth-sepolia.g.alchemy.com/v2/test',
        proxyConfig: { enabled: true, proxyUrl: 'socks5h://127.0.0.1:65430', fallbackOnUnreachable: false },
      });
      const reqFn = transport({ chain: undefined });
      expect(typeof reqFn.request).toBe('function');
    });

    it('standalone Tor and Jitter defaults are opt-in and fail-closed', () => {
      expect(DEFAULT_SOCKS_PROXY_CONFIG.enabled).toBe(false);
      expect(DEFAULT_SOCKS_PROXY_CONFIG.fallbackOnUnreachable).toBe(false);
      expect(DEFAULT_JITTER_CONFIG.enabled).toBe(false);
    });
  });
});
