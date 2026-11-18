import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ALLOWED_RPC_METHODS,
  ANVIL_CHAIN_ID,
  ANVIL_ONLY_RPC_METHODS,
  LAUNCH_TOKEN_HEADER,
  SEPOLIA_CHAIN_ID,
  isLocalTier,
  newInternalSecret,
  startCheckingRpcListener,
  type RpcBackendManager,
} from '../src/index.ts';

function send(port: number, headers: Record<string, string>, body: string) {
  return new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/',
        headers: { 'content-length': String(Buffer.byteLength(body)), ...headers },
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: data }));
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

const listening = (s: Server) =>
  new Promise<number>((r) =>
    s.listening
      ? r((s.address() as AddressInfo).port)
      : s.once('listening', () => r((s.address() as AddressInfo).port))
  );

const closeServer = (s: Server) =>
  new Promise((r) => {
    s.closeAllConnections();
    s.close(r);
  });

describe('Step 1: Default-Deny Method Allowlist in Checking Listener', () => {
  const SECRET = newInternalSecret();
  const TOKEN = 'b'.repeat(64);
  const UI_ORIGIN = 'http://127.0.0.1:5173';
  const EXTENSION_ORIGIN = 'chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn';

  let listener: Server;
  let port: number;
  let dispatchSpy: ReturnType<typeof vi.fn>;
  let mockBackendManager: RpcBackendManager;

  beforeAll(async () => {
    dispatchSpy = vi.fn().mockImplementation(async (bodyStr: string) => {
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0xmock_success' }),
      };
    });

    mockBackendManager = {
      attachEgressRecorder: vi.fn(),
      dispatch: dispatchSpy,
      getStatus: vi.fn().mockReturnValue({ tier: 3, mode: 'LOCAL_ANVIL', trust: 'VERIFIED' }),
    } as unknown as RpcBackendManager;

    listener = startCheckingRpcListener({
      listenPort: 0,
      uiOrigin: UI_ORIGIN,
      metamaskOrigin: EXTENSION_ORIGIN,
      launchToken: TOKEN,
      internalSecret: SECRET,
      secretsToBlock: [],
      onEgressRecord: () => {},
      backendManager: mockBackendManager,
    });
    port = await listening(listener);
  });

  afterAll(async () => {
    await closeServer(listener);
  });

  beforeEach(() => {
    dispatchSpy.mockClear();
  });

  const hostHeader = () => `127.0.0.1:${port}`;

  it('(i) each allowed method passes through the checking listener', async () => {
    for (const method of ALLOWED_RPC_METHODS) {
      dispatchSpy.mockClear();
      const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: [] });
      const res = await send(
        port,
        { host: hostHeader(), 'content-type': 'application/json', [LAUNCH_TOKEN_HEADER]: TOKEN },
        body
      );
      expect(res.status).toBe(200);
      expect(dispatchSpy).toHaveBeenCalledTimes(1);
    }
  });

  it('(ii) a token-holding caller with no Origin is rejected for forbidden and unknown methods', async () => {
    const forbiddenMethods = [
      'anvil_setBalance',
      'debug_traceCall',
      'wallet_addEthereumChain',
      'eth_accounts',
      'eth_sign',
      'unknown_method_xyz',
      'eth_getBlockByHash', // not in allowlist
    ];

    for (const method of forbiddenMethods) {
      dispatchSpy.mockClear();
      const body = JSON.stringify({ jsonrpc: '2.0', id: 42, method, params: [] });
      const res = await send(
        port,
        { host: hostHeader(), 'content-type': 'application/json', [LAUNCH_TOKEN_HEADER]: TOKEN },
        body
      );
      expect(res.status).toBe(403);
      const parsed = JSON.parse(res.body);
      expect(parsed.jsonrpc).toBe('2.0');
      expect(parsed.id).toBe(42);
      expect(parsed.error).toBeDefined();
      // Does not leak the method list in error message
      expect(JSON.stringify(parsed)).not.toContain('ALLOWED_RPC_METHODS');
      expect(JSON.stringify(parsed)).not.toContain('eth_chainId');
      expect(dispatchSpy).not.toHaveBeenCalled();
    }

    // eth_simulateV1 is allowed per allowlist:
    if (ALLOWED_RPC_METHODS.has('eth_simulateV1')) {
      dispatchSpy.mockClear();
      const simBody = JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'eth_simulateV1', params: [] });
      const simRes = await send(
        port,
        { host: hostHeader(), 'content-type': 'application/json', [LAUNCH_TOKEN_HEADER]: TOKEN },
        simBody
      );
      expect(simRes.status).toBe(200);
      expect(dispatchSpy).toHaveBeenCalledTimes(1);
    }
  });

  it('(iii) a batch with one forbidden item is fully rejected', async () => {
    const batchWithForbidden = [
      { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] },
      { jsonrpc: '2.0', id: 2, method: 'debug_traceCall', params: [] },
    ];
    const res = await send(
      port,
      { host: hostHeader(), 'content-type': 'application/json', [LAUNCH_TOKEN_HEADER]: TOKEN },
      JSON.stringify(batchWithForbidden)
    );
    expect(res.status).toBe(403);
    const parsed = JSON.parse(res.body);
    expect(parsed.error).toBeDefined();
    expect(dispatchSpy).not.toHaveBeenCalled();
  });

  it('rejects an empty batch with 403', async () => {
    const res = await send(
      port,
      { host: hostHeader(), 'content-type': 'application/json', [LAUNCH_TOKEN_HEADER]: TOKEN },
      JSON.stringify([])
    );
    expect(res.status).toBe(403);
    expect(dispatchSpy).not.toHaveBeenCalled();
  });

  it('rejects non-string or missing methods with 403', async () => {
    const invalidMethods = [
      { jsonrpc: '2.0', id: 1, params: [] }, // missing method
      { jsonrpc: '2.0', id: 2, method: 12345, params: [] }, // number method
      { jsonrpc: '2.0', id: 3, method: null, params: [] }, // null method
      { jsonrpc: '2.0', id: 4, method: {}, params: [] }, // object method
    ];

    for (const item of invalidMethods) {
      dispatchSpy.mockClear();
      const res = await send(
        port,
        { host: hostHeader(), 'content-type': 'application/json', [LAUNCH_TOKEN_HEADER]: TOKEN },
        JSON.stringify(item)
      );
      expect(res.status).toBe(403);
      expect(dispatchSpy).not.toHaveBeenCalled();
    }
  });

  it('(iv) nothing reaches the backendManager when rejected (spy on dispatch)', async () => {
    dispatchSpy.mockClear();
    const res = await send(
      port,
      { host: hostHeader(), 'content-type': 'application/json', [LAUNCH_TOKEN_HEADER]: TOKEN },
      JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'anvil_mine', params: [] })
    );
    expect(res.status).toBe(403);
    expect(dispatchSpy).toHaveBeenCalledTimes(0);
  });
});

describe('Phase 1c: Anvil-only RPC methods allowlist', () => {
  const SECRET = newInternalSecret();
  const TOKEN = 'c'.repeat(64);
  const UI_ORIGIN = 'http://127.0.0.1:5173';
  const EXTENSION_ORIGIN = 'chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn';

  it('allows ANVIL_ONLY_RPC_METHODS without Origin ONLY when Anvil tier is active on chain 31337, and rejects browser Origins', async () => {
    const dispatchSpy = vi.fn().mockResolvedValue({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x1' }),
    });
    const anvilManager = {
      attachEgressRecorder: vi.fn(),
      dispatch: dispatchSpy,
      getActiveTier: () => 3,
      getStatus: () => ({ tier: 3, mode: 'LOCAL_MODE', trust: 'LOCAL', urlRedacted: '127.0.0.1:8545', healthy: true, chainId: ANVIL_CHAIN_ID }),
    } as unknown as RpcBackendManager;

    const listener = startCheckingRpcListener({
      listenPort: 0,
      uiOrigin: UI_ORIGIN,
      metamaskOrigin: EXTENSION_ORIGIN,
      launchToken: TOKEN,
      internalSecret: SECRET,
      secretsToBlock: [],
      onEgressRecord: () => {},
      backendManager: anvilManager,
      allowAnvilMethods: true,
    });
    const port = await listening(listener);
    const hostHeader = `127.0.0.1:${port}`;

    try {
      for (const method of ANVIL_ONLY_RPC_METHODS) {
        dispatchSpy.mockClear();
        const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: [] });

        // Token-holding server caller (no Origin): permitted in Anvil mode
        const serverRes = await send(
          port,
          { host: hostHeader, 'content-type': 'application/json', [LAUNCH_TOKEN_HEADER]: TOKEN },
          body
        );
        expect(serverRes.status).toBe(200);
        expect(dispatchSpy).toHaveBeenCalledTimes(1);

        // Browser Origin (UI or MetaMask extension): rejected even in Anvil mode
        for (const origin of [UI_ORIGIN, EXTENSION_ORIGIN]) {
          dispatchSpy.mockClear();
          const browserRes = await send(
            port,
            { host: hostHeader, origin, 'content-type': 'application/json' },
            body
          );
          expect(browserRes.status).toBe(403);
          expect(JSON.parse(browserRes.body).error).toContain('FORBIDDEN_METHOD_FROM_BROWSER');
          expect(dispatchSpy).not.toHaveBeenCalled();
        }
      }

      // Methods outside both allowlists remain denied in Anvil mode
      for (const forbidden of ['debug_traceCall', 'wallet_addEthereumChain', 'eth_sign']) {
        dispatchSpy.mockClear();
        const res = await send(
          port,
          { host: hostHeader, 'content-type': 'application/json', [LAUNCH_TOKEN_HEADER]: TOKEN },
          JSON.stringify({ jsonrpc: '2.0', id: 1, method: forbidden, params: [] })
        );
        expect(res.status).toBe(403);
        expect(dispatchSpy).not.toHaveBeenCalled();
      }
    } finally {
      await closeServer(listener);
    }
  });

  it('rejects all ANVIL_ONLY_RPC_METHODS on Sepolia even for a token-holding caller without Origin', async () => {
    const dispatchSpy = vi.fn().mockResolvedValue({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x1' }),
    });
    const sepoliaManager = {
      attachEgressRecorder: vi.fn(),
      dispatch: dispatchSpy,
      getActiveTier: () => 2,
      getStatus: () => ({ tier: 2, mode: 'PUBLIC_RPC', trust: 'UNVERIFIED', urlRedacted: 'https://eth***', healthy: true, chainId: SEPOLIA_CHAIN_ID }),
    } as unknown as RpcBackendManager;

    const listener = startCheckingRpcListener({
      listenPort: 0,
      uiOrigin: UI_ORIGIN,
      metamaskOrigin: EXTENSION_ORIGIN,
      launchToken: TOKEN,
      internalSecret: SECRET,
      secretsToBlock: [],
      onEgressRecord: () => {},
      backendManager: sepoliaManager,
      allowAnvilMethods: false,
    });
    const port = await listening(listener);
    const hostHeader = `127.0.0.1:${port}`;

    try {
      for (const method of ANVIL_ONLY_RPC_METHODS) {
        dispatchSpy.mockClear();
        const res = await send(
          port,
          { host: hostHeader, 'content-type': 'application/json', [LAUNCH_TOKEN_HEADER]: TOKEN },
          JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: [] })
        );
        expect(res.status).toBe(403);
        expect(dispatchSpy).not.toHaveBeenCalled();
      }

      // Standard methods still work on Sepolia and Sepolia allowlist was not widened
      for (const method of ANVIL_ONLY_RPC_METHODS) {
        expect(ALLOWED_RPC_METHODS.has(method)).toBe(false);
      }
    } finally {
      await closeServer(listener);
    }
  });
});

describe('Phase 2a: isLocalTier classification (Helios vs local Anvil)', () => {
  it('classifies Helios (Tier 1) and public RPC (Tier 2) as NON-local, and local Anvil (Tier 3) as local', () => {
    expect(isLocalTier(1)).toBe(false);
    expect(isLocalTier(2)).toBe(false);
    expect(isLocalTier(3)).toBe(true);
    expect(isLocalTier(null)).toBe(false);
    expect(isLocalTier(undefined)).toBe(false);
  });
});
