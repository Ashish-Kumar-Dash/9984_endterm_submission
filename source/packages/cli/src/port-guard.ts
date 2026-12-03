import { spawnSync } from 'node:child_process';
import net from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Frees a local port held by a leftover process of this app (a crashed server, a Vite or Anvil the last run left
 * behind). Only our own processes are stopped: one whose command line runs from this checkout or uses ~/.acl. Any
 * other owner (the user's own Anvil, Hardhat or geth on 8545, another project's Vite on 5173) is reported, not killed.
 */

/** This checkout's `source/` folder: every process the app starts runs a file under it, or under ~/.acl. */
const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

export interface PortOwner {
  pid: number;
  command: string;
}

/**
 * Parses `netstat -ano -p tcp` output and returns unique positive PIDs listening on `port`, excluding `selfPid`.
 */
export function parseNetstatPids(output: string, port: number, selfPid = process.pid): number[] {
  const pids = new Set<number>();
  const suffix = `:${port}`;
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !/^TCP\s+/i.test(line)) continue;
    const parts = line.split(/\s+/);
    // Format: TCP <localAddr> <foreignAddr> <state> <pid>
    if (parts.length < 5) continue;
    const localAddr = parts[1]!;
    const state = parts[3]!;
    const pid = Number(parts[4]);
    if (!/^LISTENING$/i.test(state)) continue;
    if (!localAddr.endsWith(suffix)) continue;
    if (Number.isInteger(pid) && pid > 0 && pid !== selfPid) {
      pids.add(pid);
    }
  }
  return [...pids];
}

/**
 * Parses `lsof -nP -tiTCP:<port> -sTCP:LISTEN` output and returns unique positive PIDs excluding `selfPid`.
 */
export function parseLsofPids(output: string, selfPid = process.pid): number[] {
  const pids = new Set<number>();
  for (const rawLine of output.split(/\r?\n/)) {
    const pid = Number(rawLine.trim());
    if (Number.isInteger(pid) && pid > 0 && pid !== selfPid) {
      pids.add(pid);
    }
  }
  return [...pids];
}

/**
 * Finds PIDs listening on `port` using `netstat` (Windows) or `lsof` (POSIX).
 */
export function findPidsOnPort(port: number): number[] {
  if (process.platform === 'win32') {
    const res = spawnSync('netstat', ['-ano', '-p', 'tcp'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5_000,
    });
    const pids = !res.error && res.stdout ? parseNetstatPids(res.stdout, port) : [];
    if (pids.length > 0) return pids;
    const ps = spawnSync(
      'powershell',
      ['-NoProfile', '-Command', `(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue).OwningProcess`],
      { encoding: 'utf8', windowsHide: true, timeout: 5_000 },
    );
    return !ps.error && ps.stdout ? parseLsofPids(ps.stdout) : [];
  }
  const res = spawnSync('lsof', ['-nP', `-tiTCP:${port}`, '-sTCP:LISTEN'], {
    encoding: 'utf8',
    timeout: 5_000,
  });
  if (res.error || !res.stdout) return [];
  return parseLsofPids(res.stdout);
}

/** The command line of `pid`, or '' when it cannot be read. */
export function commandLineOf(pid: number): string {
  if (!Number.isInteger(pid) || pid <= 0) return '';
  if (process.platform === 'win32') {
    const res = spawnSync(
      'powershell',
      ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue).CommandLine`],
      { encoding: 'utf8', windowsHide: true, timeout: 5_000 },
    );
    return !res.error && res.stdout ? res.stdout.trim() : '';
  }
  const res = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 5_000 });
  return !res.error && res.stdout ? res.stdout.trim() : '';
}

/** Does this command line belong to this app: run from this checkout, or using ~/.acl (vault, Anvil state, models)? */
export function isOurCommand(command: string, appRoot: string = APP_ROOT): boolean {
  if (!command) return false;
  const norm = (s: string) => s.replace(/\\/g, '/').toLowerCase();
  const cmd = norm(command);
  return cmd.includes(norm(appRoot)) || cmd.includes('/.acl/') || /\bheimdall\b/.test(cmd);
}

/**
 * Stops a process (and its child tree on Windows). `force`: SIGKILL on POSIX; otherwise SIGTERM, so the process can
 * save its state (Anvil writes --state on exit) before the next round forces it.
 */
export function killProcessTree(pid: number, force = true): void {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', ...(force ? ['/F'] : [])], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 5_000,
    });
    return;
  }
  try {
    process.kill(pid, force ? 'SIGKILL' : 'SIGTERM');
  } catch { /* already exited */ }
}

/**
 * Checks whether `host:port` is currently bound (`EADDRINUSE`).
 */
export function isPortInUse(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', (err: NodeJS.ErrnoException) => {
      resolve(err.code === 'EADDRINUSE');
    });
    probe.once('listening', () => {
      probe.close(() => resolve(false));
    });
    probe.listen(port, host);
  });
}

/**
 * If `host:port` is in use by one of this app's own processes, stops it (politely first, then by force) and waits
 * until the port is free. A process that is not ours is left running and returned in `blockedBy`.
 */
export async function ensurePortFree(
  port: number,
  host = '127.0.0.1',
  timeoutMs = 4_000,
  deps?: { findPids?: (p: number) => number[]; killPid?: (pid: number, force: boolean) => void; commandOf?: (pid: number) => string; isOurs?: (command: string) => boolean },
): Promise<{ freed: boolean; killedPids: number[]; blockedBy: PortOwner[] }> {
  if (!(await isPortInUse(port, host))) {
    return { freed: false, killedPids: [], blockedBy: [] };
  }

  const findPids = deps?.findPids ?? findPidsOnPort;
  const killPid = deps?.killPid ?? killProcessTree;
  const commandOf = deps?.commandOf ?? commandLineOf;
  const isOurs = deps?.isOurs ?? ((c: string) => isOurCommand(c));
  const killed = new Set<number>();
  const blocked = new Map<number, PortOwner>();
  const killCurrent = (force: boolean) => {
    for (const pid of findPids(port)) {
      if (blocked.has(pid)) continue;
      const command = commandOf(pid);
      if (!isOurs(command)) {
        blocked.set(pid, { pid, command });
        continue;
      }
      killed.add(pid);
      killPid(pid, force);
    }
  };

  killCurrent(false);
  if (killed.size === 0) return { freed: false, killedPids: [], blockedBy: [...blocked.values()] };

  const deadline = Date.now() + timeoutMs;
  let forced = false;
  while (Date.now() < deadline) {
    if (!(await isPortInUse(port, host))) {
      return { freed: true, killedPids: [...killed], blockedBy: [...blocked.values()] };
    }
    if (!forced && deadline - Date.now() <= timeoutMs / 2) {
      forced = true;
      killCurrent(true);
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  return { freed: !(await isPortInUse(port, host)), killedPids: [...killed], blockedBy: [...blocked.values()] };
}

/** One line naming who holds a port this app needs, for a warning. */
export function describeBlockedPort(port: number, owners: readonly PortOwner[]): string {
  const who = owners.map((o) => `PID ${o.pid}${o.command ? ` (${o.command.slice(0, 80)})` : ''}`).join(', ');
  return `Port ${port} is used by ${who}, which is not part of this app, so it was left running. Stop it, or choose another port.`;
}
