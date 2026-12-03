import { describe, it, expect, vi } from 'vitest';
import http from 'node:http';
import { RpcBackendManager, SEPOLIA_CHAIN_ID } from '../src/index.ts';
import { FaultInjectionProxy } from './faultInjectionProxy.ts';

// Helios 0.12 moves its head only from /light_client/finality_update. Lodestar refreshes that once per epoch, so
// Helios's head goes up to ~6.4 min stale and it answers "out of sync" (limit 60 s); Nimbus refreshes it every slot.
// Measured in test/helios-lag/RESULTS.md.
describe('Tier 1 (Helios) consensus endpoints', () => {
  it('starts Helios on a consensus endpoint that serves a fresh head every slot', () => {
    const m = new RpcBackendManager({});
    expect(m.config.tier1Helios.consensusRpcUrl).toBe('http://unstable.sepolia.beacon-api.nimbus.team');
  });

  it('takes the --checkpoint root only over https, never from a plain-http consensus endpoint', async () => {
    const m = new RpcBackendManager({
      tierOrder: [1],
      tier1Helios: {
        binaryPath: process.execPath,
        internalPort: 18764,
        executionRpcUrls: ['https://exec.example'],
        consensusRpcUrl: 'http://plain.example',
        consensusRpcUrls: ['http://plain.example', 'https://secure.example'],
      },
    });
    const urls: string[] = [];
    vi.spyOn(m.getCentralEgress(), 'dispatch').mockImplementation(async (url, opts) => {
      urls.push(url);
      const body = opts?.method === 'GET'
        ? { data: { root: `0x${'11'.repeat(32)}` } }
        : { jsonrpc: '2.0', id: 1, result: { accountProof: [] } };
      return { status: 200, body: JSON.stringify(body), headers: {} };
    });

    await m.tryActivateTier(1); // the fake binary exits at once: only the checkpoint fetches matter here
    const fetches = urls.filter((u) => u.endsWith('/eth/v1/beacon/headers/finalized'));
    expect(fetches.length).toBeGreaterThan(0);
    expect(fetches.every((u) => u.startsWith('https://'))).toBe(true);
  });

  it('a Helios that falls behind after start ("out of sync") moves the read to Tier 2', async () => {
    const helios = http.createServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: 1, message: 'out of sync: 402 seconds behind' } }));
    });
    await new Promise<void>((r) => helios.listen(18765, '127.0.0.1', r));
    const tier2 = new FaultInjectionProxy(18766, { mode: 'healthy', chainId: SEPOLIA_CHAIN_ID, blockNumber: 1000n });
    await tier2.start();
    try {
      const m = new RpcBackendManager({
        tierOrder: [2],
        tier2PublicRpc: { endpoints: ['http://127.0.0.1:18766'], timeoutMs: 1500 },
      });
      // Tier 1 as `selectLayer('tier1')` leaves it once Helios passed its start-up check.
      Object.assign(m as any, { activeInternalUrl: 'http://127.0.0.1:18765' });
      (m as any).status = { ...m.getStatus(), tier: 1, mode: 'HELIOS', trust: 'VERIFIED', healthy: true };

      const res = await m.dispatch(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }));
      expect(JSON.parse(res.body).result).toBe('0x3e8');
      expect(m.getStatus().tier).toBe(2);
    } finally {
      await tier2.close();
      await new Promise((r) => helios.close(r));
    }
  });
});
