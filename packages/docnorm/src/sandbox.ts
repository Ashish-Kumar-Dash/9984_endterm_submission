/**
 * Runs the document parsers in a separate Node process (architecture_v2 §5.2b, I-A5).
 *
 * Verified on Node 24.14 (the pinned runtime, v2.1 M1) by docnorm's "sandbox self-test" test, which starts this
 * same child with these same flags and checks from inside it that file writes, reads outside the repository,
 * child processes, workers, eval/new Function and network connections are all refused, and that
 * process.permission.has('fs.write') is false. Re-run it whenever the Node version changes.
 */
import { fork, type Serializable } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ExtractOutcome } from './extract.ts';

const CHILD = fileURLToPath(new URL('./child.ts', import.meta.url));
/** The child may read the repository (its own code and node_modules) and nothing else. */
export const READ_ROOT = resolve(dirname(CHILD), '..', '..', '..');

export interface SandboxLimits {
  timeoutMs: number;
  memoryMb: number;
  maxPages: number;
}

export class SandboxError extends Error {}

/** Start the child with the sandbox flags, send one message, and resolve with its one reply. */
function runChild<T>(message: Serializable, limits: Pick<SandboxLimits, 'timeoutMs' | 'memoryMb'>): Promise<T> {
  return new Promise((resolvePromise, reject) => {
    // The child is TypeScript run directly, which needs Node's built-in type stripping (Node 24, v2.1 M1). On an older
    // Node it would die with ERR_UNKNOWN_FILE_EXTENSION and every document would read as PARSE_ERROR (audit SEC-04):
    // say why instead. (child.kill('SIGKILL') is fine on Windows: Node terminates the process there.)
    if (!(process.features as { typescript?: unknown }).typescript) {
      reject(new SandboxError(`the document sandbox needs Node 24 (native TypeScript); this is ${process.version}`));
      return;
    }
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
      const m = msg as { ok: true; result: T } | { ok: false; error: string };
      finish(() => (m.ok ? resolvePromise(m.result) : reject(new SandboxError(m.error))));
    });
    child.once('error', (e) => finish(() => reject(new SandboxError(e.message))));
    child.once('exit', (code, signal) =>
      finish(() => reject(new SandboxError(`document sandbox exited (code ${code}, signal ${signal}) without a result`))),
    );
    child.send(message);
  });
}

/** Parse untrusted bytes in a separate, permission-restricted, memory-capped, time-limited process. */
export function extractInSandbox(bytes: Uint8Array, limits: SandboxLimits): Promise<ExtractOutcome> {
  return runChild<ExtractOutcome>({ bytes, maxPages: limits.maxPages }, limits);
}

export interface SelfTestProbe {
  name: string;
  /** True if the sandbox refused the operation. */
  refused: boolean;
  /** Error code or message that refused it, or what happened instead. */
  detail: string;
}

export interface SelfTestReport {
  node: string;
  /** process.permission.has(...) as seen inside the child. */
  permissions: Record<string, boolean>;
  probes: SelfTestProbe[];
}

/**
 * Ask a sandbox child to try every operation it must not be able to do, from inside. `outsidePath` is an
 * existing file outside the repository (the test passes the Node binary). Used only by tests.
 */
export function sandboxSelfTest(outsidePath: string, tempDir: string): Promise<SelfTestReport> {
  return runChild<SelfTestReport>({ selfTest: true, outsidePath, tempDir }, { timeoutMs: 20_000, memoryMb: 256 });
}
