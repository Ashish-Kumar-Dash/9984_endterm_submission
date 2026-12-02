// The proposal bridge runs inside the app, and Node ends the process on an unhandled rejection. Before the fix, a sink
// whose status() threw, or a gateway process that died mid-request, took the whole app down.
import { connect } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { GATEWAY_TOKEN_HEADER, startProposalBridgeServer, type ProposalBridgeServer } from '../src/http-sink.ts';
import type { ProposalSink } from '../src/gateway.ts';

const REQUEST_ID = '00000000-0000-4000-8000-000000000000';

describe('proposal bridge: a failed request does not reject unhandled', () => {
  const unhandled = vi.fn();
  const status = vi.fn<ProposalSink['status']>();
  let bridge: ProposalBridgeServer;

  const askStatus = () =>
    fetch(`${bridge.url}/proposals/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [GATEWAY_TOKEN_HEADER]: bridge.token },
      body: JSON.stringify({ request_id: REQUEST_ID }),
    });

  beforeAll(async () => {
    process.on('unhandledRejection', unhandled);
    bridge = await startProposalBridgeServer({ sink: { submit: vi.fn(), status } as unknown as ProposalSink });
  });
  afterAll(async () => {
    process.off('unhandledRejection', unhandled);
    await bridge.close();
  });
  afterEach(() => expect(unhandled).not.toHaveBeenCalled());

  it('a sink that throws answers 500 and the bridge keeps serving', async () => {
    status.mockRejectedValueOnce(new Error('sink exploded'));
    const res = await askStatus();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'INTERNAL_ERROR' });
    status.mockResolvedValueOnce(null);
    expect((await askStatus()).status).toBe(404);
  });

  it('a caller that hangs up mid-body ends that request only', async () => {
    await new Promise<void>((resolve) => {
      const sock = connect(bridge.port, '127.0.0.1', () => {
        sock.write(
          `POST /proposals/status HTTP/1.1\r\nHost: 127.0.0.1:${bridge.port}\r\n${GATEWAY_TOKEN_HEADER}: ${bridge.token}\r\n` +
            'Content-Type: application/json\r\nContent-Length: 1000\r\n\r\n{"request_id"',
        );
        setTimeout(() => sock.destroy(), 50);
      });
      sock.on('close', () => resolve());
    });
    await new Promise((r) => setTimeout(r, 100));
    status.mockResolvedValueOnce(null);
    expect((await askStatus()).status).toBe(404);
  });
});
