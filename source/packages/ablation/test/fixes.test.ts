import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CASES } from '../src/cases.ts';
import { DECISIONS } from '../src/fixes.ts';

const pkg = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const patches = readdirSync(join(pkg, 'fixes')).filter((f) => f.endsWith('.patch'));

describe('fix comparison inputs', () => {
  it.each(patches)('%s applies cleanly to the current tree', (p) => {
    execFileSync('git', ['apply', '--check', join(pkg, 'fixes', p)], { cwd: resolve(pkg, '../..') });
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
