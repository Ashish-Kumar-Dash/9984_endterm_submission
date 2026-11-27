/**
 * Starts the local Tor daemon for the application if not already listening on port 9050.
 */
import { spawn } from 'node:child_process';
import net from 'node:net';
import { existsSync } from 'node:fs';
import { resolve, join } from 'node:path';

const SOCKS_PORT = 9050;
const repoRoot = resolve(import.meta.dirname, '../../..');
const torBin = join(repoRoot, '.cache/tor/bin/tor.exe');
const torrc = join(repoRoot, '.cache/tor/torrc');

export async function isTorListening(): Promise<boolean> {
  return new Promise<boolean>((res) => {
    const s = net.connect({ host: '127.0.0.1', port: SOCKS_PORT, timeout: 1000 });
    s.once('connect', () => { s.destroy(); res(true); });
    s.once('error', () => { s.destroy(); res(false); });
    s.once('timeout', () => { s.destroy(); res(false); });
  });
}

export async function ensureTor(): Promise<void> {
  if (await isTorListening()) {
    console.log(`[tor] Tor SOCKS5 daemon is already running and listening on 127.0.0.1:${SOCKS_PORT}`);
    return;
  }

  if (!existsSync(torBin)) {
    // Thrown, not process.exit: the app launcher calls this too and must keep running (Tor fails closed in the gateway).
    throw new Error(`Tor binary not found at ${torBin}. Install Tor and start it on 127.0.0.1:${SOCKS_PORT}, or put tor.exe there.`);
  }

  console.log(`[tor] Launching Tor daemon on 127.0.0.1:${SOCKS_PORT}...`);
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
    if (await isTorListening()) {
      console.log(`[tor] Tor SOCKS5 daemon is now listening on 127.0.0.1:${SOCKS_PORT}`);
      return;
    }
  }

  console.warn(`[tor] Tor launched, but port ${SOCKS_PORT} did not respond within 10 seconds.`);
}

import { pathToFileURL } from 'node:url';

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  ensureTor().catch((e: Error) => {
    console.error(`[tor] ${e.message}`);
    process.exit(1);
  });
}
