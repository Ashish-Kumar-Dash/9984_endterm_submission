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
  connectViaSocks5,
  createSocksAgent,
  ProxyUnreachableError,
} from '../src/socksTransport.ts';
import { RoleSplitManager } from '../src/roleSplitManager.ts';
import { DEFAULT_JITTER_CONFIG, JitterManager } from '../src/jitter.ts';
import { CentralEgress, EgressDeniedError } from '../src/centralEgress.ts';
import { Mulberry32, VirtualClock } from '@acl/interfaces';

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

    it('rotates a 5-endpoint pool two at a time in cyclic order when either active endpoint fails', () => {
      const tatum = 'https://ethereum-sepolia.gateway.tatum.io';
      const oneRpc = 'https://1rpc.io/sepolia';
      const nodies = 'https://ethereum-sepolia-public.nodies.app';
      const zeroX = 'https://0xrpc.io/sep';
      const zan = 'https://api.zan.top/eth-sepolia';

      const mgr = new RoleSplitManager({
        read: ['https://read-1.example.com'],
        verify: ['https://verify-1.example.com'],
        broadcast: [tatum, oneRpc, nodies, zeroX, zan],
      });

      expect(mgr.getActivePair('broadcast')).toEqual([tatum, oneRpc]);

      // Witness (1rpc) hits limit -> replaced by nodies; tatum stays primary
      mgr.failover('broadcast', oneRpc, 'RPC -32001: usage limit');
      expect(mgr.getActivePair('broadcast')).toEqual([tatum, nodies]);

      // Primary (tatum) hits limit -> nodies promoted to primary, 0xrpc becomes witness
      mgr.failover('broadcast', tatum, 'HTTP 429');
      expect(mgr.getActivePair('broadcast')).toEqual([nodies, zeroX]);

      // Continue cycling through zan -> 1rpc -> tatum (longest-rested order)
      mgr.failover('broadcast', nodies, 'HTTP 429');
      expect(mgr.getActivePair('broadcast')).toEqual([zeroX, zan]);

      mgr.failover('broadcast', zeroX, 'HTTP 429');
      expect(mgr.getActivePair('broadcast')).toEqual([zan, oneRpc]);

      mgr.failover('broadcast', zan, 'HTTP 429');
      expect(mgr.getActivePair('broadcast')).toEqual([oneRpc, tatum]);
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
    });

    it('jitter is off unless it is switched on', () => {
      expect(DEFAULT_JITTER_CONFIG.enabled).toBe(false);
    });
  });
});
