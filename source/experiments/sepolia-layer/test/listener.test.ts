import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  startCheckingListener,
  resolveAllowedOrigins,
  DEFAULT_EXTENSION_ORIGINS,
  type CheckingListenerConfig,
} from '../src/listener.ts';

describe('Checking RPC Listener & Local Surface Hardening (listener.ts)', () => {
  let mockInternalServer: http.Server;
  let internalPort: number;

  let listenerServer: http.Server;
  let listenerPort: number;
  let listenerUrl: string;

  const UI_ORIGIN = 'http://127.0.0.1:5173';
  const CHROME_METAMASK_ORIGIN = 'chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn';
  const FIREFOX_METAMASK_ORIGIN = 'moz-extension://custom-firefox-uuid';

  beforeAll(async () => {
    // 1. Create mock internal backend service (emulates internal Helios or Anvil node)
    await new Promise<void>((resolve) => {
      mockInternalServer = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id ?? 1,
              result: '0xmock_result',
            })
          );
        });
      });

      mockInternalServer.listen(0, '127.0.0.1', () => {
        internalPort = (mockInternalServer.address() as AddressInfo).port;
        resolve();
      });
    });

    // 2. Start checking listener proxying to internalPort
    const config: CheckingListenerConfig = {
      listenPort: 0, // dynamic port
      internalPort,
      uiOrigin: UI_ORIGIN,
      extensionOrigins: {
        chrome: CHROME_METAMASK_ORIGIN,
        firefox: FIREFOX_METAMASK_ORIGIN,
      },
    };

    listenerServer = await startCheckingListener(config);
    listenerPort = (listenerServer.address() as AddressInfo).port;
    listenerUrl = `http://127.0.0.1:${listenerPort}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => listenerServer.close(() => resolve()));
    await new Promise<void>((resolve) => mockInternalServer.close(() => resolve()));
  });

  it('rejects DNS rebinding Host header with 403 and NO CORS headers', async () => {
    const res = await new Promise<{
      status: number;
      headers: http.IncomingHttpHeaders;
      body: string;
    }>((resolve, reject) => {
      const req = http.request(
        `http://127.0.0.1:${listenerPort}`,
        {
          method: 'POST',
          headers: {
            host: 'evil-rebinding-attacker.com',
            'content-type': 'application/json',
          },
        },
        (resp) => {
          let data = '';
          resp.on('data', (c) => (data += c));
          resp.on('end', () =>
            resolve({
              status: resp.statusCode || 0,
              headers: resp.headers,
              body: data,
            })
          );
        }
      );
      req.on('error', reject);
      req.write(
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] })
      );
      req.end();
    });

    expect(res.status).toBe(403);
    // Explicit rule: no CORS headers on denial
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    const data = JSON.parse(res.body);
    expect(data.error).toBe('FORBIDDEN_HOST_DNS_REBINDING');
  });

  it('rejects unknown Origin with 403 and NO CORS headers', async () => {
    const res = await fetch(listenerUrl, {
      method: 'POST',
      headers: {
        host: `127.0.0.1:${listenerPort}`,
        origin: 'http://malicious-website.example.com',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
    });

    expect(res.status).toBe(403);
    // Explicit rule: no CORS headers on denial
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    const data = await res.json();
    expect(data.error).toBe('FORBIDDEN_ORIGIN_CSRF');
  });

  it('allows authorized UI Origin and reflects CORS header on success', async () => {
    const res = await fetch(listenerUrl, {
      method: 'POST',
      headers: {
        host: `127.0.0.1:${listenerPort}`,
        origin: UI_ORIGIN,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe(UI_ORIGIN);
    const data = await res.json();
    expect(data.result).toBe('0xmock_result');
  });

  it('allows authorized Chrome and Firefox MetaMask extension origins', async () => {
    // Chrome extension
    const resChrome = await fetch(listenerUrl, {
      method: 'POST',
      headers: {
        host: `127.0.0.1:${listenerPort}`,
        origin: CHROME_METAMASK_ORIGIN,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
    });
    expect(resChrome.status).toBe(200);
    expect(resChrome.headers.get('access-control-allow-origin')).toBe(CHROME_METAMASK_ORIGIN);

    // Firefox extension
    const resFirefox = await fetch(listenerUrl, {
      method: 'POST',
      headers: {
        host: `127.0.0.1:${listenerPort}`,
        origin: FIREFOX_METAMASK_ORIGIN,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'eth_blockNumber', params: [] }),
    });
    expect(resFirefox.status).toBe(200);
    expect(resFirefox.headers.get('access-control-allow-origin')).toBe(FIREFOX_METAMASK_ORIGIN);
  });

  it('rejects anvil_*, evm_*, debug_* methods for browser origins with 403 and NO CORS headers', async () => {
    // anvil_* method from UI origin
    const resAnvil = await fetch(listenerUrl, {
      method: 'POST',
      headers: {
        host: `127.0.0.1:${listenerPort}`,
        origin: UI_ORIGIN,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'anvil_setBalance', params: [] }),
    });

    expect(resAnvil.status).toBe(403);
    expect(resAnvil.headers.get('access-control-allow-origin')).toBeNull();
    const dataAnvil = await resAnvil.json();
    expect(dataAnvil.error).toBe('FORBIDDEN_METHOD_FROM_BROWSER');

    // evm_* method from Chrome extension origin
    const resEvm = await fetch(listenerUrl, {
      method: 'POST',
      headers: {
        host: `127.0.0.1:${listenerPort}`,
        origin: CHROME_METAMASK_ORIGIN,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'evm_mine', params: [] }),
    });
    expect(resEvm.status).toBe(403);
    expect(resEvm.headers.get('access-control-allow-origin')).toBeNull();

    // debug_* method from Firefox extension origin
    const resDebug = await fetch(listenerUrl, {
      method: 'POST',
      headers: {
        host: `127.0.0.1:${listenerPort}`,
        origin: FIREFOX_METAMASK_ORIGIN,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'debug_traceTransaction', params: [] }),
    });
    expect(resDebug.status).toBe(403);
    expect(resDebug.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('allows anvil_*, evm_*, debug_* methods for orchestrator (no Origin header)', async () => {
    const resOrchestrator = await fetch(listenerUrl, {
      method: 'POST',
      headers: {
        host: `127.0.0.1:${listenerPort}`,
        // NO Origin header (simulating local orchestrator CLI / process)
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'anvil_setBalance', params: [] }),
    });

    expect(resOrchestrator.status).toBe(200);
    const data = await resOrchestrator.json();
    expect(data.result).toBe('0xmock_result');
  });

  it('handles CORS OPTIONS preflight: 204 for allowed origin, 403 with no CORS headers for unknown origin', async () => {
    // Preflight for allowed UI origin
    const resAllowed = await fetch(listenerUrl, {
      method: 'OPTIONS',
      headers: {
        host: `127.0.0.1:${listenerPort}`,
        origin: UI_ORIGIN,
      },
    });
    expect(resAllowed.status).toBe(204);
    expect(resAllowed.headers.get('access-control-allow-origin')).toBe(UI_ORIGIN);

    // Preflight for unknown origin
    const resUnknown = await fetch(listenerUrl, {
      method: 'OPTIONS',
      headers: {
        host: `127.0.0.1:${listenerPort}`,
        origin: 'http://unauthorized.com',
      },
    });
    expect(resUnknown.status).toBe(403);
    expect(resUnknown.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('enforces launchToken in constant time for no-Origin requests (missing, unequal length, wrong, and valid)', async () => {
    const token = 'secret-launch-token-1234';
    const authedServer = await startCheckingListener({
      listenPort: 0,
      internalPort,
      uiOrigin: UI_ORIGIN,
      launchToken: token,
    });
    const authedPort = (authedServer.address() as AddressInfo).port;
    const authedUrl = `http://127.0.0.1:${authedPort}`;

    try {
      const post = (headers: Record<string, string>) =>
        fetch(authedUrl, {
          method: 'POST',
          headers: { host: `127.0.0.1:${authedPort}`, 'content-type': 'application/json', ...headers },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
        });

      expect((await post({})).status).toBe(403);
      expect((await post({ 'x-ef-token': 'short' })).status).toBe(403);
      expect((await post({ 'x-ef-token': 'secret-launch-token-9999' })).status).toBe(403);
      expect((await post({ 'x-ef-token': token })).status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => authedServer.close(() => resolve()));
    }
  });
});
