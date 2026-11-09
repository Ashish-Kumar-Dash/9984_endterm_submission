/**
 * Repo rule: invisible and look-alike characters in source are written as \uXXXX, so reviewers can see them.
 * Wordlists and multilingual terms in other scripts are fine; these are the characters that pass for ASCII.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..');
const LOOKALIKE =
  /[\u0370-\u03FF\u0400-\u04FF\u0531-\u0587\u0660-\u0669\u06F0-\u06F9\u00B2\u00B3\u00B9\u00BC-\u00BE\u2070-\u209F\u2150-\u215F\u2024\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF\uFF01-\uFF5E]/u;

function* tsFiles(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* tsFiles(p);
    else if (p.endsWith('.ts')) yield p;
  }
}

describe('source characters', () => {
  it('no literal invisible or look-alike character in any package', () => {
    const hits: string[] = [];
    for (const file of tsFiles(ROOT)) {
      readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
        if (LOOKALIKE.test(line)) hits.push(`${file.slice(ROOT.length + 1)}:${i + 1}`);
      });
    }
    expect(hits).toEqual([]);
  });
});
