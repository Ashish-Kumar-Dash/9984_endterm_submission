/**
 * Starts Anvil for the local demo chain:
 *
 *   corepack pnpm anvil
 *
 * Finds the binary from ACL_ANVIL (in .env or the shell), else Foundry's default install folder (~/.foundry/bin), else
 * anvil on PATH. Foundry's installer adds ~/.foundry/bin to PATH only for new shells, so a shell opened before the
 * install (or one that never loaded the profile) still works.
 */
import '../src/load-env.ts'; // first: the repo's .env before any module reads process.env (load-env.ts)
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { vaultPath } from '../src/vault-key.ts';


export function anvilBinary(): string {
  if (process.env.ACL_ANVIL) return process.env.ACL_ANVIL;
  const local = join(homedir(), '.foundry', 'bin', process.platform === 'win32' ? 'anvil.exe' : 'anvil');
  return existsSync(local) ? local : 'anvil';
}

/**
 * The chain is kept in a state file next to the vault, so a restart keeps its transactions and balances, and the
 * history the vault recorded for them (server.ts drops Anvil history the node no longer knows). Written every second,
 * because a killed process (the only kind of stop on Windows) never gets to write it on exit.
 */
export const ANVIL_STATE = process.env.ACL_ANVIL_STATE || join(dirname(vaultPath()), 'anvil-state.json');
export const ANVIL_ARGS = ['--hardfork', 'prague', '--port', '8545', '--state', ANVIL_STATE, '--state-interval', '1'];

/** Removes an empty or truncated state file (e.g. from an abrupt kill on Windows) so Anvil can start cleanly. */
export function ensureValidAnvilState(statePath: string = ANVIL_STATE): void {
  if (!existsSync(statePath)) return;
  try {
    const raw = readFileSync(statePath, 'utf8').trim();
    if (!raw) throw new Error('empty state file');
    JSON.parse(raw);
  } catch {
    try {
      unlinkSync(statePath);
      console.warn(`[anvil] removed corrupted ${statePath}; starting fresh`);
    } catch { /* best-effort */ }
  }
}

// Imported by scripts/app.ts for anvilBinary; only start Anvil when run directly.
if (import.meta.main) {
  ensureValidAnvilState();
  const bin = anvilBinary();
  // A port given on the command line (pnpm anvil --port 28545) replaces the default: anvil refuses --port twice.
  const extra = process.argv.slice(2).filter((x) => x !== '--');
  const base = extra.some((x) => x === '--port' || x.startsWith('--port=') || x === '-p') ? ANVIL_ARGS.filter((x, i, all) => x !== '--port' && all[i - 1] !== '--port') : ANVIL_ARGS;
  const args = [...base, ...extra];
  console.log(`[anvil] ${bin} ${args.join(' ')}`);
  const child = spawn(bin, args, { stdio: 'inherit' });
  child.on('error', (e) => {
    console.error(`[anvil] could not start ${bin}: ${e.message}. Install Foundry (https://getfoundry.sh) or set ACL_ANVIL in .env.`);
    process.exit(1);
  });
  child.on('exit', (code) => process.exit(code ?? 0));
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => child.kill(sig));
}
