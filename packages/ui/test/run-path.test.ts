import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { auditDbPath } from '../src/audit-key.ts';

const ROOT = resolve(import.meta.dirname, '..', '..', '..');

describe('run it yourself: what a fresh clone follows', () => {
  it('every root script that runs a file points at a file that exists', () => {
    const { scripts } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    const missing: string[] = [];
    for (const [name, cmd] of Object.entries(scripts)) {
      // `cd <dir> && ...` runs the rest from <dir>.
      const cd = /^cd (\S+) && (.*)$/.exec(cmd);
      const dir = cd ? join(ROOT, cd[1]!) : ROOT;
      for (const file of (cd ? cd[2]! : cmd).match(/[\w./@-]+\.(?:ts|js|mjs)\b/g) ?? []) {
        if (!existsSync(join(dir, file))) missing.push(`${name}: ${file}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('the scripts the README and the server tell people to run exist, and app:ui does not need corepack', () => {
    const { scripts } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(scripts['anvil:smart-account']).toBeDefined();
    expect(scripts['interactive']).toBeUndefined();
    expect(Object.values(scripts).filter((c) => c.includes('corepack'))).toEqual([]);
  });

  it('the audit log path: ACL_AUDIT_DB, else the older ACL_AUDIT name, else .demo/ui-audit.db', () => {
    expect(auditDbPath({ ACL_AUDIT_DB: '/a/new.db', ACL_AUDIT: '/a/old.db' }, '/repo')).toBe('/a/new.db');
    expect(auditDbPath({ ACL_AUDIT: '/a/old.db' }, '/repo')).toBe('/a/old.db');
    expect(auditDbPath({ ACL_AUDIT_DB: '  ' }, '/repo')).toBe(join('/repo', '.demo', 'ui-audit.db'));
    expect(auditDbPath({}, '/repo')).toBe(join('/repo', '.demo', 'ui-audit.db'));
  });

  it('.env.example names no variable the app does not read as a required value', () => {
    const env = readFileSync(join(ROOT, '.env.example'), 'utf8');
    const active = env.split('\n').filter((l) => /^[A-Z_]+=/.test(l)).map((l) => l.split('=')[0]);
    expect(active).not.toContain('PASSPHRASE');
    expect(active).not.toContain('AUDIT_DB_KEY');
    expect(active).not.toContain('SEPOLIA_RPC_URL');
    expect(env).not.toMatch(/REPLACE_ME/);
  });
});
