/**
 * Isolation check: every modified, staged or untracked file must sit inside the sepolia-layer scope.
 *
 * Port of `check-isolation.sh` to Node so it runs on Windows as well as a POSIX shell (the shell version needs bash,
 * `sed` and `sort`, none of which a stock Windows host has). Same rules, same exit codes: 0 when clean, 1 on a
 * violation. Run it with `node scripts/check-isolation.ts`.
 */
import { execFileSync } from 'node:child_process';

/** Exactly the paths the shell version allowed: a directory prefix, or the file itself. */
const ALLOWED_DIRS = ['packages/sepolia-layer', 'docs/sepolia', 'integration/patches'] as const;
const ALLOWED_FILES = ['scripts/check-isolation.sh', 'scripts/check-isolation.ts', 'scripts/test-rpc-failover.sh', 'scripts/test-rpc-failover.ts', 'packages/egress/src/rpcBackendManager.ts'] as const;

const git = (...args: string[]): string[] => {
  try {
    return execFileSync('git', args, { encoding: 'utf8' }).split('\n').map((l) => l.trim()).filter(Boolean);
  } catch {
    return []; // the shell version swallowed git failures too (`|| true`)
  }
};

const repoRoot = (() => {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  } catch {
    return process.cwd();
  }
})();
process.chdir(repoRoot);

console.log('Running isolation check across git workspace...');

const all = [...new Set([...git('diff', '--name-only'), ...git('diff', '--cached', '--name-only'), ...git('ls-files', '--others', '--exclude-standard')])].sort();

if (all.length === 0) {
  console.log('Isolation check passed: no modified or untracked files detected.');
  process.exit(0);
}

const allowed = (f: string): boolean =>
  (ALLOWED_FILES as readonly string[]).includes(f) || ALLOWED_DIRS.some((d) => f === d || f.startsWith(`${d}/`));

const violations = all.filter((f) => !allowed(f));

if (violations.length > 0) {
  console.error('ERROR: Isolation check failed! Changes or untracked files detected outside allowed scope:');
  for (const v of violations) console.error(`  - ${v}`);
  console.error(`Scope rules allow only: ${ALLOWED_DIRS.map((d) => `${d}/`).join(', ')}`);
  process.exit(1);
}

console.log('Isolation check passed: all modified and untracked files are strictly within allowed paths.');
