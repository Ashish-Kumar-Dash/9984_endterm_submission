import { fork } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ExtractOutcome } from './extract.ts';

const CHILD = fileURLToPath(new URL('./child.ts', import.meta.url));
/** The child may read the repository (its own code and node_modules) and nothing else. */
const READ_ROOT = resolve(dirname(CHILD), '..', '..', '..');

export interface SandboxLimits {
  timeoutMs: number;
  memoryMb: number;
  maxPages: number;
}

export class SandboxError extends Error {}

/** Parse untrusted bytes in a separate, permission-restricted, memory-capped, time-limited process. */
export function extractInSandbox(bytes: Uint8Array, limits: SandboxLimits): Promise<ExtractOutcome> {
  return new Promise((resolvePromise, reject) => {
    const env: NodeJS.ProcessEnv = {};
    for (const k of ['SystemRoot', 'SYSTEMROOT', 'PATH', 'Path']) if (process.env[k]) env[k] = process.env[k];
    const child = fork(CHILD, [], {
      execArgv: [
        '--permission',
        `--allow-fs-read=${READ_ROOT}`,
        `--max-old-space-size=${limits.memoryMb}`,
        '--disallow-code-generation-from-strings',
        '--disable-warning=ExperimentalWarning',
      ],
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env,
    });
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.exitCode === null) child.kill('SIGKILL');
      fn();
    };
    const timer = setTimeout(() => finish(() => reject(new SandboxError(`document parsing exceeded ${limits.timeoutMs} ms`))), limits.timeoutMs);
    child.once('message', (msg: unknown) => {
      const m = msg as { ok: true; result: ExtractOutcome } | { ok: false; error: string };
      finish(() => (m.ok ? resolvePromise(m.result) : reject(new SandboxError(m.error))));
    });
    child.once('error', (e) => finish(() => reject(new SandboxError(e.message))));
    child.once('exit', (code, signal) =>
      finish(() => reject(new SandboxError(`document sandbox exited (code ${code}, signal ${signal}) without a result`))),
    );
    child.send({ bytes, maxPages: limits.maxPages });
  });
}
