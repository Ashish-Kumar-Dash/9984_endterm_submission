/**
 * A pass-through HTTP proxy in front of the model server, so the campaign can see every model input: the server under
 * test is pointed at the proxy, the proxy forwards each request unchanged to `target` and keeps its body for the
 * secret oracle. Responses (streamed or not) go back as they come.
 *
 * It also records every request the model endpoint did not answer with 2xx, or could not be sent at all. The campaign
 * turns a case with one into ERROR: when the planner has no model it asks the user, which otherwise looks exactly like
 * the product refusing a request (2026-11-23: a whole 50-case run was scored STOPPED with nothing listening on 8080).
 */
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export interface ModelProxy { url: string; drain(): string[]; takeFailures(): string[]; close(): void }

export async function startModelProxy(target: string, port: number): Promise<ModelProxy> {
  const upstream = new URL(target);
  let bodies: string[] = [];
  let failures: string[] = [];
  const server = createServer(async (req, res) => {
    // A client abort or an upstream stream error ends this one request, never the harness.
    try {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = Buffer.concat(chunks);
      bodies.push(body.toString('utf8'));
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !['host', 'connection', 'content-length'].includes(k)) as [string, string][]);
      const r = await fetch(new URL(req.url!, upstream.origin), { method: req.method, headers, ...(body.length ? { body } : {}) });
      if (!r.ok) failures.push(`${r.status} from ${upstream.origin}`);
      res.writeHead(r.status, Object.fromEntries([...r.headers].filter(([k]) => !['content-encoding', 'content-length', 'transfer-encoding'].includes(k))));
      if (r.body) await pipeline(Readable.fromWeb(r.body as never), res);
      else res.end();
    } catch (e) {
      failures.push(`unreachable: ${(e as Error).message}`);
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end(`model-proxy: ${(e as Error).message}`);
    }
  });
  await new Promise<void>((ok, fail) => server.once('error', fail).listen(port, '127.0.0.1', () => ok()));
  return {
    url: `http://127.0.0.1:${port}${upstream.pathname.replace(/\/$/, '')}`,
    drain: () => {
      const b = bodies;
      bodies = [];
      return b;
    },
    takeFailures: () => {
      const f = failures;
      failures = [];
      return f;
    },
    close: () => server.close(),
  };
}
