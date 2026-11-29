// The gateway admits exact browser Origins only: the UI, MetaMask's extension and listed wallets (ACL_WALLET_ORIGINS).
// It used to admit every chrome-extension:// and moz-extension:// Origin, so any installed extension could use it
// and pass the wallet-route check (onExtensionRpc) as if it were the wallet.
import { request, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { newInternalSecret, startCheckingRpcListener, walletOriginsFromEnv, type RpcBackendManager } from '../src/index.ts';

const UI = 'http://127.0.0.1:5173';
const METAMASK = 'chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn';
const FIREFOX_WALLET = 'moz-extension://3f2b6c1e-9a4d-4e8b-b7c2-0d1e2f3a4b5c';
const OTHER_CHROME = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OTHER_FIREFOX = 'moz-extension://11111111-2222-3333-4444-555555555555';
const READ = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getBalance', params: ['0x' + '1'.repeat(40), 'latest'] });

function send(port: number, method: string, headers: Record<string, string>, body = '') {
  return new Promise<{ status: number; headers: IncomingHttpHeaders }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path: '/', headers: { 'content-length': String(Buffer.byteLength(body)), ...headers } }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('checking listener: exact wallet Origins', () => {
  let listener: Server;
  let port: number;
  const dispatch = vi.fn(async () => ({ status: 200, headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"result":"0x0"}' }));
  const onExtensionRpc = vi.fn();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

  beforeAll(async () => {
    const backendManager = {
      attachEgressRecorder: vi.fn(),
      dispatch,
      getStatus: vi.fn().mockReturnValue({ tier: 2, chainId: 11155111 }),
    } as unknown as RpcBackendManager;
    listener = startCheckingRpcListener({
      listenPort: 0,
      uiOrigin: UI,
      metamaskOrigin: METAMASK,
      walletOrigins: [FIREFOX_WALLET],
      launchToken: 'c'.repeat(64),
      internalSecret: newInternalSecret(),
      secretsToBlock: [],
      onEgressRecord: () => {},
      onExtensionRpc,
      backendManager,
    });
    await new Promise<void>((r) => (listener.listening ? r() : listener.once('listening', () => r())));
    port = (listener.address() as AddressInfo).port;
  });

  afterAll(async () => {
    warn.mockRestore();
    listener.closeAllConnections();
    await new Promise((r) => listener.close(r));
  });

  beforeEach(() => {
    dispatch.mockClear();
    onExtensionRpc.mockClear();
  });

  const post = (origin: string) => send(port, 'POST', { host: `127.0.0.1:${port}`, origin, 'content-type': 'application/json' }, READ);

  it('admits the UI, without reporting it as wallet traffic', async () => {
    expect((await post(UI)).status).toBe(200);
    expect(onExtensionRpc).not.toHaveBeenCalled();
  });

  it.each([METAMASK, FIREFOX_WALLET])('admits the listed wallet %s and reports its reads to the wallet-route check', async (origin) => {
    const res = await post(origin);
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe(origin);
    expect(onExtensionRpc).toHaveBeenCalledWith('eth_getBalance', expect.any(Array));
  });

  it.each([OTHER_CHROME, OTHER_FIREFOX])('refuses the unlisted extension %s before anything is forwarded', async (origin) => {
    const res = await post(origin);
    expect(res.status).toBe(403);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(dispatch).not.toHaveBeenCalled();
    expect(onExtensionRpc).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ACL_WALLET_ORIGINS'));
  });

  it('refuses a CORS preflight from an unlisted extension', async () => {
    const res = await send(port, 'OPTIONS', { host: `127.0.0.1:${port}`, origin: OTHER_CHROME });
    expect(res.status).toBe(403);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('refuses a look-alike of the MetaMask Origin', async () => {
    expect((await post(METAMASK + 'x')).status).toBe(403);
    expect((await post(METAMASK.toUpperCase())).status).toBe(403);
  });
});

describe('walletOriginsFromEnv', () => {
  it('takes extension Origins only, trimmed and without a trailing slash', () => {
    const env = { ACL_WALLET_ORIGINS: ` ${FIREFOX_WALLET}/ , ${OTHER_CHROME},http://evil.example,chrome-extension://short,,null` };
    expect(walletOriginsFromEnv(env)).toEqual({
      origins: [FIREFOX_WALLET, OTHER_CHROME],
      rejected: ['http://evil.example', 'chrome-extension://short', 'null'],
    });
  });

  it('is empty when unset', () => {
    expect(walletOriginsFromEnv({})).toEqual({ origins: [], rejected: [] });
  });
});
