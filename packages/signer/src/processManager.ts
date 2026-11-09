import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { Hex } from 'viem';
import type { SignRedemptionRequest } from './signerWorker.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Spawns an isolated child process running signerWorker (§5.12).
 * Key material stays strictly inside the child process memory space.
 */
export function spawnSignerProcess(workerPath?: string): ChildProcess {
  const target = workerPath || path.resolve(__dirname, 'signerWorker.ts');
  const child = fork(target, [], {
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: { ...process.env },
  });
  return child;
}

/**
 * Sends a redemption signing request to the isolated signer process.
 * Never logs request parameters (§5.12).
 */
export function sendSignRedemption(
  proc: ChildProcess,
  req: SignRedemptionRequest
): Promise<{ rawTransaction: Hex }> {
  return new Promise((resolve, reject) => {
    const handleMessage = (msg: any) => {
      if (msg.status === 'SIGNED') {
        cleanup();
        resolve({ rawTransaction: msg.rawTransaction });
      } else if (msg.status === 'ERROR') {
        cleanup();
        reject(new Error(msg.error || 'SIGNER_PROCESS_ERROR'));
      }
    };

    const handleError = (err: Error) => {
      cleanup();
      reject(err);
    };

    const cleanup = () => {
      proc.off('message', handleMessage);
      proc.off('error', handleError);
    };

    proc.on('message', handleMessage);
    proc.on('error', handleError);
    proc.send(req);
  });
}

