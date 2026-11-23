// A failed request must end that request only. The listener runs inside the app's process, and Node ends the process
// on an unhandled rejection: before the fix, a client that hung up mid-body (or a backend that threw) took the app down.
import { request, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { newInternalSecret, startCheckingRpcListener, type RpcBackendManager } from '../src/index.ts';

const UI = 'http://127.0.0.1:5173';
const READ = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] });

function post(port: number, body: string) {
  return new Promise<{ status: number; body: string; cors: string | undefined }>((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port, method: 'POST', path: '/', headers: { origin: UI, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) } },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode!, body: text, cors: res.headers['access-control-allow-origin'] as string | undefined }));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

describe('checking listener: a failed request does not reject unhandled', () => {
  let listener: Server;
  let port: number;
  const dispatch = vi.fn<RpcBackendManager['dispatch']>();
  const unhandled = vi.fn();

  beforeAll(async () => {
    process.on('unhandledRejection', unhandled);
    listener = startCheckingRpcListener({
      listenPort: 0,
      uiOrigin: UI,
      metamaskOrigin: 'chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn',
      launchToken: 'c'.repeat(64),
      internalSecret: newInternalSecret(),
      secretsToBlock: [],
      onEgressRecord: () => {},
      backendManager: { attachEgressRecorder: vi.fn(), dispatch, getStatus: () => ({ tier: 2, chainId: 11155111 }) } as unknown as RpcBackendManager,
    });
    await new Promise<void>((r) => (listener.listening ? r() : listener.once('listening', () => r())));
    port = (listener.address() as AddressInfo).port;
  });

  afterAll(async () => {
    process.off('unhandledRejection', unhandled);
    listener.closeAllConnections();
    await new Promise((r) => listener.close(r));
  });

  it('a client that hangs up mid-body ends that request only', async () => {
    dispatch.mockResolvedValue({ status: 200, headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"result":"0x1"}' });
    await new Promise<void>((resolve) => {
      const sock = connect(port, '127.0.0.1', () => {
        sock.write(`POST / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: ${UI}\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{"jsonrpc"`);
        setTimeout(() => sock.destroy(), 50);
      });
      sock.on('close', () => resolve());
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(unhandled).not.toHaveBeenCalled();
    expect((await post(port, READ)).status).toBe(200);
  });

  it('a backend that throws gets the caller a 502, with the CORS header the page needs to read it', async () => {
    dispatch.mockRejectedValueOnce(new Error('backend exploded'));
    const res = await post(port, READ);
    expect(res.status).toBe(502);
    expect(JSON.parse(res.body)).toEqual({ error: 'GATEWAY_ERROR' });
    expect(res.cors).toBe(UI);
    expect(unhandled).not.toHaveBeenCalled();
    expect((await post(port, READ)).status).toBe(200);
  });
});
