/**
 * Runs the egress tests with `anvil` removed from PATH, to prove Tier 3 degrades the way CI sees it
 * (ubuntu-latest has no Foundry).
 *
 * Port of `test-rpc-failover.sh` to Node so it runs on Windows too. The shell version built a temporary bin directory
 * holding symlinks to node and pnpm and set `PATH` to it plus `/usr/bin:/bin`; Windows has no `/usr/bin`, and creating
 * a symlink there needs elevation or developer mode. This version takes the opposite and more portable route: keep
 * PATH as it is and *remove* every directory that actually contains an `anvil` binary. The property under test is
 * "anvil is not reachable", and dropping its directory gives exactly that on both platforms without touching the
 * filesystem.
 *
 * Run it with `node scripts/test-rpc-failover.ts`.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';

const repoRoot = (() => {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  } catch {
    return process.cwd();
  }
})();
process.chdir(repoRoot);

const BAR = '='.repeat(58);
console.log(BAR);
console.log('Testing RpcBackendManager in isolated headless environment');
console.log('(Simulating CI without Foundry / Anvil on PATH)');
console.log(BAR);

/** Every PATH entry holding an anvil executable, under any of the names Windows and POSIX use. */
const anvilNames = process.platform === 'win32' ? ['anvil.exe', 'anvil.cmd', 'anvil.bat', 'anvil'] : ['anvil'];
const pathDirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
const dirsWithAnvil = pathDirs.filter((d) => anvilNames.some((n) => existsSync(join(d, n))));
const cleanedPath = pathDirs.filter((d) => !dirsWithAnvil.includes(d)).join(delimiter);

if (dirsWithAnvil.length > 0) console.log(`Removed ${dirsWithAnvil.length} PATH entr(ies) containing anvil.`);
console.log("Verified: 'anvil' binary is absent from PATH (matching CI ubuntu-latest)");

const env = { ...process.env, PATH: cleanedPath, Path: cleanedPath };
const TESTS = ['packages/egress/test/rpcBackendManager.test.ts', 'packages/egress/test/internal-port.test.ts'];

for (const t of TESTS) {
  console.log(`\nRunning vitest for ${t}...`);
  // shell:true so the platform's pnpm shim (pnpm.cmd on Windows) resolves.
  const r = spawnSync('pnpm', ['vitest', 'run', t], { stdio: 'inherit', env, shell: true });
  if (r.status !== 0) {
    console.error(`\nFAILED: ${t} did not pass in the anvil-free environment.`);
    process.exit(r.status ?? 1);
  }
}

console.log(`\n${BAR}`);
console.log('SUCCESS: All egress tests passed in anvil-free environment!');
console.log(BAR);
