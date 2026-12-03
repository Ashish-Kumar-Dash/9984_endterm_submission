import { spawnSync } from 'node:child_process';
import net from 'node:net';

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

/**
 * Forcefully terminates a process (and its child tree on Windows).
 */
export function killProcessTree(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 5_000,
    });
    return;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return;
  }
  try {
    process.kill(pid, 'SIGKILL');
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
 * If `host:port` is in use, forcefully stops the listening process(es) and waits until the port is free.
 */
export async function ensurePortFree(
  port: number,
  host = '127.0.0.1',
  timeoutMs = 4_000,
  deps?: { findPids?: (p: number) => number[]; killPid?: (pid: number) => void },
): Promise<{ freed: boolean; killedPids: number[] }> {
  if (!(await isPortInUse(port, host))) {
    return { freed: false, killedPids: [] };
  }

  const findPids = deps?.findPids ?? findPidsOnPort;
  const killPid = deps?.killPid ?? killProcessTree;
  const killed = new Set<number>();
  const killCurrent = () => {
    for (const pid of findPids(port)) {
      killed.add(pid);
      killPid(pid);
    }
  };

  killCurrent();

  const deadline = Date.now() + timeoutMs;
  let retriedFind = false;
  while (Date.now() < deadline) {
    if (!(await isPortInUse(port, host))) {
      return { freed: true, killedPids: [...killed] };
    }
    if (!retriedFind && deadline - Date.now() <= timeoutMs / 2) {
      retriedFind = true;
      killCurrent();
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  return { freed: !(await isPortInUse(port, host)), killedPids: [...killed] };
}
