import { spawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { ensurePortFree, findPidsOnPort, isOurCommand, isPortInUse, parseLsofPids, parseNetstatPids } from '../src/free-port.ts';

const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) {
    try { child.kill('SIGKILL'); } catch { /* already dead */ }
  }
});

describe('port-freeing helpers', () => {
  it('parses Windows netstat LISTENING rows across IPv4/IPv6 and ignores non-LISTENING or selfPid', () => {
    const sample = [
      '  Proto  Local Address          Foreign Address        State           PID',
      '  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       1234',
      '  TCP    0.0.0.0:5173           0.0.0.0:0              LISTENING       5678',
      '  TCP    [::1]:5173             [::]:0                 LISTENING       1234',
      '  TCP    127.0.0.1:5173         127.0.0.1:54321        ESTABLISHED     9999',
      '  TCP    127.0.0.1:5173         127.0.0.1:54322        TIME_WAIT       0',
      '  TCP    127.0.0.1:51730        0.0.0.0:0              LISTENING       4321',
      `  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       ${process.pid}`,
    ].join('\r\n');

    expect(parseNetstatPids(sample, 5173)).toEqual([1234, 5678]);
  });

  it('parses lsof PIDs, deduplicates, and excludes selfPid', () => {
    const sample = `101\n202\n101\n${process.pid}\n\n`;
    expect(parseLsofPids(sample)).toEqual([101, 202]);
  });

  it('forcefully frees an occupied 127.0.0.1 port held by another process', async () => {
    const child = spawn(
      process.execPath,
      [
        '-e',
        'const net = require("node:net"); const s = net.createServer(); s.listen(0, "127.0.0.1", () => { console.log(s.address().port); }); setInterval(() => {}, 10000);',
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    children.push(child);

    const port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('child did not print port')), 5_000);
      child.stdout!.once('data', (chunk: Buffer) => {
        clearTimeout(timer);
        resolve(Number(chunk.toString().trim()));
      });
      child.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    expect(port).toBeGreaterThan(0);
    expect(await isPortInUse(port)).toBe(true);

    // The child runs `node -e`, not a file of this checkout, so the test says it is ours.
    const osPids = findPidsOnPort(port);
    const result =
      osPids.length > 0
        ? await ensurePortFree(port, '127.0.0.1', 4_000, { isOurs: () => true })
        : await ensurePortFree(port, '127.0.0.1', 4_000, {
            findPids: () => [child.pid!],
            killPid: (pid) => {
              try { process.kill(pid, 'SIGKILL'); } catch { /* already dead */ }
            },
            isOurs: () => true,
          });
    expect(result.freed).toBe(true);
    expect(result.killedPids).toContain(child.pid!);
    expect(await isPortInUse(port)).toBe(false);

    // Confirm a new server can immediately bind the same port.
    await new Promise<void>((resolve, reject) => {
      const s = net.createServer();
      s.once('error', reject);
      s.listen(port, '127.0.0.1', () => s.close(() => resolve()));
    });
  });

  it('leaves a process that is not this app running, and names it', async () => {
    const server = net.createServer();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as net.AddressInfo).port;
    const killed: number[] = [];
    const result = await ensurePortFree(port, '127.0.0.1', 500, {
      findPids: () => [4242],
      commandOf: () => 'anvil --port 8545',
      killPid: (pid) => killed.push(pid),
    });
    expect(result).toEqual({ freed: false, killedPids: [], blockedBy: [{ pid: 4242, command: 'anvil --port 8545' }] });
    expect(killed).toEqual([]);
    expect(await isPortInUse(port)).toBe(true);
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('counts a process as ours only when it runs from this checkout or uses ~/.acl', () => {
    expect(isOurCommand(String.raw`node C:\dev\MP2\source\packages\ui\src\server.ts`, 'C:/dev/MP2/source')).toBe(true);
    expect(isOurCommand('/usr/bin/node /home/u/MP2/source/node_modules/vite/bin/vite.js', '/home/u/MP2/source')).toBe(true);
    expect(isOurCommand('anvil --port 8545 --state /home/u/.acl/anvil-state.json', '/x')).toBe(true);
    expect(isOurCommand('anvil --port 8545', '/home/u/MP2/source')).toBe(false);
    expect(isOurCommand('node /home/u/other-project/node_modules/vite/bin/vite.js', '/home/u/MP2/source')).toBe(false);
    expect(isOurCommand('', '/x')).toBe(false);
  });
});
