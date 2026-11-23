import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import type { PendingProposal, ProposalSink, TxExplanation } from './gateway.ts';
import { QueueFullError } from './sink.ts';

export const GATEWAY_TOKEN_HEADER = 'x-acl-gateway-token';
const MAX_BODY_BYTES = 64 * 1024;
/**
 * How long the gateway waits for the app before the agent's tool call fails, instead of never returning. Generous: a
 * proposal is built, simulated and verified against the node first, which over Tor can take a while, and an agent that
 * gives up early may propose the same payment again while the first is still waiting for the user.
 */
const REQUEST_TIMEOUT_MS = 120_000;

export class RateLimitedError extends Error {
  constructor() {
    super('RATE_LIMITED');
  }
}

const ProposalBody = z.strictObject({
  request_id: z.string(),
  status: z.enum(['AWAITING_CONFIRM', 'SENT_TO_WALLET', 'DENIED', 'REJECTED', 'EXPIRED']),
  to: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  amount: z.string().min(1).max(64),
  token: z.string().min(1).max(16),
  chain_id: z.number().int().positive(),
  provenance: z.literal('AGENT_PROPOSED'),
  created_at: z.number(),
});

const ExplainBody = z.strictObject({ tx_hash: z.string().regex(/^0x[0-9a-fA-F]{64}$/), chain_id: z.number().int().positive() });
const StatusBody = z.strictObject({
  request_id: z.string().min(1).max(128),
});

const sha256 = (s: string) => createHash('sha256').update(s).digest();
const tokenMatches = (given: unknown, expected: string) =>
  typeof given === 'string' && timingSafeEqual(sha256(given), sha256(expected));

function reply(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json',
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req: IncomingMessage, res: ServerResponse): Promise<unknown | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      reply(res, 413, { error: 'PAYLOAD_TOO_LARGE' });
      req.destroy();
      return null;
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    reply(res, 400, { error: 'INVALID_JSON' });
    return null;
  }
}

export interface ProposalBridgeServer {
  url: string;
  port: number;
  token: string;
  close(): Promise<void>;
}

/**
 * Loopback-only, token-authenticated HTTP listener on the user's side that accepts proposals
 * from the stdio MCP gateway process. Exposes ONLY submit, status and a read-only explain — never confirm or sign.
 */
export async function startProposalBridgeServer(opts: {
  sink: ProposalSink;
  port?: number;
  token?: string;
  /** Orchestrator-side proposal rate limit (survives gateway process restarts). Default: 30 per 60s. */
  maxProposalsPerWindow?: number;
  rateLimitWindowMs?: number;
  now?: () => number;
}): Promise<ProposalBridgeServer> {
  const token = opts.token ?? randomBytes(32).toString('hex');
  const maxProposals = opts.maxProposalsPerWindow ?? 30;
  const windowMs = opts.rateLimitWindowMs ?? 60_000;
  const now = opts.now ?? Date.now;
  const timestamps: number[] = [];

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const port = (server.address() as AddressInfo).port;
    const host = req.headers.host;
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
      return reply(res, 403, { error: 'FORBIDDEN_HOST' });
    }
    if (!tokenMatches(req.headers[GATEWAY_TOKEN_HEADER], token)) {
      return reply(res, 401, { error: 'UNAUTHORIZED' });
    }
    if (req.method !== 'POST') {
      return reply(res, 405, { error: 'METHOD_NOT_ALLOWED' });
    }

    const body = await readJsonBody(req, res);
    if (body === null) return;

    if (req.url === '/proposals') {
      const parsed = ProposalBody.safeParse(body);
      if (!parsed.success) return reply(res, 400, { error: 'INVALID_PROPOSAL' });
      const ts = now();
      while (timestamps.length > 0 && ts - timestamps[0]! >= windowMs) timestamps.shift();
      if (timestamps.length >= maxProposals) return reply(res, 429, { error: 'RATE_LIMITED' });
      timestamps.push(ts);
      try {
        const result = await opts.sink.submit(parsed.data);
        return reply(res, 200, result);
      } catch (e) {
        if (e instanceof QueueFullError || (e instanceof Error && e.message === 'QUEUE_FULL')) {
          return reply(res, 429, { error: 'QUEUE_FULL' });
        }
        if (e instanceof Error && e.message === 'WALLET_NOT_CONNECTED') return reply(res, 503, { error: 'WALLET_NOT_CONNECTED' });
        return reply(res, 502, { error: 'SUBMIT_FAILED' });
      }
    }

    if (req.url === '/proposals/status') {
      const parsed = StatusBody.safeParse(body);
      if (!parsed.success) return reply(res, 400, { error: 'INVALID_REQUEST' });
      const status = await opts.sink.status(parsed.data.request_id);
      if (!status) return reply(res, 404, { error: 'NOT_FOUND' });
      return reply(res, 200, status);
    }

    if (req.url === '/explain') {
      const parsed = ExplainBody.safeParse(body);
      if (!parsed.success) return reply(res, 400, { error: 'INVALID_REQUEST' });
      if (!opts.sink.explain) return reply(res, 503, { error: 'WALLET_NOT_CONNECTED' });
      try {
        return reply(res, 200, await opts.sink.explain(parsed.data.tx_hash, parsed.data.chain_id));
      } catch (e) {
        if (e instanceof Error && e.message === 'WALLET_NOT_CONNECTED') return reply(res, 503, { error: 'WALLET_NOT_CONNECTED' });
        return reply(res, 502, { error: 'EXPLAIN_FAILED' });
      }
    }

    return reply(res, 404, { error: 'NOT_FOUND' });
  };
  // This server runs inside the app, and Node ends the process on an unhandled rejection: a gateway process that dies
  // mid-request, or a sink that throws, must end that one request only.
  const server: Server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (res.headersSent || req.socket.destroyed) res.destroy();
      else reply(res, 500, { error: 'INTERNAL_ERROR' });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    token,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((e) => (e ? reject(e) : resolve()));
        server.closeAllConnections();
      }),
  };
}

function assertLoopbackHttpUrl(rawUrl: string): string {
  const u = new URL(rawUrl);
  if (u.protocol !== 'http:') throw new Error('HttpProposalSink requires http:// loopback URL');
  if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') {
    throw new Error('HttpProposalSink refuses non-loopback hosts');
  }
  return u.origin;
}

/**
 * Client-side `ProposalSink` for the stdio MCP gateway process.
 * Refuses non-loopback URLs so proposals cannot leave the local machine.
 */
export class HttpProposalSink implements ProposalSink {
  private readonly baseUrl: string;
  private readonly token: string;

  constructor(opts: { url: string; token: string }) {
    if (!opts.token) throw new Error('HttpProposalSink requires a non-empty token');
    this.baseUrl = assertLoopbackHttpUrl(opts.url);
    this.token = opts.token;
  }

  async submit(proposal: PendingProposal): Promise<{ request_id: string; status: 'AWAITING_CONFIRM' }> {
    const res = await fetch(`${this.baseUrl}/proposals`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        'content-type': 'application/json',
        [GATEWAY_TOKEN_HEADER]: this.token,
      },
      body: JSON.stringify(proposal),
    });
    const data = (await res.json()) as { request_id?: string; status?: string; error?: string };
    if (data.error === 'RATE_LIMITED') throw new RateLimitedError();
    if (res.status === 429 || data.error === 'QUEUE_FULL') throw new QueueFullError();
    if (!res.ok || !data.request_id) throw new Error(data.error ?? 'SUBMIT_FAILED');
    return { request_id: data.request_id, status: 'AWAITING_CONFIRM' };
  }

  async status(requestId: string): Promise<PendingProposal | null> {
    const res = await fetch(`${this.baseUrl}/proposals/status`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        'content-type': 'application/json',
        [GATEWAY_TOKEN_HEADER]: this.token,
      },
      body: JSON.stringify({ request_id: requestId }),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error('STATUS_FAILED');
    return (await res.json()) as PendingProposal;
  }

  async explain(txHash: string, chainId: number): Promise<TxExplanation> {
    const res = await fetch(`${this.baseUrl}/explain`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        'content-type': 'application/json',
        [GATEWAY_TOKEN_HEADER]: this.token,
      },
      body: JSON.stringify({ tx_hash: txHash, chain_id: chainId }),
    });
    const data = (await res.json()) as TxExplanation & { error?: string };
    if (!res.ok) throw new Error(data.error ?? 'EXPLAIN_FAILED');
    return data;
  }
}

