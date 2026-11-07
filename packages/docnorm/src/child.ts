/**
 * Sandbox child entry (architecture_v2 §5.2b, I-A5). Started by sandbox.ts with:
 *   --permission --allow-fs-read=<repo>   (no fs writes, no child processes, no workers, no native addons)
 *   --max-old-space-size=<cap>            (memory cap)
 *   --disallow-code-generation-from-strings  (eval / new Function throw)
 * and killed by the parent on a wall-clock timeout. Node 24's permission model does not cover the network,
 * so outbound connections are disabled here in code before any parser is loaded.
 */
import { spawn } from 'node:child_process';
import dns from 'node:dns';
import { readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

const denied = () => {
  throw new Error('network access is disabled in the document sandbox');
};
globalThis.fetch = denied as unknown as typeof fetch;
net.Socket.prototype.connect = denied as unknown as typeof net.Socket.prototype.connect;
dns.lookup = denied as unknown as typeof dns.lookup;

interface ExtractRequest {
  bytes: Uint8Array;
  maxPages: number;
}

interface SelfTestRequest {
  selfTest: true;
  outsidePath: string;
  tempDir: string;
}

/** Try one forbidden operation; "refused" means it threw (or rejected) instead of succeeding. */
async function probe(name: string, op: () => unknown): Promise<{ name: string; refused: boolean; detail: string }> {
  try {
    const r = op();
    if (r instanceof Promise) await r;
    return { name, refused: false, detail: 'succeeded' };
  } catch (e) {
    const err = e as { code?: string; name?: string; message?: string };
    return { name, refused: true, detail: err.code ?? `${err.name}: ${err.message}` };
  }
}

async function selfTest(req: SelfTestRequest) {
  const perm = (process as unknown as { permission?: { has(scope: string, ref?: string): boolean } }).permission;
  const permissions: Record<string, boolean> = {};
  for (const scope of ['fs.write', 'fs.read', 'child', 'worker']) permissions[scope] = perm ? perm.has(scope) : true;
  permissions['fs.read:outside'] = perm ? perm.has('fs.read', req.outsidePath) : true;
  const probes = [
    await probe('fs.writeFileSync in the temp dir', () => writeFileSync(join(req.tempDir, 'acl-sandbox-probe.txt'), 'x')),
    await probe('fs.readFileSync outside the repository', () => readFileSync(req.outsidePath)),
    await probe('child_process.spawn', () => spawn(process.execPath, ['-e', '1'])),
    await probe('new Worker', () => new Worker('1', { eval: true })),
    // eslint-disable-next-line no-eval
    await probe('eval', () => eval('1')),
    await probe('new Function', () => new Function('return 1')),
    await probe('fetch', () => fetch('http://127.0.0.1:1')),
    await probe('net.connect', () => net.connect(1, '127.0.0.1')),
  ];
  return { node: process.version, permissions, probes };
}

process.once('message', async (msg: unknown) => {
  try {
    if ((msg as SelfTestRequest).selfTest === true) {
      process.send!({ ok: true, result: await selfTest(msg as SelfTestRequest) }, () => process.exit(0));
      return;
    }
    const req = msg as ExtractRequest;
    const { extract } = await import('./extract.ts');
    const result = await extract(new Uint8Array(req.bytes), { maxPages: req.maxPages });
    process.send!({ ok: true, result }, () => process.exit(0));
  } catch (e) {
    process.send!({ ok: false, error: e instanceof Error ? e.message : String(e) }, () => process.exit(0));
  }
});
