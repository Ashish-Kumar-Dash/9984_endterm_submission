import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { UI_BUILD_INPUTS, needsUiRebuild } from '../src/launcher.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const OLD = 1_700_000_000;
const BUILT = 1_700_000_100;
const NEW = 1_700_000_200;

function file(root: string, rel: string, sec: number): void {
  const f = join(root, rel);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, 'x');
  utimesSync(f, sec, sec);
}

function repo(): { root: string; marker: string } {
  const root = mkdtempSync(join(tmpdir(), 'cli-rebuild-'));
  dirs.push(root);
  file(root, 'packages/ui/app/App.tsx', OLD);
  file(root, 'packages/interfaces/src/index.ts', OLD);
  file(root, 'pnpm-lock.yaml', OLD);
  file(root, 'packages/ui/dist/index.html', BUILT);
  return { root, marker: join(root, 'packages/ui/dist/index.html') };
}

describe('needsUiRebuild: the web UI is rebuilt only when what it is built from changed', () => {
  it('builds when there is no bundle', () => {
    const root = mkdtempSync(join(tmpdir(), 'cli-rebuild-none-'));
    dirs.push(root);
    expect(needsUiRebuild(root)).toBe(true);
  });

  it('nothing newer than the bundle: no rebuild', () => {
    const { root, marker } = repo();
    expect(needsUiRebuild(root, marker)).toBe(false);
  });

  it.each(['packages/ui/app/Chat.tsx', 'packages/ui/src/contact-name.ts', 'packages/interfaces/src/rules.ts', 'packages/help/src/catalogue.ts', 'pnpm-lock.yaml'])(
    'a newer %s rebuilds',
    (rel) => {
      const { root, marker } = repo();
      file(root, rel, NEW);
      expect(needsUiRebuild(root, marker)).toBe(true);
    },
  );

  it('server code, tests, docs and run output never rebuild it', () => {
    const { root, marker } = repo();
    for (const rel of ['packages/ui/src/server.ts', 'packages/sanitizer/src/handles.ts', 'packages/ui/test/x.test.ts', 'docs/user-manual.md', 'test-outputs/run.json', '.demo/audit.db', 'replay-bundles/a.json', 'test/onchain-campaign/results/r.jsonl', '.env']) {
      file(root, rel, NEW);
    }
    expect(needsUiRebuild(root, marker)).toBe(false);
  });

  it("the input list covers every module packages/ui/app imports from outside app/", () => {
    const appRoot = resolve(import.meta.dirname, '..', '..', '..');
    const appDir = join(appRoot, 'packages/ui/app');
    const files = (readdirSync(appDir, { recursive: true }) as string[]).filter((f) => /\.(?:ts|tsx)$/.test(f));
    const outside = new Set<string>();
    for (const f of files) {
      const src = readFileSync(join(appDir, f), 'utf8');
      for (const m of src.matchAll(/from '([^']+)'/g)) {
        const spec = m[1]!;
        if (spec.startsWith('@acl/')) outside.add(`packages/${spec.slice(5).split('/')[0]}/src`);
        else if (spec.startsWith('.')) {
          const target = relative(appRoot, resolve(dirname(join(appDir, f)), spec)).replaceAll('\\', '/');
          if (!target.startsWith('packages/ui/app')) outside.add(target);
        }
      }
    }
    for (const t of outside) expect(UI_BUILD_INPUTS.some((i) => t === i || t.startsWith(`${i}/`)), t).toBe(true);
  });
});
