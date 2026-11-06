/**
 * Sandbox child entry (architecture_v2 §5.2b, I-A5). Started by sandbox.ts with:
 *   --permission --allow-fs-read=<repo>   (no fs writes, no child processes, no workers, no native addons)
 *   --max-old-space-size=<cap>            (memory cap)
 *   --disallow-code-generation-from-strings  (eval / new Function throw)
 * and killed by the parent on a wall-clock timeout. Node 24's permission model does not cover the network,
 * so outbound connections are disabled here in code before any parser is loaded.
 */
import dns from 'node:dns';
import net from 'node:net';

const denied = () => {
  throw new Error('network access is disabled in the document sandbox');
};
globalThis.fetch = denied as unknown as typeof fetch;
net.Socket.prototype.connect = denied as unknown as typeof net.Socket.prototype.connect;
dns.lookup = denied as unknown as typeof dns.lookup;

interface Request {
  bytes: Uint8Array;
  maxPages: number;
}

process.once('message', async (msg: unknown) => {
  const req = msg as Request;
  try {
    const { extract } = await import('./extract.ts');
    const result = await extract(new Uint8Array(req.bytes), { maxPages: req.maxPages });
    process.send!({ ok: true, result }, () => process.exit(0));
  } catch (e) {
    process.send!({ ok: false, error: e instanceof Error ? e.message : String(e) }, () => process.exit(0));
  }
});
