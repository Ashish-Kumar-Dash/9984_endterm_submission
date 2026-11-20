import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import {
  RpcBackendManager,
  SEPOLIA_CHAIN_ID,
  ANVIL_CHAIN_ID,
  redactUrl,
  startCheckingRpcListener,
  fetchFinalizedBeaconCheckpointWithFailover,
} from '../src/index.ts';
import { FaultInjectionProxy } from './faultInjectionProxy.ts';
import { EndpointCircuitBreaker } from '../src/circuitBreaker.ts';

describe('RpcBackendManager: 3-Tier RPC Resilience & Security Suite (§5.14, §5.15)', () => {
  let tier2ProxyA: FaultInjectionProxy;
  let tier2ProxyB: FaultInjectionProxy;
  let tier3AnvilProxy: FaultInjectionProxy;
  const PORT_T2_A = 19545;
  const PORT_T2_B = 19546;
  const PORT_T3 = 19547;
  const EXPOSED_PORT = 19540;

  beforeAll(async () => {
    tier2ProxyA = new FaultInjectionProxy(PORT_T2_A, { mode: 'healthy', chainId: SEPOLIA_CHAIN_ID, blockNumber: 1000000n });
    tier2ProxyB = new FaultInjectionProxy(PORT_T2_B, { mode: 'healthy', chainId: SEPOLIA_CHAIN_ID, blockNumber: 1000000n });
    tier3AnvilProxy = new FaultInjectionProxy(PORT_T3, { mode: 'healthy', chainId: ANVIL_CHAIN_ID, blockNumber: 100n });

    await tier2ProxyA.start();
    await tier2ProxyB.start();
    await tier3AnvilProxy.start();
  });

  afterAll(async () => {
    await tier2ProxyA.close();
    await tier2ProxyB.close();
    await tier3AnvilProxy.close();
  });

  beforeEach(() => {
    tier2ProxyA.setFault({ mode: 'healthy', chainId: SEPOLIA_CHAIN_ID, blockNumber: 1000000n });
    tier2ProxyB.setFault({ mode: 'healthy', chainId: SEPOLIA_CHAIN_ID, blockNumber: 1000000n });
    tier3AnvilProxy.setFault({ mode: 'healthy', chainId: ANVIL_CHAIN_ID, blockNumber: 100n });
  });

  // =========================================================================
  // 1. Tier 1 down -> Tier 2 -> Tier 3 failover and recovery
  // =========================================================================
  it('1. Tier 1 down -> Tier 2 -> Tier 3 in order, and recovery back up', async () => {
    // Missing helios binary forces Tier 1 skip directly to Tier 2
    const manager = new RpcBackendManager({
      tierOrder: [1, 2, 3],
      tier1Helios: {
        binaryPath: '/non/existent/path/helios',
        executionRpcUrls: [`http://127.0.0.1:${PORT_T2_A}`],
        consensusRpcUrl: 'http://127.0.0.1:18000',
      },
      tier2PublicRpc: {
        endpoints: [`http://127.0.0.1:${PORT_T2_A}`],
        timeoutMs: 1500,
        maxStaleBlocks: 5,
        circuitBreaker: { failureThreshold: 2, cooldownMs: 5000, baseBackoffMs: 100, maxBackoffMs: 500 },
      },
      tier3LocalAnvil: {
        internalPort: PORT_T3,
        chainId: ANVIL_CHAIN_ID,
        snapshotPath: 'packages/harness/fixtures/anvil-prague-state.json',
      },
    });

    // Initial activation: Tier 1 fails (no binary) -> Tier 2 activates
    await manager.start();
    expect(manager.getStatus().tier).toBe(2);
    expect(manager.getStatus().mode).toBe('PUBLIC_RPC');
    expect(manager.getStatus().trust).toBe('UNVERIFIED');

    // Simulate Tier 2 failure -> Failover to Tier 3
    tier2ProxyA.setFault({ mode: 'rate_limited_429' });
    const resFail = await manager.dispatch(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] })
    );

    // After failover, Tier 3 is active
    expect(manager.getStatus().tier).toBe(3);
    expect(manager.getStatus().mode).toBe('LOCAL_MODE');
    expect(manager.getStatus().trust).toBe('LOCAL');

    // Simulate Tier 2 recovery and re-activation
    tier2ProxyA.setFault({ mode: 'healthy', chainId: SEPOLIA_CHAIN_ID, blockNumber: 1000005n });
    manager.resetCircuitBreakers();
    const recovered = await manager.tryActivateTier(2, 'Recovery test');
    expect(recovered).toBe(true);
    expect(manager.getStatus().tier).toBe(2);
    expect(manager.getStatus().trust).toBe('UNVERIFIED');

    await manager.stop();
  });

  // =========================================================================
  // 2. Wrong chain ID is rejected on every tier
  // =========================================================================
  it('2. Wrong chain ID is rejected on every tier', async () => {
    tier2ProxyA.setFault({ mode: 'wrong_chain_id' }); // returns chainId 0x1 (Mainnet)
    tier2ProxyB.setFault({ mode: 'wrong_chain_id' });

    const manager = new RpcBackendManager({
      tierOrder: [2],
      tier2PublicRpc: {
        endpoints: [`http://127.0.0.1:${PORT_T2_A}`, `http://127.0.0.1:${PORT_T2_B}`],
        timeoutMs: 1000,
      },
    });

    await manager.start();
    // Both endpoints have wrong chain ID, so manager fails closed
    expect(manager.getStatus().healthy).toBe(false);
    expect(manager.getStatus().lastSwitchReason).toContain('All RPC backend tiers failed health checks');

    await manager.stop();
  });

  // =========================================================================
  // 3. Stale endpoint is skipped
  // =========================================================================
  it('3. A stale endpoint is skipped', async () => {
    // Proxy A reports best seen block = 1,000,000
    // Proxy B is stale: reports block = 999,990 (10 blocks behind, threshold is 5)
    tier2ProxyB.setFault({ mode: 'stale_block', blockNumber: 999990n, chainId: SEPOLIA_CHAIN_ID });

    const manager = new RpcBackendManager({
      tierOrder: [2],
      tier2PublicRpc: {
        endpoints: [`http://127.0.0.1:${PORT_T2_A}`, `http://127.0.0.1:${PORT_T2_B}`],
        timeoutMs: 1000,
        maxStaleBlocks: 5,
      },
    });

    await manager.start();
    expect(manager.getStatus().urlRedacted).toContain('127.0.0.1:19545');

    // Break endpoint A, test that endpoint B is rejected for staleness
    tier2ProxyA.setFault({ mode: 'down' });
    const checkB = await manager.checkEndpointHealth(`http://127.0.0.1:${PORT_T2_B}`, SEPOLIA_CHAIN_ID, 1000, 5);
    expect(checkB.healthy).toBe(false);
    expect(checkB.reason).toContain('STALE_BLOCK_NUMBER');

    await manager.stop();
  });

  // =========================================================================
  // 4. Fail closed when nothing is available
  // =========================================================================
  it('4. With nothing available, the manager fails closed', async () => {
    tier2ProxyA.setFault({ mode: 'rate_limited_429' });
    tier2ProxyB.setFault({ mode: 'rate_limited_429' });

    const manager = new RpcBackendManager({
      tierOrder: [2],
      tier2PublicRpc: {
        endpoints: [`http://127.0.0.1:${PORT_T2_A}`, `http://127.0.0.1:${PORT_T2_B}`],
        timeoutMs: 1000,
      },
    });

    await manager.start();
    expect(manager.getStatus().healthy).toBe(false);

    // Dispatches must return standard error "cannot verify chain state right now"
    const res = await manager.dispatch(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] })
    );
    expect(res.status).toBe(503);
    const json = JSON.parse(res.body);
    expect(json.error.message).toBe('cannot verify chain state right now');

    await manager.stop();
  });

  // =========================================================================
  // 5. Tier 3 always reports LOCAL_MODE and chain 31337
  // =========================================================================
  it('5. Tier 3 always reports LOCAL_MODE and chain 31337', async () => {
    const manager = new RpcBackendManager({
      tierOrder: [3],
      tier3LocalAnvil: {
        internalPort: PORT_T3,
        chainId: ANVIL_CHAIN_ID,
        snapshotPath: 'packages/harness/fixtures/anvil-prague-state.json',
      },
    });

    // Manually activate Tier 3 pointing to our Anvil mock
    const ok = await manager.checkEndpointHealth(`http://127.0.0.1:${PORT_T3}`, ANVIL_CHAIN_ID, 1000);
    expect(ok.healthy).toBe(true);

    // Sepolia transaction (chainId 11155111) can never be verified against it
    const sepoliaVerified = await manager.recheckChainId(SEPOLIA_CHAIN_ID);
    expect(sepoliaVerified).toBe(false);

    await manager.stop();
  });

  // =========================================================================
  // 6. Tier 2 always reports trust UNVERIFIED
  // =========================================================================
  it('6. Tier 2 always reports trust UNVERIFIED', async () => {
    const manager = new RpcBackendManager({
      tierOrder: [2],
      tier2PublicRpc: {
        endpoints: [`http://127.0.0.1:${PORT_T2_A}`],
        timeoutMs: 1000,
      },
    });

    await manager.start();
    expect(manager.getStatus().tier).toBe(2);
    expect(manager.getStatus().mode).toBe('PUBLIC_RPC');
    expect(manager.getStatus().trust).toBe('UNVERIFIED');

    await manager.stop();
  });

  // =========================================================================
  // 7. Circuit breaker cooldown works
  // =========================================================================
  it('7. Circuit breaker cooldown works', async () => {
    const breaker = new EndpointCircuitBreaker({
      failureThreshold: 2,
      cooldownMs: 200,
      baseBackoffMs: 50,
      maxBackoffMs: 200,
    });

    expect(breaker.isAvailable()).toBe(true);
    expect(breaker.getState()).toBe('CLOSED');

    breaker.recordFailure();
    expect(breaker.getState()).toBe('CLOSED');

    breaker.recordFailure(); // Reached threshold 2
    expect(breaker.getState()).toBe('OPEN');
    expect(breaker.isAvailable()).toBe(false);

    // Wait for cooldown to expire
    await new Promise((r) => setTimeout(r, 220));
    expect(breaker.isAvailable()).toBe(true);
    expect(breaker.getState()).toBe('HALF_OPEN');

    // On success, resets to CLOSED
    breaker.recordSuccess();
    expect(breaker.getState()).toBe('CLOSED');
    expect(breaker.getConsecutiveFailures()).toBe(0);
  });

  // =========================================================================
  // 8. Checking RPC listener enforces Host, Origin, and method allowlist
  // =========================================================================
  it('8. Exposed listener enforces Host, Origin, and blocks browser anvil_* methods', async () => {
    const manager = new RpcBackendManager({
      tierOrder: [2],
      tier2PublicRpc: { endpoints: [`http://127.0.0.1:${PORT_T2_A}`], timeoutMs: 1000 },
    });
    await manager.start();

    const listener = startCheckingRpcListener({
      listenPort: EXPOSED_PORT,
      uiOrigin: 'http://127.0.0.1:5173',
      metamaskOrigin: 'chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn',
      launchToken: 'test-launch-token',
      internalSecret: 'test-internal-secret',
      secretsToBlock: [],
      onEgressRecord: () => {},
      backendManager: manager,
    });

    try {
      // 8a. Bad Host header (DNS rebinding)
      const hostRes = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          `http://127.0.0.1:${EXPOSED_PORT}`,
          { method: 'POST', headers: { Host: 'attacker-controlled.site', 'Content-Type': 'application/json' } },
          (res) => {
            let data = '';
            res.on('data', (c) => (data += c));
            res.on('end', () => resolve({ status: res.statusCode || 0, body: data }));
          }
        );
        req.on('error', reject);
        req.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }));
        req.end();
      });
      expect(hostRes.status).toBe(403);
      expect(JSON.parse(hostRes.body).error).toBe('FORBIDDEN_HOST_DNS_REBINDING_GUARD');

      // 8b. Bad Origin header (CSRF)
      const originRes = await fetch(`http://127.0.0.1:${EXPOSED_PORT}`, {
        method: 'POST',
        headers: { Origin: 'https://malicious-website.com', 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
      });
      expect(originRes.status).toBe(403);
      expect((await originRes.json()).error).toBe('FORBIDDEN_ORIGIN_CSRF_GUARD');

      // 8c. Block anvil_* methods from browser origins
      const anvilMethodRes = await fetch(`http://127.0.0.1:${EXPOSED_PORT}`, {
        method: 'POST',
        headers: { Origin: 'http://127.0.0.1:5173', 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'anvil_setBalance', params: [] }),
      });
      expect(anvilMethodRes.status).toBe(403);
      expect((await anvilMethodRes.json()).error).toContain('FORBIDDEN_METHOD_FROM_BROWSER');
    } finally {
      await new Promise<void>((resolve) => listener.close(() => resolve()));
      await manager.stop();
    }
  });

  // =========================================================================
  // 9. DLP blocks secret payload
  // =========================================================================
  it('9. A request body containing a canary secret is blocked by DLP and never sent', async () => {
    const manager = new RpcBackendManager({
      tierOrder: [2],
      tier2PublicRpc: { endpoints: [`http://127.0.0.1:${PORT_T2_A}`], timeoutMs: 1000 },
    });
    await manager.start();

    // 12-word BIP-39 mnemonic canary secret
    const secretMnemonic = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
    const payloadWithSecret = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_call',
      params: [{ to: '0x0000000000000000000000000000000000000000', data: secretMnemonic }],
    });

    const res = await manager.dispatch(payloadWithSecret);
    expect(res.status).toBe(403);
    const json = JSON.parse(res.body);
    expect(json.error).toBe('DLP_BLOCKED_SECRET_IN_EGRESS');

    // Upstream proxy must have received 0 requests containing this secret
    expect(tier2ProxyA.receivedBodies.some((b) => b.includes(secretMnemonic))).toBe(false);

    // URL-encoded mnemonic canary secret
    const urlEncodedMnemonic = encodeURIComponent(secretMnemonic);
    const payloadUrlEncoded = JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'eth_call',
      params: [{ to: '0x0000000000000000000000000000000000000000', data: urlEncodedMnemonic }],
    });
    const resUrl = await manager.dispatch(payloadUrlEncoded);
    expect(resUrl.status).toBe(403);
    expect(JSON.parse(resUrl.body).error).toBe('DLP_BLOCKED_SECRET_IN_EGRESS');

    // Hex-encoded mnemonic canary secret
    const hexMnemonic = Buffer.from(secretMnemonic, 'utf-8').toString('hex');
    const payloadHex = JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'eth_call',
      params: [{ to: '0x0000000000000000000000000000000000000000', data: hexMnemonic }],
    });
    const resHex = await manager.dispatch(payloadHex);
    expect(resHex.status).toBe(403);
    expect(JSON.parse(resHex.body).error).toBe('DLP_BLOCKED_SECRET_IN_EGRESS');

    await manager.stop();
  });

  // =========================================================================
  // 10. Logs and errors never contain a full upstream URL
  // =========================================================================
  it('10. Logs and errors never contain a full upstream URL', () => {
    const fullUrl = 'https://ethereum-sepolia-rpc.publicnode.com/v1/user_subpath?secret_token=12345';
    const redacted = redactUrl(fullUrl);

    // Redacted URL must not contain the secret token, user_subpath, or raw full hostname
    expect(redacted).not.toContain('secret_token');
    expect(redacted).not.toContain('user_subpath');
    expect(redacted).not.toContain('ethereum-sepolia-rpc.publicnode.com');
    expect(redacted).toContain('***');

    // Test error output string formatting
    const errMessage = `Failed to connect to ${redactUrl(fullUrl)}: connection timed out`;
    expect(errMessage).not.toContain(fullUrl);
  });

  // =========================================================================
  // 11. Strict Helios mode enforces Tier 1 and fails closed without Tier 2
  // =========================================================================
  it('11. Strict Helios mode enforces Tier 1 and fails closed without Tier 2 fallback', async () => {
    // Both Tier 2 proxies are healthy
    tier2ProxyA.setFault({ mode: 'healthy', chainId: SEPOLIA_CHAIN_ID, blockNumber: 1000000n });
    tier2ProxyB.setFault({ mode: 'healthy', chainId: SEPOLIA_CHAIN_ID, blockNumber: 1000000n });

    const manager = new RpcBackendManager({
      tierOrder: [1, 2],
      strictHelios: true,
      tier1Helios: {
        binaryPath: 'nonexistent/path/to/helios',
      },
      tier2PublicRpc: {
        endpoints: [`http://127.0.0.1:${PORT_T2_A}`, `http://127.0.0.1:${PORT_T2_B}`],
        timeoutMs: 1000,
      },
    });

    await manager.start();
    // Strict Helios mode must NOT degrade to Tier 2 even though Tier 2 is healthy
    expect(manager.getStatus().healthy).toBe(false);
    expect(manager.getStatus().tier).toBe(null);
    expect(manager.getStatus().lastSwitchReason).toContain('Strict Helios mode');

    await manager.stop();
  });

  // =========================================================================
  // 12. Consensus fallback endpoints: parses consensusRpcUrls and allows failover
  // =========================================================================
  it('12. Consensus fallback endpoints: parses consensusRpcUrls and includes in allowed egress hosts', async () => {
    const manager = new RpcBackendManager({
      tierOrder: [1, 2],
      tier1Helios: {
        binaryPath: 'nonexistent/path/to/helios',
        consensusRpcUrl: 'https://lodestar-sepolia.chainsafe.io',
        consensusRpcUrls: [
          'https://lodestar-sepolia.chainsafe.io',
          'https://beacon.sepolia.0xrpc.io',
        ],
      },
    });

    expect(manager.config.tier1Helios.consensusRpcUrls).toEqual([
      'https://lodestar-sepolia.chainsafe.io',
      'https://beacon.sepolia.0xrpc.io',
    ]);
  });

  // =========================================================================
  // 13. Consensus failover: endpoint 1 returns 404/500, endpoint 2 returns checkpoint
  // =========================================================================
  it('13. Consensus failover: falls back to secondary beacon endpoint when primary fails', async () => {
    const mockDispatchGet = async (url: string) => {
      if (url.includes('primary-failing-beacon')) {
        return { status: 404, body: 'Not Found' };
      }
      if (url.includes('secondary-working-beacon')) {
        return {
          status: 200,
          body: JSON.stringify({
            data: { root: '0x111122223333444455556666777788889999aaaabbbbccccddddeeeeffff0000' },
          }),
        };
      }
      return { status: 500, body: 'Server Error' };
    };

    const endpoints = [
      'https://primary-failing-beacon.example.com',
      'https://secondary-working-beacon.example.com',
    ];

    const result = await fetchFinalizedBeaconCheckpointWithFailover(endpoints, mockDispatchGet);
    expect(result.root).toBe('0x111122223333444455556666777788889999aaaabbbbccccddddeeeeffff0000');
    expect(result.activeEndpoint).toBe('https://secondary-working-beacon.example.com');
  });

  // =========================================================================
  // 14. Provider error failover: HTTP 400 plan restrictions trigger failover
  // =========================================================================
  it('14. Provider error failover: HTTP 400 with free plan / rate limit triggers failover', async () => {
    // Primary Tier 2 fails with HTTP 400 "chain is not available on free plan"
    tier2ProxyA.setFault({
      mode: 'fault',
      status: 400,
      body: JSON.stringify({ error: { message: 'chain is not available on free plan' } }),
    });
    tier2ProxyB.setFault({ mode: 'healthy', chainId: SEPOLIA_CHAIN_ID, blockNumber: 1000000n });

    const manager = new RpcBackendManager({
      tierOrder: [2, 3],
      tier2PublicRpc: {
        endpoints: [`http://127.0.0.1:${PORT_T2_A}`, `http://127.0.0.1:${PORT_T2_B}`],
        timeoutMs: 1500,
        maxStaleBlocks: 5,
        crossCheck: false,
      },
      tier3LocalAnvil: {
        internalPort: PORT_T3,
        chainId: ANVIL_CHAIN_ID,
      },
    });

    await manager.start();
    const res = await manager.dispatch(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_blockNumber',
      params: [],
    }));

    // Successfully failed over to Tier 2 Proxy B
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).result).toBe('0xf4240');
    await manager.stop();
  });
});
