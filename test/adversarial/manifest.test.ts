import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { TARGETS } from './targets.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('adversarial test manifest', () => {
  it('lists only files that exist', () => {
    const missing = TARGETS.flatMap((t) => t.files.map((f) => f.path)).filter((p) => !existsSync(join(root, p)));
    expect(missing).toEqual([]);
  });

  it('lists each file once and says what each one targets', () => {
    const paths = TARGETS.flatMap((t) => t.files.map((f) => f.path));
    expect(new Set(paths).size).toBe(paths.length);
    for (const t of TARGETS) for (const f of t.files) expect(f.targets.length, f.path).toBeGreaterThan(10);
  });

  it('README.md is the generated output of the manifest', () => {
    const out = spawnSync(process.execPath, [join(root, 'test/adversarial/run.ts'), '--markdown'], { encoding: 'utf8' });
    expect(out.status).toBe(0);
    expect(readFileSync(join(root, 'test/adversarial/README.md'), 'utf8').replace(/\r\n/g, '\n')).toBe(out.stdout.replace(/\r\n/g, '\n'));
  });

  it('target ids are unique and usable on the command line', () => {
    const ids = TARGETS.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[a-z][a-z0-9-]*$/);
  });
});
