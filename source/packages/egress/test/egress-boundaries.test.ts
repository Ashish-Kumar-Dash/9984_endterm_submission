/**
 * Egress Architectural Boundary Enforcement (§PHASE 2B.4b).
 *
 * Scans packages to assert that sensitive core logic modules
 * (@acl/policy, @acl/builder, @acl/assertions, @acl/sanitizer, @acl/lookalike, @acl/candidates)
 * NEVER import or execute raw network APIs (fetch, http, https, net, axios, undici).
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..', '..');

// Core packages that are strictly offline and must have 0 network calls
const OFFLINE_PACKAGES = [
  'packages/policy',
  'packages/builder',
  'packages/assertions',
  'packages/sanitizer',
  'packages/lookalike',
  'packages/candidates',
];

function* findTsFiles(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'test' || name === 'fixtures') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      yield* findTsFiles(full);
    } else if (full.endsWith('.ts')) {
      yield full;
    }
  }
}

describe('Egress Boundary Static Lint', () => {
  it('strictly forbids raw network calls in core offline packages', () => {
    const forbiddenPatterns = [
      /\bfetch\s*\(/,
      /from\s+['"]node:http['"]/,
      /from\s+['"]http['"]/,
      /from\s+['"]node:https['"]/,
      /from\s+['"]https['"]/,
      /from\s+['"]node:net['"]/,
      /from\s+['"]net['"]/,
      /from\s+['"]axios['"]/,
      /from\s+['"]undici['"]/,
    ];

    const violations: string[] = [];

    for (const pkgRel of OFFLINE_PACKAGES) {
      const pkgDir = join(ROOT, pkgRel, 'src');
      try {
        for (const filePath of findTsFiles(pkgDir)) {
          const content = readFileSync(filePath, 'utf-8');
          const lines = content.split('\n');
          lines.forEach((line, idx) => {
            for (const pat of forbiddenPatterns) {
              if (pat.test(line)) {
                violations.push(`${filePath.slice(ROOT.length + 1)}:${idx + 1} - ${line.trim()}`);
              }
            }
          });
        }
      } catch {
        // Directory may not exist in some builds
      }
    }

    expect(violations).toEqual([]);
  });
});

