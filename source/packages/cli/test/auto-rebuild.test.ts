import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { needsWorkspaceRebuild } from '../src/launcher.ts';

const tempDirs: string[] = [];
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeRepo(): { root: string; marker: string; oldSec: number; newSec: number } {
  const root = mkdtempSync(join(tmpdir(), 'cli-rebuild-'));
  tempDirs.push(root);
  const marker = join(root, 'packages', 'ui', 'dist', 'index.html');
  mkdirSync(join(root, 'packages', 'ui', 'dist'), { recursive: true });
  mkdirSync(join(root, 'packages', 'sanitizer', 'src'), { recursive: true });

  const oldSec = 1_700_000_000;
  const markerSec = 1_700_000_100;
  const newSec = 1_700_000_200;

  const srcFile = join(root, 'packages', 'sanitizer', 'src', 'handles.ts');
  writeFileSync(srcFile, 'export const x = 1;\n');
  utimesSync(srcFile, oldSec, oldSec);

  writeFileSync(marker, '<html></html>');
  utimesSync(marker, markerSec, markerSec);

  return { root, marker, oldSec, newSec };
}

describe('needsWorkspaceRebuild', () => {
  it('returns true when the build marker is missing', () => {
    const root = mkdtempSync(join(tmpdir(), 'cli-rebuild-missing-'));
    tempDirs.push(root);
    expect(needsWorkspaceRebuild(root, join(root, 'packages', 'ui', 'dist', 'index.html'))).toBe(true);
  });

  it('returns false when all source files are older than the build marker', () => {
    const { root, marker } = makeRepo();
    expect(needsWorkspaceRebuild(root, marker)).toBe(false);
  });

  it('returns true when any source file anywhere in the repo is newer than the build marker', () => {
    const { root, marker, newSec } = makeRepo();
    const updated = join(root, 'packages', 'sanitizer', 'src', 'handles.ts');
    writeFileSync(updated, 'export const x = 2;\n');
    utimesSync(updated, newSec, newSec);
    expect(needsWorkspaceRebuild(root, marker)).toBe(true);
  });

  it('ignores newer files inside ignored directories and runtime files', () => {
    const { root, marker, newSec } = makeRepo();
    for (const dir of ['node_modules/pkg', 'packages/ui/dist', '.git/objects', 'cache']) {
      mkdirSync(join(root, dir), { recursive: true });
      const f = join(root, dir, 'file.txt');
      writeFileSync(f, 'x');
      utimesSync(f, newSec, newSec);
    }
    for (const rt of ['.env', 'vault.db', 'vault.db-wal', 'app.log', 'model.part']) {
      const f = join(root, rt);
      writeFileSync(f, 'x');
      utimesSync(f, newSec, newSec);
    }
    expect(needsWorkspaceRebuild(root, marker)).toBe(false);
  });
});
