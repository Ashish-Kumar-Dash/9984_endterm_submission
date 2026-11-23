// The repo's .env must be loaded before any module reads process.env at load time (ANVIL_CONFIG.rpcUrl, JITTER_*).
// ESM runs imports before the importing file's body, so every entry point imports load-env.ts first (src/load-env.ts).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const UI = join(import.meta.dirname, '..');
const ENTRY_POINTS = ['src/server.ts', 'scripts/anvil.ts', 'scripts/app.ts', 'scripts/audit-log.ts', 'scripts/exit-kit.ts', 'scripts/llama.ts'];

describe('.env load order', () => {
  it.each(ENTRY_POINTS)('%s imports load-env.ts before anything else and never loads .env in its body', (file) => {
    const src = readFileSync(join(UI, file), 'utf8');
    const firstImport = src.split('\n').find((l) => l.startsWith('import '));
    expect(firstImport).toMatch(/^import '(\.\/|\.\.\/src\/)load-env\.ts';/);
    expect(src).not.toMatch(/^\s*loadRepoEnv\(\);/m);
  });

  it('load-env.ts imports nothing that reads process.env at load time', () => {
    const imports = readFileSync(join(UI, 'src/load-env.ts'), 'utf8').split('\n').filter((l) => l.startsWith('import '));
    expect(imports).toEqual(["import { loadRepoEnv } from './env.ts';"]);
    const env = readFileSync(join(UI, 'src/env.ts'), 'utf8').split('\n').filter((l) => l.startsWith('import '));
    expect(env.every((l) => /from 'node:[a-z]+';$/.test(l))).toBe(true);
  });
});
