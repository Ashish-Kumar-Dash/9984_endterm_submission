/**
 * Starts the signer process [S] (signerWorker.ts) and talks to it (§5.12). The parent never sees the session key:
 * it gets the session address at start, and a signed transaction back for each redemption [S] accepted.
 */
import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { Address, Hex } from 'viem';
import type { RedemptionRequest, SweepRequest } from './session-worker-core.ts';
import type { SignerProcessClient } from './session-key.ts';

const WORKER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'signerWorker.ts');
const START_TIMEOUT_MS = 120_000;
const SIGN_TIMEOUT_MS = 30_000;

/**
 * The environment [S] gets: only what Node and DPAPI (powershell.exe) need. Not API keys, RPC URLs or the launch
 * token, which it has no use for.
 */
export function workerEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const keep = ['PATH', 'Path', 'SystemRoot', 'windir', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'COMSPEC', 'PATHEXT'];
  return Object.fromEntries(Object.entries(env).filter(([k, v]) => keep.includes(k) && v !== undefined));
}

export class SessionSignerProcess implements SignerProcessClient {
  private readonly child: ChildProcess;
  private readonly addr: Address;
  private next = 1;
  private readonly waiting = new Map<number, { resolve: (m: Record<string, unknown>) => void; reject: (e: Error) => void }>();

  private constructor(child: ChildProcess, addr: Address) {
    this.child = child;
    this.addr = addr;
  }

  /** Forks [S] and has it open (or create) the session key file. */
  static async start(opts: { keyPath: string; protector?: 'default' | 'raw'; workerPath?: string }): Promise<SessionSignerProcess> {
    const child = fork(opts.workerPath ?? WORKER, [], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env: workerEnv(process.env), execArgv: [] });
    const ready = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the signer process did not start')), START_TIMEOUT_MS);
      child.once('error', (e) => { clearTimeout(timer); reject(e); });
      child.once('exit', () => { clearTimeout(timer); reject(new Error('the signer process exited at start')); });
      child.once('message', (m: Record<string, unknown>) => { clearTimeout(timer); resolve(m); });
      child.send({ id: 0, type: 'INIT', keyPath: opts.keyPath, protector: opts.protector ?? 'default' });
    }).catch((e) => { child.kill(); throw e; });
    if (ready.status !== 'READY' || typeof ready.address !== 'string') {
      child.kill();
      throw new Error(typeof ready.message === 'string' ? ready.message : `the signer process refused to start (${String(ready.code)})`);
    }
    const proc = new SessionSignerProcess(child, ready.address as Address);
    child.removeAllListeners('exit');
    child.on('message', (m: Record<string, unknown>) => proc.settle(m));
    child.on('exit', () => {
      for (const w of proc.waiting.values()) w.reject(new Error('SIGNER_EXITED'));
      proc.waiting.clear();
    });
    return proc;
  }

  address(): Address {
    return this.addr;
  }

  private settle(m: Record<string, unknown>): void {
    const w = this.waiting.get(Number(m.id));
    if (!w) return;
    this.waiting.delete(Number(m.id));
    w.resolve(m);
  }

  /** Asks [S] to sign one redemption. Rejects with [S]'s refusal code. */
  signRedemption(request: RedemptionRequest): Promise<{ raw_tx: Hex }> {
    return this.ask('SIGN', request);
  }

  /** Asks [S] to sign the return of the session ETH to the key's owner. Rejects with [S]'s refusal code. */
  signSweep(request: SweepRequest): Promise<{ raw_tx: Hex }> {
    return this.ask('SWEEP', request);
  }

  private async ask(type: 'SIGN' | 'SWEEP', request: RedemptionRequest | SweepRequest): Promise<{ raw_tx: Hex }> {
    const id = this.next++;
    const reply = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => { this.waiting.delete(id); reject(new Error('SIGNER_TIMEOUT')); }, SIGN_TIMEOUT_MS);
      this.waiting.set(id, { resolve: (m) => { clearTimeout(timer); resolve(m); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      this.child.send({ id, type, request });
    });
    if (reply.status === 'SIGNED' && typeof reply.raw_tx === 'string') return { raw_tx: reply.raw_tx as Hex };
    throw new Error(String(reply.code ?? 'SIGNER_ERROR'));
  }

  close(): void {
    this.child.kill();
  }
}
