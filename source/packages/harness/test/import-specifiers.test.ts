/**
 * Repo rule: relative imports name the .ts file. vitest maps './x.js' to './x.ts', but Node 24's type stripping does not,
 * so a '.js' import passes every test and then crashes `pnpm attack`, `pnpm tui` or any plain `node` entry point
 * (found during the PR #2/#7 integration: four value imports in wallet-access-layer).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..');
function* tsFiles(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* tsFiles(p);
    else if (p.endsWith('.ts')) yield p;
  }
}

describe('import specifiers', () => {
  it('relative imports end in .ts (runnable by plain node, not only by vitest)', () => {
    const hits: string[] = [];
    for (const file of tsFiles(ROOT)) {
      readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
        if (/(?:from\s+|import\(\s*)'\.{1,2}\/[^']+\.(?:js|mjs)'/.test(line)) hits.push(`${file.slice(ROOT.length + 1)}:${i + 1}`);
      });
    }
    expect(hits).toEqual([]);
  });
});
