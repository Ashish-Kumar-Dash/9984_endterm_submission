import { describe, expect, it, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findTorBinary, torCandidates } from '../scripts/tor.ts';

describe('tor binary search (packages/ui/scripts/tor.ts)', () => {
  const saved = process.env.TOR_BIN;
  afterEach(() => {
    if (saved === undefined) delete process.env.TOR_BIN;
    else process.env.TOR_BIN = saved;
  });

  it('checks TOR_BIN first, then the repo cache and ~/.acl/bin', () => {
    const c = torCandidates({ TOR_BIN: '/x/tor' }, '/home/u', 'linux');
    expect(c[0]).toBe('/x/tor');
    expect(c[1]).toMatch(/[\\/]\.cache[\\/]tor[\\/]bin[\\/]tor$/);
    expect(c[2]).toBe(join('/home/u', '.acl', 'bin', 'tor'));
    expect(c.some((p) => p.includes('Tor Browser'))).toBe(false);
  });

  it('on Windows also checks the Tor Browser the CLI installs and its default Desktop folder', () => {
    const c = torCandidates({}, 'C:/Users/u', 'win32');
    const tail = join('Browser', 'TorBrowser', 'Tor', 'tor.exe');
    expect(c).toContain(join('C:/Users/u', '.acl', 'bin', 'tor-browser', tail));
    expect(c).toContain(join('C:/Users/u', 'Desktop', 'Tor Browser', tail));
    expect(c).toContain(join('C:\\', 'tor', 'tor', 'tor.exe'));
    expect(c).toContain(join('C:\\', 'tor', 'tor.exe'));
    expect(c.every((p) => p.endsWith('tor.exe'))).toBe(true);
  });

  it('finds a binary named by TOR_BIN', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tor-locate-'));
    try {
      const bin = join(dir, process.platform === 'win32' ? 'tor.exe' : 'tor');
      writeFileSync(bin, '');
      process.env.TOR_BIN = bin;
      expect(findTorBinary()).toBe(bin);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
