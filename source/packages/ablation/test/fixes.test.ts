import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CASES } from '../src/cases.ts';
import { DECISIONS } from '../src/fixes.ts';

const pkg = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const patches = readdirSync(join(pkg, 'fixes')).filter((f) => f.endsWith('.patch'));

describe('fix comparison inputs', () => {
  // From source/ (not the git top level), `git apply` skips ("Skipped patch") every file of a patch given without
  // --directory and still exits 0, so this check passed while the comparison ran no alternative at all. Each file the
  // patch names must now be checked.
  it.each(patches)('%s applies cleanly to the current tree', (p) => {
    const cwd = resolve(pkg, '../..');
    const prefix = execFileSync('git', ['rev-parse', '--show-prefix'], { cwd, encoding: 'utf8' }).trim().replace(/\/$/, '');
    const path = join(pkg, 'fixes', p);
    const r = spawnSync('git', ['apply', '--check', '--verbose', ...(prefix ? [`--directory=${prefix}`] : []), path], { cwd, encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).not.toMatch(/Skipped patch/);
    const files = [...readFileSync(path, 'utf8').matchAll(/^diff --git a\/(\S+) b\//gm)].map((m) => m[1]!);
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) expect(r.stderr).toContain(`Checking patch ${prefix ? `${prefix}/` : ''}${f}`);
  });

  it('every alternative maps to an existing patch, and every patch to an alternative', () => {
    const used = DECISIONS.flatMap((d) => d.alternatives.flatMap((a) => (a.patch ? [a.patch] : [])));
    for (const p of used) expect(existsSync(join(pkg, p)), p).toBe(true);
    expect(used.map((p) => p.replace('fixes/', '')).sort()).toEqual([...patches].sort());
    for (const d of DECISIONS) {
      expect(d.alternatives.filter((a) => a.patch === null).map((a) => a.id)).toEqual([d.shipped]);
      for (const a of d.alternatives) if (a.patch) expect(a.patch).toBe(`fixes/${d.id}.${a.id}.patch`);
    }
  });

  it('extra case ids are unique and do not clash with the standard set', () => {
    const ids = [...CASES, ...DECISIONS.flatMap((d) => d.cases)].map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
