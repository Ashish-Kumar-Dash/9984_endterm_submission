import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildFoundryCandidateUrls,
  diagnoseBinaryFailure,
  findExecutablesRecursive,
  parseReleaseTagFromUrl,
  prependToPath,
  selectFoundryWindowsAssetUrl,
} from '../src/foundry-install.ts';

const tempDirs: string[] = [];
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('Windows Foundry installation helpers', () => {
  it('extracts release tag from GitHub /releases/tag/<tag> redirect URL', () => {
    expect(parseReleaseTagFromUrl('https://github.com/foundry-rs/foundry/releases/tag/v1.0.0')).toBe('v1.0.0');
    expect(parseReleaseTagFromUrl('https://github.com/foundry-rs/foundry/releases/tag/nightly-1234abcd?foo=1')).toBe('nightly-1234abcd');
    expect(parseReleaseTagFromUrl('https://github.com/foundry-rs/foundry/releases/latest')).toBeNull();
  });

  it('selects the right Windows zip asset for x64 and arm64 while ignoring checksums', () => {
    const assets = [
      { name: 'foundry_v1.0.0_win32_amd64.zip.sha256', browser_download_url: 'https://example.com/amd64.zip.sha256' },
      { name: 'foundry_v1.0.0_win32_amd64.zip', browser_download_url: 'https://example.com/amd64.zip' },
      { name: 'foundry_v1.0.0_win32_arm64.zip', browser_download_url: 'https://example.com/arm64.zip' },
      { name: 'foundry_v1.0.0_linux_amd64.tar.gz', browser_download_url: 'https://example.com/linux.tar.gz' },
    ];
    expect(selectFoundryWindowsAssetUrl(assets, 'x64')).toBe('https://example.com/amd64.zip');
    expect(selectFoundryWindowsAssetUrl(assets, 'arm64')).toBe('https://example.com/arm64.zip');

    // arm64 falls back to win32_amd64 when no win32_arm64 asset is published
    expect(
      selectFoundryWindowsAssetUrl(
        [{ name: 'foundry_v1.0.0_win32_amd64.zip', browser_download_url: 'https://example.com/amd64.zip' }],
        'arm64',
      ),
    ).toBe('https://example.com/amd64.zip');
  });

  it('builds deduplicated candidate URLs in priority order', () => {
    const urls = buildFoundryCandidateUrls('v1.0.0', 'https://github.com/foundry-rs/foundry/releases/download/v1.0.0/foundry_v1.0.0_win32_amd64.zip', 'x64');
    expect(urls).toEqual([
      'https://github.com/foundry-rs/foundry/releases/download/v1.0.0/foundry_v1.0.0_win32_amd64.zip',
      'https://github.com/foundry-rs/foundry/releases/download/nightly/foundry_nightly_win32_amd64.zip',
    ]);

    const armUrls = buildFoundryCandidateUrls('v1.0.0', null, 'arm64');
    expect(armUrls).toEqual([
      'https://github.com/foundry-rs/foundry/releases/download/v1.0.0/foundry_v1.0.0_win32_arm64.zip',
      'https://github.com/foundry-rs/foundry/releases/download/v1.0.0/foundry_v1.0.0_win32_amd64.zip',
      'https://github.com/foundry-rs/foundry/releases/download/nightly/foundry_nightly_win32_amd64.zip',
    ]);
  });

  it('finds executables recursively in flat and nested directories', () => {
    const dir = mkdtempSync(join(tmpdir(), 'foundry-find-'));
    tempDirs.push(dir);
    mkdirSync(join(dir, 'nested', 'bin'), { recursive: true });
    writeFileSync(join(dir, 'anvil.exe'), 'a');
    writeFileSync(join(dir, 'nested', 'bin', 'cast.exe'), 'c');
    writeFileSync(join(dir, 'nested', 'README.txt'), 'r');

    const found = findExecutablesRecursive(dir, ['anvil.exe', 'cast.exe', 'forge.exe']);
    expect(found.get('anvil.exe')).toBe(join(dir, 'anvil.exe'));
    expect(found.get('cast.exe')).toBe(join(dir, 'nested', 'bin', 'cast.exe'));
    expect(found.has('forge.exe')).toBe(false);
  });

  it('prepends directory to PATH and deduplicates case-insensitively on Windows', () => {
    expect(prependToPath('C:\\Users\\test\\.foundry\\bin', 'C:\\Windows\\System32;C:\\node', 'win32')).toBe(
      'C:\\Users\\test\\.foundry\\bin;C:\\Windows\\System32;C:\\node',
    );
    expect(prependToPath('C:\\Users\\test\\.foundry\\bin', 'c:\\users\\test\\.foundry\\bin\\;C:\\node', 'win32')).toBe(
      'c:\\users\\test\\.foundry\\bin\\;C:\\node',
    );
    expect(prependToPath('/home/u/.foundry/bin', '/usr/bin:/bin', 'linux')).toBe('/home/u/.foundry/bin:/usr/bin:/bin');
  });

  it('diagnoses VC++ Redistributable (0xC0000135), ENOENT/antivirus, and generic errors', () => {
    const dir = mkdtempSync(join(tmpdir(), 'foundry-diag-'));
    tempDirs.push(dir);
    const existingBin = join(dir, 'anvil.exe');
    writeFileSync(existingBin, 'x');

    expect(diagnoseBinaryFailure(existingBin, -1073741515)).toMatch(/Visual C\+\+ Redistributable/i);
    expect(diagnoseBinaryFailure(existingBin, 3221225781)).toMatch(/Visual C\+\+ Redistributable/i);
    expect(diagnoseBinaryFailure(join(dir, 'missing.exe'), null)).toMatch(/quarantined|not found/i);
    expect(diagnoseBinaryFailure(existingBin, 1, undefined, 'bad flag')).toMatch(/bad flag/);
  });
});
