import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import {
  detectAtomic,
  decide,
  createMockProvider,
  type EIP1193Provider,
  type AtomicDetectionResult,
} from '../src/capabilities.ts';
import {
  startDetectionServer,
  getDetectionHtml,
} from '../src/serveDetection.ts';
import { CHAIN_ID_SEPOLIA, CHAIN_ID_ANVIL } from '../src/chain.ts';

describe('EIP-5792 / EIP-1193 capability detection (§5.9 item 5)', () => {
  describe('Mock provider behavior cases', () => {
    it('handles "supported" capability: detectAtomic returns supported and decide yields ATOMIC', async () => {
      const mock = createMockProvider('supported', { chainId: CHAIN_ID_SEPOLIA });
      const result = await detectAtomic(mock, CHAIN_ID_SEPOLIA);

      expect(result.status).toBe('supported');
      expect(result.chainId).toBe(CHAIN_ID_SEPOLIA);
      expect(result.raw).toBeDefined();

      const decision = decide(result);
      expect(decision.mode).toBe('ATOMIC');
      expect(decision.status).toBe('supported');
      expect(decision.reason).toMatch(/supported/i);
    });

    it('handles "ready" capability (EIP-7702 upgraded account): yields ATOMIC', async () => {
      const mock = createMockProvider('ready', { chainId: CHAIN_ID_SEPOLIA });
      const result = await detectAtomic(mock, CHAIN_ID_SEPOLIA);

      expect(result.status).toBe('ready');
      expect(result.chainId).toBe(CHAIN_ID_SEPOLIA);

      const decision = decide(result);
      expect(decision.mode).toBe('ATOMIC');
      expect(decision.status).toBe('ready');
      expect(decision.reason).toMatch(/ready/i);
    });

    it('handles "unsupported" capability: yields SIMULATION_ONLY', async () => {
      const mock = createMockProvider('unsupported', { chainId: CHAIN_ID_SEPOLIA });
      const result = await detectAtomic(mock, CHAIN_ID_SEPOLIA);

      expect(result.status).toBe('unsupported');
      expect(result.chainId).toBe(CHAIN_ID_SEPOLIA);

      const decision = decide(result);
      expect(decision.mode).toBe('SIMULATION_ONLY');
      expect(decision.status).toBe('unsupported');
      expect(decision.reason).toMatch(/unsupported.*simulation-only/i);
    });

    it('handles "missing chain key" in capabilities map: yields SIMULATION_ONLY', async () => {
      const mock = createMockProvider('missing_chain_key', { chainId: CHAIN_ID_SEPOLIA });
      const result = await detectAtomic(mock, CHAIN_ID_SEPOLIA);

      expect(result.status).toBe('unsupported');
      expect(result.chainId).toBe(CHAIN_ID_SEPOLIA);
      expect(result.error).toMatch(/not found in wallet capabilities/i);

      const decision = decide(result);
      expect(decision.mode).toBe('SIMULATION_ONLY');
      expect(decision.status).toBe('unsupported');
    });

    it('handles "malformed" response (non-object or corrupt): yields SIMULATION_ONLY', async () => {
      const mock = createMockProvider('malformed');
      const result = await detectAtomic(mock, CHAIN_ID_SEPOLIA);

      expect(result.status).toBe('unknown');
      expect(result.chainId).toBe(CHAIN_ID_SEPOLIA);
      expect(result.error).toMatch(/malformed/i);

      const decision = decide(result);
      expect(decision.mode).toBe('SIMULATION_ONLY');
      expect(decision.status).toBe('unknown');
    });

    it('handles "throw" (provider error on wallet_getCapabilities): yields SIMULATION_ONLY', async () => {
      const mock = createMockProvider('throw', {
        throwError: new Error('RPC method wallet_getCapabilities does not exist'),
      });
      const result = await detectAtomic(mock, CHAIN_ID_SEPOLIA);

      expect(result.status).toBe('unknown');
      expect(result.chainId).toBe(CHAIN_ID_SEPOLIA);
      expect(result.error).toMatch(/wallet_getCapabilities does not exist/);

      const decision = decide(result);
      expect(decision.mode).toBe('SIMULATION_ONLY');
      expect(decision.status).toBe('unknown');
    });
  });

  describe('Safety & Chain Allowlist Rules', () => {
    it('strictly forbids Mainnet (Chain ID 1) from capability detection', async () => {
      const mock = createMockProvider('supported');
      await expect(detectAtomic(mock, 1)).rejects.toThrow(/Mainnet.*forbidden/i);
    });

    it('rejects unknown or unlisted chain IDs (e.g. 5, 137, 42161)', async () => {
      const mock = createMockProvider('supported');
      const invalidIds = [0, -1, 5, 137, 42161, 8453];
      for (const id of invalidIds) {
        await expect(detectAtomic(mock, id)).rejects.toThrow(/Unsupported chain ID/i);
      }
    });

    it('allows Anvil local chain ID 31337', async () => {
      const mock = createMockProvider('unsupported', { chainId: CHAIN_ID_ANVIL });
      const result = await detectAtomic(mock, CHAIN_ID_ANVIL);
      expect(result.status).toBe('unsupported');
      expect(result.chainId).toBe(CHAIN_ID_ANVIL);
    });
  });

  describe('Security Invariant: Failures NEVER default to ATOMIC', () => {
    it('ensures only "supported" or "ready" yields ATOMIC; all others yield SIMULATION_ONLY', () => {
      expect(decide('supported').mode).toBe('ATOMIC');
      expect(decide('ready').mode).toBe('ATOMIC');

      // Negative cases
      expect(decide('unsupported').mode).toBe('SIMULATION_ONLY');
      expect(decide('unknown').mode).toBe('SIMULATION_ONLY');
      expect(decide(null).mode).toBe('SIMULATION_ONLY');
      expect(decide(undefined).mode).toBe('SIMULATION_ONLY');
      expect(decide({ status: 'unsupported', chainId: 11155111, raw: {} }).mode).toBe('SIMULATION_ONLY');
      expect(decide({ status: 'unknown', chainId: 11155111, raw: {} }).mode).toBe('SIMULATION_ONLY');
      expect(decide({} as any).mode).toBe('SIMULATION_ONLY');
      expect(decide('RANDOM_CORRUPT_STATUS' as any).mode).toBe('SIMULATION_ONLY');
    });

    it('handles invalid or non-functional provider gracefully without throwing', async () => {
      const badProvider = {} as EIP1193Provider;
      const result = await detectAtomic(badProvider, CHAIN_ID_SEPOLIA);
      expect(result.status).toBe('unknown');
      expect(decide(result).mode).toBe('SIMULATION_ONLY');
    });
  });

  describe('Browser Detection Server (127.0.0.1 only)', () => {
    let server: http.Server | null = null;
    const testPort = 19876;

    beforeAll(async () => {
      server = await startDetectionServer(testPort, '127.0.0.1');
    });

    afterAll(async () => {
      if (server) {
        await new Promise((resolve) => server!.close(resolve));
      }
    });

    it('refuses to bind to external host interfaces like 0.0.0.0', async () => {
      await expect(startDetectionServer(testPort + 1, '0.0.0.0')).rejects.toThrow(
        /Server must bind to 127\.0\.0\.1 only/
      );
    });

    it('serves detection HTML page on 127.0.0.1 with correct headers', async () => {
      const responseText = await new Promise<string>((resolve, reject) => {
        http.get(
          `http://127.0.0.1:${testPort}/`,
          { headers: { host: `127.0.0.1:${testPort}` } },
          (res) => {
            expect(res.statusCode).toBe(200);
            expect(res.headers['content-type']).toContain('text/html');
            let data = '';
            res.on('data', (chunk) => (data += chunk));
            res.on('end', () => resolve(data));
          }
        ).on('error', reject);
      });

      expect(responseText).toContain('Sepolia Layer: MetaMask Capability Detector');
      expect(responseText).toContain('wallet_getCapabilities');
      expect(responseText).toContain('127.0.0.1');
    });

    it('blocks DNS rebinding with invalid Host header', async () => {
      const statusCode = await new Promise<number>((resolve, reject) => {
        http.get(
          `http://127.0.0.1:${testPort}/`,
          { headers: { host: 'attacker.example.com' } },
          (res) => {
            resolve(res.statusCode || 0);
          }
        ).on('error', reject);
      });

      expect(statusCode).toBe(403);
    });
  });
});
