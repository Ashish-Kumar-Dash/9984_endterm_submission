/**
 * Starts the local Tor daemon for the application if not already listening on port 9050.
 */
import { spawn } from 'node:child_process';
import net from 'node:net';
import { existsSync } from 'node:fs';
import { resolve, join } from 'node:path';

const DEFAULT_SOCKS_PORT = 9050;
const repoRoot = resolve(import.meta.dirname, '../../..');
const torBin = join(repoRoot, '.cache/tor/bin/tor.exe');
const torrc = join(repoRoot, '.cache/tor/torrc');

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

  if (!existsSync(torBin)) {
    // Thrown, not process.exit: the app launcher calls this too and must keep running (Tor fails closed in the gateway).
    throw new Error(`Tor binary not found at ${torBin}. Install Tor and start it on 127.0.0.1:${DEFAULT_SOCKS_PORT}, or put tor.exe there.`);
  }

  console.log(`[tor] Launching Tor daemon on 127.0.0.1:${DEFAULT_SOCKS_PORT}...`);
  const child = spawn(torBin, ['-f', torrc], {
    cwd: repoRoot,
    stdio: 'ignore',
    detached: true,
    windowsHide: true,
  });

  child.unref();

  // Wait for port to become ready
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (await isTorListening(DEFAULT_SOCKS_PORT)) {
      console.log(`[tor] Tor SOCKS5 daemon is now listening on 127.0.0.1:${DEFAULT_SOCKS_PORT}`);
      return;
    }
  }

  console.warn(`[tor] Tor launched, but port ${DEFAULT_SOCKS_PORT} did not respond within 10 seconds.`);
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
