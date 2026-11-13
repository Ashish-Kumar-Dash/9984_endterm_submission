/**
 * Starts Anvil for the local demo chain:
 *
 *   corepack pnpm anvil
 *
 * Finds the binary from ACL_ANVIL (in .env or the shell), else Foundry's default install folder (~/.foundry/bin), else
 * anvil on PATH. Foundry's installer adds ~/.foundry/bin to PATH only for new shells, so a shell opened before the
 * install (or one that never loaded the profile) still works.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { loadRepoEnv } from '../src/env.ts';

loadRepoEnv();

function anvilBinary(): string {
  if (process.env.ACL_ANVIL) return process.env.ACL_ANVIL;
  const local = join(homedir(), '.foundry', 'bin', process.platform === 'win32' ? 'anvil.exe' : 'anvil');
  return existsSync(local) ? local : 'anvil';
}

const bin = anvilBinary();
const args = ['--hardfork', 'prague', '--port', '8545', ...process.argv.slice(2)];
console.log(`[anvil] ${bin} ${args.join(' ')}`);
const child = spawn(bin, args, { stdio: 'inherit' });
child.on('error', (e) => {
  console.error(`[anvil] could not start ${bin}: ${e.message}. Install Foundry (https://getfoundry.sh) or set ACL_ANVIL in .env.`);
  process.exit(1);
});
child.on('exit', (code) => process.exit(code ?? 0));
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => child.kill(sig));
