import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, unlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { statusLine } from './ui.ts';

const FOUNDRY_WINDOWS_BINS = ['anvil.exe', 'cast.exe', 'forge.exe', 'chisel.exe'] as const;
const FOUNDRY_REQUIRED_BINS = ['anvil.exe', 'cast.exe'] as const;

export interface ReleaseAsset {
  name: string;
  browser_download_url: string;
}

/**
 * Extracts a release tag from a GitHub `/releases/tag/<tag>` redirect URL.
 */
export function parseReleaseTagFromUrl(finalUrl: string): string | null {
  const m = /\/releases\/tag\/([^/?#]+)/i.exec(finalUrl);
  return m?.[1] ? decodeURIComponent(m[1]) : null;
}

/**
 * Selects the best Windows `.zip` asset from a GitHub release's asset list.
 * Prefers `win32_arm64` on `arm64` (falling back to `win32_amd64`), and `win32_amd64` on `x64`.
 */
export function selectFoundryWindowsAssetUrl(
  assets: ReadonlyArray<ReleaseAsset>,
  arch: string = process.arch,
): string | null {
  const zipAssets = assets.filter((a) => /\.zip$/i.test(a.name) && !/\.(?:sha256|asc|sig)$/i.test(a.name));
  const preferred = arch === 'arm64' ? ['win32_arm64', 'win32_amd64'] : ['win32_amd64'];
  for (const token of preferred) {
    const hit = zipAssets.find((a) => a.name.toLowerCase().includes(token));
    if (hit) return hit.browser_download_url;
  }
  return null;
}

/**
 * Builds an ordered, deduplicated list of Windows Foundry release zip URLs to try.
 */
export function buildFoundryCandidateUrls(
  tag: string | null,
  apiAssetUrl: string | null,
  arch: string = process.arch,
): string[] {
  const urls: string[] = [];
  const push = (u: string | null | undefined) => {
    if (u && !urls.includes(u)) urls.push(u);
  };

  push(apiAssetUrl);

  if (tag) {
    const base = `https://github.com/foundry-rs/foundry/releases/download/${tag}`;
    if (arch === 'arm64') {
      push(`${base}/foundry_${tag}_win32_arm64.zip`);
    }
    push(`${base}/foundry_${tag}_win32_amd64.zip`);
  }

  push('https://github.com/foundry-rs/foundry/releases/download/nightly/foundry_nightly_win32_amd64.zip');
  return urls;
}

/**
 * Resolves Windows Foundry download URLs without requiring bash or hitting GitHub API rate limits on the primary path.
 */
export async function resolveFoundryWindowsUrls(arch: string = process.arch): Promise<string[]> {
  let tag: string | null = null;
  let apiAssetUrl: string | null = null;

  try {
    const headRes = await fetch('https://github.com/foundry-rs/foundry/releases/latest', {
      method: 'HEAD',
      redirect: 'follow',
      signal: AbortSignal.timeout(10_000),
    });
    if (headRes.url) {
      tag = parseReleaseTagFromUrl(headRes.url);
    }
  } catch { /* ignore */ }

  try {
    const apiRes = await fetch('https://api.github.com/repos/foundry-rs/foundry/releases/latest', {
      headers: {
        'user-agent': 'heimdall-cli',
        accept: 'application/vnd.github+json',
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (apiRes.ok) {
      const data = (await apiRes.json()) as { tag_name?: string; assets?: ReleaseAsset[] };
      if (!tag && typeof data.tag_name === 'string') tag = data.tag_name;
      if (Array.isArray(data.assets)) {
        apiAssetUrl = selectFoundryWindowsAssetUrl(data.assets, arch);
      }
    }
  } catch { /* ignore rate limits or transient API failures */ }

  return buildFoundryCandidateUrls(tag, apiAssetUrl, arch);
}

/**
 * Extracts a `.zip` archive on Windows using built-in `tar` first, then PowerShell `Expand-Archive`.
 */
export function extractZipOnWindows(zipPath: string, destDir: string): { ok: boolean; error?: string } {
  mkdirSync(destDir, { recursive: true });
  const tarRes = spawnSync('tar', ['-xf', zipPath, '-C', destDir], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
  });
  if (!tarRes.error && tarRes.status === 0) {
    return { ok: true };
  }

  const escapedZip = zipPath.replaceAll("'", "''");
  const escapedDest = destDir.replaceAll("'", "''");
  const psRes = spawnSync(
    'powershell',
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      `Expand-Archive -LiteralPath '${escapedZip}' -DestinationPath '${escapedDest}' -Force`,
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 60_000 },
  );
  if (!psRes.error && psRes.status === 0) {
    return { ok: true };
  }

  const detail = psRes.stderr?.trim() || psRes.error?.message || tarRes.stderr?.trim() || tarRes.error?.message || 'unknown extraction error';
  return { ok: false, error: detail };
}

/**
 * Recursively finds executables matching `names` (case-insensitive) inside `dir`.
 */
export function findExecutablesRecursive(dir: string, names: readonly string[]): Map<string, string> {
  const wanted = new Set(names.map((n) => n.toLowerCase()));
  const found = new Map<string, string>();
  const walk = (cur: string) => {
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const lower = entry.name.toLowerCase();
        if (wanted.has(lower) && !found.has(lower)) {
          found.set(lower, full);
        }
      }
    }
  };
  if (existsSync(dir)) walk(dir);
  return found;
}

/**
 * Copies a binary to `dest`. On Windows a running copy locks the file (`EBUSY`/`EPERM`/`EACCES`): stop only the process
 * running that exact file, then retry. Not every `anvil.exe` (`taskkill /IM`): another project's node, or one started
 * from another folder, is not ours to stop. `binName` is kept for the error message.
 */
export function copyBinarySafely(src: string, dest: string, binName: string): void {
  try {
    copyFileSync(src, dest);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (process.platform === 'win32' && (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES')) {
      const escaped = dest.replaceAll("'", "''");
      spawnSync('powershell', ['-NoProfile', '-Command', `Get-Process | Where-Object { $_.Path -ieq '${escaped}' } | Stop-Process -Force`], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 10_000,
      });
      try {
        copyFileSync(src, dest);
      } catch {
        throw new Error(`${binName} at ${dest} is in use and could not be replaced; stop it and run the installer again`);
      }
      return;
    }
    throw err;
  }
}

/**
 * Prepends `dir` to `currentPath` if not already present (case-insensitive on Windows).
 */
export function prependToPath(
  dir: string,
  currentPath: string | undefined,
  platform: NodeJS.Platform = process.platform,
): string {
  const sep = platform === 'win32' ? ';' : ':';
  const parts = (currentPath ?? '').split(sep).filter(Boolean);
  const norm = (p: string) => (platform === 'win32' ? p.replace(/[\\/]+$/, '').toLowerCase() : p.replace(/\/+$/, ''));
  const target = norm(dir);
  if (parts.some((p) => norm(p) === target)) {
    return currentPath ?? dir;
  }
  return [dir, ...parts].join(sep);
}

/**
 * Best-effort: adds `dir` to the Windows User PATH so future shells find `anvil`/`cast`. Never throws.
 */
export function persistWindowsUserPath(dir: string): void {
  if (process.platform !== 'win32') return;
  try {
    const escaped = dir.replaceAll("'", "''");
    const cmd = `$p=[Environment]::GetEnvironmentVariable('Path','User'); if(-not $p){$p=''}; $parts=$p -split ';' | Where-Object {$_}; if(-not ($parts | Where-Object {$_.TrimEnd('\\/') -ieq '${escaped}'.TrimEnd('\\/')})){ [Environment]::SetEnvironmentVariable('Path', (@('${escaped}') + $parts) -join ';', 'User') }`;
    spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', cmd], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 5_000,
    });
  } catch { /* non-fatal */ }
}

/**
 * Produces a clear diagnostic for binary execution failures on Windows/POSIX.
 */
export function diagnoseBinaryFailure(
  binPath: string,
  status: number | null,
  error?: Error,
  stderr?: string,
): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT' || !existsSync(binPath)) {
    return `${binPath} was not found (it may have been quarantined by Windows Defender or antivirus).`;
  }
  if (status === -1073741515 || status === 3221225781) {
    return `${binPath} failed with 0xC0000135 (missing Microsoft Visual C++ Redistributable x64). Install vc_redist.x64.exe from Microsoft and retry.`;
  }
  const detail = stderr?.trim() || error?.message || `exit code ${status ?? 'unknown'}`;
  return `${binPath} failed to run: ${detail}`;
}

/**
 * Verifies that `anvil` and `cast` exist in `foundryBinDir` and respond to `--version`.
 */
export function verifyFoundryBinaries(foundryBinDir: string): { ok: boolean; error?: string } {
  const ext = process.platform === 'win32' ? '.exe' : '';
  for (const name of [`anvil${ext}`, `cast${ext}`]) {
    const binPath = join(foundryBinDir, name);
    if (!existsSync(binPath)) {
      return { ok: false, error: diagnoseBinaryFailure(binPath, null) };
    }
    const res = spawnSync(binPath, ['--version'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10_000,
    });
    if (res.error || res.status !== 0) {
      return { ok: false, error: diagnoseBinaryFailure(binPath, res.status, res.error, res.stderr) };
    }
  }
  return { ok: true };
}

/**
 * Downloads, extracts, installs, and verifies Foundry (`anvil.exe`, `cast.exe`, `forge.exe`, `chisel.exe`) on Windows.
 */
export async function installFoundryWindows(
  download: (url: string, destPath: string) => Promise<string>,
): Promise<boolean> {
  const foundryBinDir = join(homedir(), '.foundry', 'bin');
  const tempRoot = mkdtempSync(join(tmpdir(), 'heimdall-foundry-'));
  const zipPath = join(tempRoot, 'foundry.zip');
  const extractDir = join(tempRoot, 'extracted');

  try {
    const urls = await resolveFoundryWindowsUrls();
    let downloaded = false;
    let lastDownloadErr = '';

    for (const url of urls) {
      try {
        statusLine('info', `Downloading Foundry from ${url}...`);
        await download(url, zipPath);
        downloaded = true;
        break;
      } catch (err) {
        lastDownloadErr = err instanceof Error ? err.message : String(err);
        try { unlinkSync(`${zipPath}.part`); } catch { /* ignore */ }
        try { unlinkSync(zipPath); } catch { /* ignore */ }
        statusLine('warn', `Download failed (${lastDownloadErr}); trying fallback...`);
      }
    }

    if (!downloaded) {
      statusLine('err', `Could not download Foundry: ${lastDownloadErr || 'all download URLs failed'}`);
      return false;
    }

    statusLine('info', 'Extracting Foundry archive...');
    const extRes = extractZipOnWindows(zipPath, extractDir);
    if (!extRes.ok) {
      statusLine('err', `Could not extract Foundry archive: ${extRes.error ?? 'unknown error'}`);
      return false;
    }

    const found = findExecutablesRecursive(extractDir, FOUNDRY_WINDOWS_BINS);
    for (const req of FOUNDRY_REQUIRED_BINS) {
      if (!found.has(req)) {
        statusLine('err', `Extracted Foundry archive is missing required binary ${req}.`);
        return false;
      }
    }

    mkdirSync(foundryBinDir, { recursive: true });
    for (const [lowerName, srcPath] of found.entries()) {
      const destPath = join(foundryBinDir, lowerName);
      copyBinarySafely(srcPath, destPath, lowerName);
    }

    process.env.PATH = prependToPath(foundryBinDir, process.env.PATH);
    persistWindowsUserPath(foundryBinDir);

    const check = verifyFoundryBinaries(foundryBinDir);
    if (!check.ok) {
      statusLine('err', check.error ?? 'Foundry binary verification failed.');
      return false;
    }

    statusLine('ok', `Foundry installed to ${foundryBinDir}`);
    return true;
  } catch (err) {
    statusLine('err', `Foundry installation failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  } finally {
    try { rmSync(tempRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
