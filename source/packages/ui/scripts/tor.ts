/**
 * Starts the local Tor daemon for the application if not already listening on port 9050.
 */
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, join } from 'node:path';

const DEFAULT_SOCKS_PORT = 9050;
const repoRoot = resolve(import.meta.dirname, '../../..');
const torrc = join(repoRoot, '.cache/tor/torrc');
const torDataDir = join(repoRoot, '.cache/tor/data');

/**
 * Where a tor binary may be, in order. Keep in step with `torCandidates` in packages/cli/src/detect.ts:
 * TOR_BIN, the repo cache, the CLI's ~/.acl/bin (and the Tor Browser it installs there on Windows),
 * Tor Browser's default Windows folder. PATH is searched after these.
 */
export function torCandidates(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): string[] {
  const exe = platform === 'win32' ? 'tor.exe' : 'tor';
  const out: string[] = [];
  if (env.TOR_BIN) out.push(env.TOR_BIN);
  out.push(join(repoRoot, '.cache/tor/bin', exe));
  out.push(join(home, '.acl', 'bin', exe));
  if (platform === 'win32') {
    const inBrowser = ['Browser', 'TorBrowser', 'Tor', 'tor.exe'];
    out.push(join(home, '.acl', 'bin', 'tor-browser', ...inBrowser));
    out.push(join(home, 'Desktop', 'Tor Browser', ...inBrowser));
    // The Tor Expert Bundle unpacked to C:\tor (its archive holds tor\tor.exe).
    const drive = env.SystemDrive || 'C:';
    out.push(join(`${drive}\\`, 'tor', 'tor.exe'), join(`${drive}\\`, 'tor', 'tor', 'tor.exe'));
  }
  return out;
}

export function findTorBinary(): string | null {
  for (const p of torCandidates()) if (existsSync(p)) return p;
  const locator = process.platform === 'win32' ? 'where.exe' : 'which';
  const r = spawnSync(locator, ['tor'], { encoding: 'utf8', timeout: 4000, windowsHide: true });
  const first = r.status === 0 ? r.stdout.split(/\r?\n/)[0]?.trim() : '';
  return first || null;
}

const START_TOR_HINT =
  `Start Tor yourself so it listens on 127.0.0.1:${DEFAULT_SOCKS_PORT}: ` +
  'Windows: run tor.exe from the Tor Expert Bundle or from Tor Browser\'s Browser\\TorBrowser\\Tor folder with ' +
  `--SocksPort 127.0.0.1:${DEFAULT_SOCKS_PORT}, or set TOR_BIN to it; macOS: brew install tor && brew services start tor; ` +
  'Linux: sudo apt install tor (the service starts on 9050). Tor Browser itself listens on 9150, not 9050.';

function parseSocksPort(proxyUrl?: string): number {
  if (!proxyUrl) return DEFAULT_SOCKS_PORT;
  try {
    const port = Number(new URL(proxyUrl).port);
    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : DEFAULT_SOCKS_PORT;
  } catch {
    return DEFAULT_SOCKS_PORT;
  }
}

export async function isTorListening(port = DEFAULT_SOCKS_PORT): Promise<boolean> {
  return new Promise<boolean>((res) => {
    const s = net.connect({ host: '127.0.0.1', port, timeout: 1000 });
    s.once('connect', () => { s.destroy(); res(true); });
    s.once('error', () => { s.destroy(); res(false); });
    s.once('timeout', () => { s.destroy(); res(false); });
  });
}

let inFlightLaunch: Promise<void> | null = null;

async function ensureTorForPort(port: number): Promise<void> {
  if (await isTorListening(port)) {
    console.log(`[tor] Tor SOCKS5 daemon is already running and listening on 127.0.0.1:${port}`);
    return;
  }
  if (port !== DEFAULT_SOCKS_PORT) {
    throw new Error(`Tor is not listening on 127.0.0.1:${port}. Start your custom Tor proxy there or reset tor_proxy to 127.0.0.1:${DEFAULT_SOCKS_PORT}.`);
  }

  const torBin = findTorBinary();
  if (!torBin) {
    // Thrown, not process.exit: the app launcher calls this too and must keep running (Tor fails closed in the gateway).
    throw new Error(`No tor binary found (checked TOR_BIN, .cache/tor/bin, ~/.acl/bin, Tor Browser, C:\tor, PATH). ${START_TOR_HINT}`);
  }

  // A torrc in .cache/tor wins; otherwise the SOCKS port and a data folder of the app's own are passed directly,
  // so a system or Tor Browser tor needs no config file.
  let args: string[];
  if (existsSync(torrc)) {
    args = ['-f', torrc];
  } else {
    mkdirSync(torDataDir, { recursive: true });
    args = ['--SocksPort', `127.0.0.1:${DEFAULT_SOCKS_PORT}`, '--DataDirectory', torDataDir];
  }

  console.log(`[tor] Launching ${torBin} on 127.0.0.1:${DEFAULT_SOCKS_PORT}...`);
  let child;
  try {
    child = spawn(torBin, args, { cwd: repoRoot, stdio: 'ignore', detached: true, windowsHide: true });
  } catch (e) {
    throw new Error(`Could not run ${torBin}: ${(e as Error).message}. ${START_TOR_HINT}`);
  }

  // Without a listener a failed spawn (EACCES, a stale TOR_BIN) would be an uncaught error and stop the server.
  child.on('error', (e) => console.warn(`[tor] Could not run ${torBin}: ${e.message}. ${START_TOR_HINT}`));
  child.unref();

  // Wait for port to become ready
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (await isTorListening(DEFAULT_SOCKS_PORT)) {
      console.log(`[tor] Tor SOCKS5 daemon is now listening on 127.0.0.1:${DEFAULT_SOCKS_PORT}`);
      return;
    }
  }

  console.warn(`[tor] Tor launched, but port ${DEFAULT_SOCKS_PORT} did not respond within 10 seconds. ${START_TOR_HINT}`);
}

export async function ensureTor(proxyUrl?: string): Promise<void> {
  const port = parseSocksPort(proxyUrl);
  if (port === DEFAULT_SOCKS_PORT && inFlightLaunch) return inFlightLaunch;
  const work = ensureTorForPort(port);
  if (port === DEFAULT_SOCKS_PORT) {
    inFlightLaunch = work.finally(() => {
      inFlightLaunch = null;
    });
    return inFlightLaunch;
  }
  return work;
}

import { pathToFileURL } from 'node:url';

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  ensureTor().catch((e: Error) => {
    console.error(`[tor] ${e.message}`);
    process.exit(1);
  });
}
