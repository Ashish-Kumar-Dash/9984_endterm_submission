import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { basename, dirname, extname, join, normalize, resolve } from 'node:path';
import { dockerEnv, isWsl } from './detect.ts';
import { buildUiDist, ensureOllamaServing } from './installers.ts';
import { describeBlockedPort, ensurePortFree, killProcessTree } from './port-guard.ts';
import { startSpinner, statusLine } from './ui.ts';

const MIME: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
};

/**
 * Lightweight loopback-only static UI server for `packages/ui/dist` with `/api/*` reverse proxy to `apiPort`.
 */
export async function startStaticUiServer(distDir: string, apiPort = 8787, uiPort = 5173): Promise<Server> {
  const root = resolve(distDir);
  const server = createServer((req, res) => {
    const reqUrl = req.url ?? '/';
    const pathname = new URL(reqUrl, `http://127.0.0.1:${uiPort}`).pathname;

    if (pathname.startsWith('/api/')) {
      const proxy = httpRequest(
        {
          hostname: '127.0.0.1',
          port: apiPort,
          path: reqUrl,
          method: req.method,
          headers: { ...req.headers, host: `127.0.0.1:${apiPort}` },
        },
        (up) => {
          res.writeHead(up.statusCode ?? 502, up.headers);
          up.pipe(res);
        },
      );
      proxy.on('error', () => {
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'api_unavailable' }));
      });
      req.pipe(proxy);
      return;
    }

    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const safeRel = normalize(rel).replace(/^(\.\.(\/|\\|$))+/, '');
    let filePath = resolve(root, safeRel);
    if (!filePath.startsWith(root) || !existsSync(filePath) || statSync(filePath).isDirectory()) {
      filePath = resolve(root, 'index.html');
    }
    if (!existsSync(filePath)) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = extname(filePath).toLowerCase();
    res.writeHead(200, { 'content-type': MIME[ext] ?? 'application/octet-stream' });
    createReadStream(filePath).pipe(res);
  });

  const listen = () =>
    new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(uiPort, '127.0.0.1', resolveListen);
    });

  try {
    await listen();
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'EADDRINUSE') throw err;
    const freed = await ensurePortFree(uiPort);
    if (!freed.freed) {
      if (freed.blockedBy.length > 0) statusLine('warn', describeBlockedPort(uiPort, freed.blockedBy));
      throw err;
    }
    await listen();
  }
  return server;
}

async function waitForLlamaHealth(url: string, apiKey: string, timeoutMs = 90_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url.replace(/\/+$/, '')}/health`, {
        headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
        signal: AbortSignal.timeout(1_500),
      });
      if (res.ok) return true;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

/** The `[llama]` status lines of llama.ts in a chunk of its stdout; llama-server's own log lines are left out. */
export function llamaLines(chunk: string): string[] {
  return chunk.split(/\r?\n/).filter((l) => l.startsWith('[llama]'));
}

export function openUrlInBrowser(url: string): void {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else if (isWsl()) {
      const hasWslView = spawnSync('which', ['wslview'], { stdio: 'ignore' }).status === 0;
      if (hasWslView) {
        spawn('wslview', [url], { detached: true, stdio: 'ignore' }).unref();
      } else {
        spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      }
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch { /* ignore */ }
}

export interface LaunchOptions {
  appRoot: string;
  network: 'sepolia' | 'anvil';
  mode: 'ollama' | 'llamacpp' | 'stub';
  profile?: string;
  openBrowser: boolean;
}

/**
 * What the web UI bundle (packages/ui/dist) is built from, relative to the app root: the browser app, the modules it
 * imports from outside app/ (test/auto-rebuild.test.ts checks this list against app/'s imports), its build config,
 * and the lockfile. Server code, tests, docs and run output are not in the bundle: the server runs from source.
 */
export const UI_BUILD_INPUTS = [
  'packages/ui/app',
  'packages/ui/src/contact-name.ts',
  'packages/signer/src/adapter.ts',
  'packages/signer/src/metamask.ts',
  'packages/ui/vite.config.ts',
  'packages/ui/package.json',
  'packages/interfaces/src',
  'packages/help/src',
  'pnpm-lock.yaml',
] as const;

/** True when the UI bundle is missing, or one of its inputs changed after it was built. */
export function needsUiRebuild(appRoot: string, buildMarkerPath: string = join(appRoot, 'packages', 'ui', 'dist', 'index.html')): boolean {
  let builtMs: number;
  try {
    builtMs = statSync(buildMarkerPath).mtimeMs;
  } catch {
    return true;
  }
  const newer = (path: string): boolean => {
    let st;
    try {
      st = statSync(path);
    } catch {
      return false;
    }
    if (!st.isDirectory()) return st.mtimeMs > builtMs;
    return readdirSync(path).some((name) => newer(join(path, name)));
  };
  return UI_BUILD_INPUTS.some((rel) => newer(join(appRoot, rel)));
}

export async function launchApp(opts: LaunchOptions): Promise<void> {
  const distDir = join(opts.appRoot, 'packages', 'ui', 'dist');
  const distIndex = join(distDir, 'index.html');
  if (needsUiRebuild(opts.appRoot, distIndex)) {
    const had = existsSync(distIndex);
    if (had) statusLine('info', 'The web UI changed since it was built: rebuilding it...');
    const built = await buildUiDist(opts.appRoot);
    // A failed rebuild keeps the bundle that was there: the app still starts, as before this check existed.
    if (!built && !had) throw new Error('Failed to build UI bundle (`packages/ui/dist`).');
    if (!built) statusLine('warn', 'The web UI could not be rebuilt; starting with the earlier build.');
  }

  const apiPort = Number(process.env.ACL_API_PORT ?? 8787);
  const uiPort = 5173;
  const egressPort = Number(process.env.ACL_EGRESS_PORT ?? (opts.network === 'anvil' ? 8546 : 8545));
  const mcpBridgePort = Number(process.env.ACL_GATEWAY_PORT ?? 43123); // server.ts's MCP proposal bridge port
  const portsToFree = [...new Set([uiPort, apiPort, egressPort, mcpBridgePort])].filter(
    (p) => Number.isInteger(p) && p >= 1024 && p <= 65535,
  );
  for (const port of portsToFree) {
    const res = await ensurePortFree(port);
    if (res.killedPids.length > 0) {
      statusLine('warn', `Freed port ${port} (stopped a leftover Heimdall process, PID ${res.killedPids.join(', ')})`);
    }
    if (res.blockedBy.length > 0) statusLine('warn', describeBlockedPort(port, res.blockedBy));
  }

  const children: ChildProcess[] = [];
  let uiServer: Server | null = null;
  let stopping = false;

  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    for (const c of children) {
      if (c.pid) {
        // Our own children: a tree kill on Windows; SIGTERM elsewhere, so Anvil can save its state.
        killProcessTree(c.pid, process.platform === 'win32');
      } else {
        try { c.kill('SIGTERM'); } catch { /* ignore */ }
      }
    }
    try { uiServer?.close(); } catch { /* ignore */ }
  };

  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.once(sig, () => {
      shutdown();
      process.exit(0);
    });
  }

  if (opts.mode === 'ollama') {
    const ok = await ensureOllamaServing();
    if (!ok) throw new Error('Ollama is not running on 127.0.0.1:11434.');
  } else if (opts.mode === 'llamacpp') {
    const spin = startSpinner('Starting llama-server...');
    const llama = spawn(process.execPath, [join(opts.appRoot, 'packages', 'ui', 'scripts', 'llama.ts')], {
      cwd: opts.appRoot,
      stdio: 'pipe',
    });
    children.push(llama);
    llama.stderr?.on('data', (d: Buffer) => {
      const text = d.toString();
      if (text.includes('[llama]')) process.stderr.write(text);
    });
    // llama.ts reports device switches and the GPU fallback on stdout; show those lines. Reading the pipe also keeps it
    // from filling up and blocking llama.ts and llama-server, which share it.
    llama.stdout?.on('data', (d: Buffer) => {
      for (const line of llamaLines(d.toString())) process.stdout.write(`${line}\n`);
    });
    llama.on('exit', (code, signal) => {
      if (stopping) return;
      statusLine('err', `llama-server stopped (${signal ? `signal ${signal}` : `exit code ${code}`}): requests that need the model will fail. Restart heimdall.`);
    });
    const url = process.env.ACL_LLM_URL ?? 'http://127.0.0.1:8080';
    const key = process.env.ACL_LLM_API_KEY ?? '';
    const healthy = await waitForLlamaHealth(url, key, 90_000);
    if (!healthy) {
      spin.stop('✗ llama-server failed to start');
      shutdown();
      throw new Error('llama-server did not become healthy in time.');
    }
    spin.stop(`✓ llama-server listening on ${url}`);
  }

  uiServer = await startStaticUiServer(distDir, apiPort, uiPort);
  statusLine('ok', `UI server listening on http://127.0.0.1:${uiPort}`);

  const appArgs = [join(opts.appRoot, 'packages', 'ui', 'scripts', 'app.ts'), opts.network];
  if (opts.mode === 'stub') appArgs.push('--stub');
  if (opts.profile) appArgs.push('--profile', opts.profile);

  const appProc = spawn(process.execPath, appArgs, {
    cwd: opts.appRoot,
    stdio: ['inherit', 'pipe', 'pipe'],
  });
  children.push(appProc);

  let opened = false;
  const handleOut = (chunk: Buffer, isErr: boolean) => {
    const text = chunk.toString();
    (isErr ? process.stderr : process.stdout).write(text);
    if (!opened) {
      const m = /(http:\/\/127\.0\.0\.1:\d+\/#token=[0-9a-f]+)/i.exec(text);
      if (m?.[1]) {
        opened = true;
        console.log('');
        statusLine('ok', `Heimdall is ready (${opts.network} · ${opts.mode})`);
        statusLine('info', `Open UI: ${m[1]}`);
        if (opts.network === 'sepolia') {
          statusLine('info', 'MetaMask gateway RPC: http://127.0.0.1:8545');
        }
        statusLine('info', 'Press Ctrl+C to stop all services cleanly.');
        console.log('');
        if (opts.openBrowser) openUrlInBrowser(m[1]);
      }
    }
  };

  appProc.stdout?.on('data', (c: Buffer) => handleOut(c, false));
  appProc.stderr?.on('data', (c: Buffer) => handleOut(c, true));

  await new Promise<void>((resolveDone) => {
    appProc.on('exit', () => {
      shutdown();
      resolveDone();
    });
  });
}

export function getDockerUiUrl(dockerBin: string): string | null {
  try {
    const r = spawnSync(dockerBin, ['logs', '--tail', '200', 'mp2-acl'], {
      encoding: 'utf8',
      timeout: 5_000,
      env: dockerEnv(dockerBin),
      windowsHide: true,
    });
    const text = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
    const matches = [...text.matchAll(/http:\/\/127\.0\.0\.1:5173\/#token=[0-9a-f]+/gi)];
    return matches.at(-1)?.[0] ?? null;
  } catch {
    return null;
  }
}

export async function startDockerBackground(opts: {
  appRoot: string;
  dockerBin: string;
  network: 'sepolia' | 'anvil';
  modelPath?: string;
  rebuild?: boolean;
}): Promise<{ url: string | null }> {
  const env: NodeJS.ProcessEnv = {
    ...dockerEnv(opts.dockerBin),
    ACL_NETWORK: opts.network,
  };
  if (opts.modelPath && existsSync(opts.modelPath)) {
    env.ACL_MODELS_DIR = dirname(opts.modelPath);
    env.ACL_MODEL_NAME = basename(opts.modelPath);
  }

  let needsBuild = Boolean(opts.rebuild);
  if (!needsBuild) {
    const img = spawnSync(opts.dockerBin, ['image', 'inspect', 'mp2-acl'], {
      stdio: 'ignore',
      env,
      windowsHide: true,
    });
    needsBuild = img.status !== 0;
  }

  const args = ['compose', '-f', 'docker/compose.yml', 'up', '-d', ...(needsBuild ? ['--build'] : [])];
  statusLine('info', needsBuild ? 'Building and starting mp2-acl Docker container in background...' : 'Starting mp2-acl Docker container in background...');

  const code = await new Promise<number>((resolveCode) => {
    const child = spawn(opts.dockerBin, args, {
      cwd: opts.appRoot,
      env,
      stdio: 'inherit',
    });
    child.on('error', () => resolveCode(1));
    child.on('exit', (c) => resolveCode(c ?? 1));
  });
  if (code !== 0) throw new Error('`docker compose up -d` failed.');

  const spin = startSpinner('Waiting for Heimdall inside mp2-acl container...');
  let url: string | null = null;
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    url = getDockerUiUrl(opts.dockerBin);
    if (url) break;
    await new Promise((r) => setTimeout(r, 1_500));
  }
  spin.stop(url ? `✓ Container mp2-acl is running in background (${url})` : '! Container started; check logs for the #token= URL.');
  return { url };
}

export async function streamDockerLogs(dockerBin: string): Promise<void> {
  statusLine('info', 'Streaming mp2-acl logs (press Ctrl+C to return to the CLI menu)...');
  console.log('');
  await new Promise<void>((resolveDone) => {
    const child = spawn(dockerBin, ['logs', '-f', '--tail', '80', 'mp2-acl'], {
      env: dockerEnv(dockerBin),
      stdio: 'inherit',
    });
    const onSigint = () => {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
    };
    process.once('SIGINT', onSigint);
    child.on('exit', () => {
      process.removeListener('SIGINT', onSigint);
      resolveDone();
    });
  });
}

export async function stopDockerBackground(appRoot: string, dockerBin: string): Promise<boolean> {
  const spin = startSpinner('Stopping mp2-acl Docker container...');
  const code = await new Promise<number>((resolveCode) => {
    const child = spawn(dockerBin, ['compose', '-f', 'docker/compose.yml', 'down'], {
      cwd: appRoot,
      env: dockerEnv(dockerBin),
      stdio: 'ignore',
    });
    child.on('error', () => resolveCode(1));
    child.on('exit', (c) => resolveCode(c ?? 1));
  });
  spin.stop(code === 0 ? '✓ Container mp2-acl stopped.' : '✗ Could not stop container.');
  return code === 0;
}
