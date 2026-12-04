import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir, totalmem } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { binDir, homeEnvPath, modelsDir } from './catalog.ts';
import { parseEnvText } from './config-writer.ts';

export type DockerReason =
  | 'ok'
  | 'not_installed'
  | 'wsl_integration_disabled'
  | 'permission_denied'
  | 'daemon_stopped'
  | 'compose_missing';

export interface EnvReport {
  platform: NodeJS.Platform;
  arch: string;
  ramGb: number;
  node: { version: string; ok: boolean };
  pnpm: { version: string | null; ok: boolean };
  packagesInstalled: boolean;
  uiBuilt: boolean;
  gpu: { detected: boolean; name: string | null };
  ollama: { installed: boolean; bin: string | null; running: boolean; models: string[] };
  llamaCpp: { installed: boolean; bin: string | null; version: string | null; localModels: string[] };
  foundry: { installed: boolean; anvil: string | null; cast: string | null };
  tor: { installed: boolean; running: boolean };
  docker: {
    installed: boolean;
    running: boolean;
    containerRunning: boolean;
    bin: string | null;
    reason: DockerReason;
    viaWindowsInterop: boolean;
    wsl: boolean;
  };
  git: {
    isRepo: boolean;
    repoRoot: string | null;
    branch: string | null;
    aheadOfMain: number;
    dirty: boolean;
    hasLocalChanges: boolean;
  };
  envFile: { path: string; exists: boolean; values: Record<string, string> };
}

function runGit(cwd: string, args: string[]): { ok: boolean; out: string } {
  try {
    const r = spawnSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      timeout: 4_000,
      windowsHide: true,
    });
    return { ok: r.status === 0, out: `${r.stdout ?? ''}`.trim() };
  } catch {
    return { ok: false, out: '' };
  }
}

export function detectGitStatus(appRoot: string): EnvReport['git'] {
  const top = runGit(appRoot, ['rev-parse', '--show-toplevel']);
  if (!top.ok || !top.out) {
    return { isRepo: false, repoRoot: null, branch: null, aheadOfMain: 0, dirty: false, hasLocalChanges: false };
  }
  const repoRoot = top.out;
  const br = runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const branch = br.ok && br.out ? br.out : null;

  let aheadOfMain = 0;
  const originAhead = runGit(repoRoot, ['rev-list', '--count', 'origin/main..HEAD']);
  if (originAhead.ok && /^\d+$/.test(originAhead.out)) {
    aheadOfMain = Number.parseInt(originAhead.out, 10);
  } else {
    const localAhead = runGit(repoRoot, ['rev-list', '--count', 'main..HEAD']);
    if (localAhead.ok && /^\d+$/.test(localAhead.out)) {
      aheadOfMain = Number.parseInt(localAhead.out, 10);
    }
  }

  const st = runGit(repoRoot, ['status', '--porcelain']);
  const dirty = st.ok && st.out.length > 0;
  const hasLocalChanges = (branch !== null && branch !== 'main') || aheadOfMain > 0 || dirty;
  return { isRepo: true, repoRoot, branch, aheadOfMain, dirty, hasLocalChanges };
}

export const WIN_DOCKER_EXE = 'C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe';
export const WSL_WIN_DOCKER_EXE = '/mnt/c/Program Files/Docker/Docker/resources/bin/docker.exe';

/**
 * Returns true when running inside Windows Subsystem for Linux (WSL1 or WSL2).
 */
export function isWsl(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  procVersion?: string,
): boolean {
  if (platform !== 'linux') return false;
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;
  try {
    const ver = procVersion ?? readFileSync('/proc/version', 'utf8');
    return /microsoft|wsl/i.test(ver);
  } catch {
    return false;
  }
}

/**
 * Classifies a failed `docker version` probe into an actionable reason.
 */
export function classifyDockerProbeError(stderr: string, stdout = ''): DockerReason {
  const combined = `${stdout}\n${stderr}`;
  if (/could not be found in this wsl 2 distro|wsl integration/i.test(combined)) {
    return 'wsl_integration_disabled';
  }
  if (/permission denied/i.test(combined)) {
    return 'permission_denied';
  }
  return 'daemon_stopped';
}

/**
 * Appends `entries` to `WSLENV` without duplicating variables (comparing base name before `/`).
 */
export function buildWslEnv(existingWslEnv: string | undefined, entries: readonly string[]): string {
  const parts = (existingWslEnv ?? '').split(':').filter(Boolean);
  const seen = new Set(parts.map((p) => p.split('/')[0]!));
  for (const entry of entries) {
    const name = entry.split('/')[0]!;
    if (!seen.has(name)) {
      seen.add(name);
      parts.push(entry);
    }
  }
  return parts.join(':');
}

export function dockerEnv(bin: string | null, extraWslEnvVars: readonly string[] = []): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (bin) {
    const dir = dirname(bin);
    const cur = env.PATH ?? '';
    if (!cur.split(delimiter).includes(dir)) {
      env.PATH = `${dir}${delimiter}${cur}`;
    }
    if (/\.exe$/i.test(bin) && process.platform === 'linux') {
      env.WSLENV = buildWslEnv(env.WSLENV, ['ACL_NETWORK', 'ACL_MODELS_DIR/p', 'ACL_MODEL_NAME', ...extraWslEnvVars]);
    }
  }
  return env;
}

export function nodeSupported(version: string): boolean {
  const parts = version.replace(/^v/, '').split('.').map(Number);
  const maj = parts[0] ?? 0;
  const min = parts[1] ?? 0;
  return maj >= 25 ? maj < 27 : maj === 24 && min >= 15;
}

function quoteCmdArg(arg: string): string {
  if (!/[\s"&|<>^()%!]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

export function resolveSpawn(
  cmd: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
): { file: string; args: string[]; windowsVerbatimArguments?: boolean } {
  if (platform !== 'win32') return { file: cmd, args };
  const isCmdShim = /\.(?:cmd|bat)$/i.test(cmd) || /^(?:pnpm|corepack|npm|npx)$/i.test(cmd);
  if (!isCmdShim) return { file: cmd, args };
  const line = [cmd, ...args].map(quoteCmdArg).join(' ');
  return {
    file: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${line}"`],
    windowsVerbatimArguments: true,
  };
}

function runText(cmd: string, args: string[], timeout = 8_000): string | null {
  try {
    const spec = resolveSpawn(cmd, args);
    const r = spawnSync(spec.file, spec.args, {
      encoding: 'utf8',
      timeout,
      shell: false,
      windowsHide: true,
      ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    if (r.status !== 0) return null;
    return `${r.stdout ?? ''}`.trim() || `${r.stderr ?? ''}`.trim() || '';
  } catch {
    return null;
  }
}

function findCommand(name: string, extraPaths: string[] = []): string | null {
  for (const p of extraPaths) {
    if (p && existsSync(p)) return p;
  }
  const locator = process.platform === 'win32' ? 'where.exe' : 'which';
  const out = runText(locator, [name], 4_000);
  if (!out) return null;
  const first = out.split(/\r?\n/)[0]?.trim();
  return first || null;
}

/** Folder `installTor` gives winget for Tor Browser on Windows. */
export const torBrowserDir = (): string => join(binDir(), 'tor-browser');

/**
 * Where a tor binary may be, before PATH. Keep in step with `torCandidates` in packages/ui/scripts/tor.ts,
 * which starts the binary these find (it also checks the repo's .cache/tor, which only the app knows).
 */
export function torCandidates(env: Readonly<Record<string, string | undefined>>): string[] {
  const exe = process.platform === 'win32' ? 'tor.exe' : 'tor';
  const out: string[] = [];
  if (env.TOR_BIN) out.push(env.TOR_BIN);
  out.push(join(binDir(), exe));
  if (process.platform === 'win32') {
    const inBrowser = ['Browser', 'TorBrowser', 'Tor', 'tor.exe'];
    out.push(join(torBrowserDir(), ...inBrowser));
    out.push(join(homedir(), 'Desktop', 'Tor Browser', ...inBrowser));
    // The Tor Expert Bundle unpacked to C:\tor (its archive holds tor\tor.exe).
    const drive = env.SystemDrive || 'C:';
    out.push(join(`${drive}\\`, 'tor', 'tor.exe'), join(`${drive}\\`, 'tor', 'tor', 'tor.exe'));
  }
  return out;
}

function findLlamaServer(env: Readonly<Record<string, string | undefined>>): string | null {
  const exe = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  const extra: string[] = [];
  if (env.ACL_LLAMA_SERVER) extra.push(env.ACL_LLAMA_SERVER);
  extra.push(join(binDir(), exe));
  if (process.platform === 'win32' && env.LOCALAPPDATA) {
    const pkgs = join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Packages');
    if (existsSync(pkgs)) {
      try {
        for (const d of readdirSync(pkgs)) {
          if (d.startsWith('ggml.llamacpp_')) {
            extra.push(join(pkgs, d, 'llama-server.exe'));
          }
        }
      } catch { /* ignore */ }
    }
  }
  return findCommand(exe, extra);
}

function findOllamaBin(env: Readonly<Record<string, string | undefined>>): string | null {
  const exe = process.platform === 'win32' ? 'ollama.exe' : 'ollama';
  const extra: string[] = [];
  if (process.platform === 'win32' && env.LOCALAPPDATA) {
    extra.push(join(env.LOCALAPPDATA, 'Programs', 'Ollama', 'ollama.exe'));
  }
  if (process.platform === 'darwin') {
    extra.push('/Applications/Ollama.app/Contents/Resources/ollama', '/opt/homebrew/bin/ollama', '/usr/local/bin/ollama');
  }
  return findCommand(exe, extra);
}

const INTEGRATED_GPU = /\b(intel\(r\)\s+(uhd|hd|iris)|iris\(r\)|radeon\(tm\)\s+graphics|integrated|llvmpipe|microsoft basic)/i;

function detectDiscreteGpu(llamaBin: string | null): { detected: boolean; name: string | null } {
  const nv = runText('nvidia-smi', ['--query-gpu=name', '--format=csv,noheader'], 4_000);
  if (nv) {
    const first = nv.split(/\r?\n/)[0]?.trim();
    if (first) return { detected: true, name: first };
  }
  if (llamaBin) {
    try {
      const r = spawnSync(llamaBin, ['--list-devices'], { encoding: 'utf8', timeout: 10_000, windowsHide: true });
      const text = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
      for (const line of text.split(/\r?\n/)) {
        const m = /^\s*[A-Za-z]+\d+:\s+(.+?)\s+\((\d+)\s*MiB/.exec(line);
        if (m && !INTEGRATED_GPU.test(m[1]!)) return { detected: true, name: m[1]!.trim() };
      }
    } catch { /* ignore */ }
  }
  if (process.platform === 'darwin') {
    const sp = runText('system_profiler', ['SPDisplaysDataType'], 5_000);
    if (sp && /Apple M\d|Radeon Pro|NVIDIA/i.test(sp)) {
      const match = /Chipset Model:\s*(.+)/.exec(sp);
      return { detected: true, name: match?.[1]?.trim() ?? 'Apple Silicon / Discrete GPU' };
    }
  } else if (process.platform === 'win32') {
    const psOut = runText(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', '(Get-CimInstance Win32_VideoController).Name'],
      5_000,
    );
    if (psOut) {
      for (const line of psOut.split(/\r?\n/)) {
        const name = line.trim();
        if (name && !INTEGRATED_GPU.test(name)) return { detected: true, name };
      }
    }
  }
  return { detected: false, name: null };
}

async function fetchJson<T>(url: string, timeoutMs = 1_500): Promise<T | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export function activeEnvPath(appRoot: string): string {
  const repoEnv = join(appRoot, '.env');
  if (existsSync(repoEnv)) return repoEnv;
  return homeEnvPath();
}

export async function detectEnvironment(appRoot: string): Promise<EnvReport> {
  const env = process.env;
  const envPath = activeEnvPath(appRoot);
  const envExists = existsSync(envPath);
  const envValues = envExists ? parseEnvText(readFileSync(envPath, 'utf8')) : {};

  const pnpmFromUa = /pnpm\/(\S+)/.exec(env.npm_config_user_agent ?? '')?.[1] ?? null;
  const pnpmVer = pnpmFromUa ?? runText('corepack', ['pnpm', '--version'], 5_000) ?? runText('pnpm', ['--version'], 5_000);

  const llamaBin = findLlamaServer(env);
  let llamaVer: string | null = null;
  if (llamaBin) {
    try {
      const r = spawnSync(llamaBin, ['--version'], { encoding: 'utf8', timeout: 5_000, windowsHide: true });
      const text = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
      llamaVer = text.match(/version:\s*(\S+)/)?.[1] ?? (r.status === 0 ? text.trim().split(/\r?\n/)[0] ?? 'installed' : null);
    } catch { /* ignore */ }
  }

  const localModels: string[] = [];
  const mDir = modelsDir();
  if (existsSync(mDir)) {
    try {
      for (const f of readdirSync(mDir)) {
        if (f.endsWith('.gguf')) localModels.push(join(mDir, f));
      }
    } catch { /* ignore */ }
  }

  const ollamaBin = findOllamaBin(env);
  const ollamaUrl = envValues.ACL_LLM_PROVIDER === 'ollama' && envValues.ACL_LLM_URL ? envValues.ACL_LLM_URL : 'http://127.0.0.1:11434';
  const tags = await fetchJson<{ models?: Array<{ name?: string }> }>(`${ollamaUrl}/api/tags`);
  const ollamaRunning = tags !== null;
  const ollamaModels = (tags?.models ?? []).map((m) => m.name).filter((n): n is string => typeof n === 'string');

  const ext = process.platform === 'win32' ? '.exe' : '';
  const anvil = findCommand(`anvil${ext}`, [join(homedir(), '.foundry', 'bin', `anvil${ext}`), join(binDir(), `anvil${ext}`)]);
  const cast = findCommand(`cast${ext}`, [join(homedir(), '.foundry', 'bin', `cast${ext}`), join(binDir(), `cast${ext}`)]);
  const torBin = findCommand(`tor${ext}`, torCandidates(process.env));
  const gpu = detectDiscreteGpu(llamaBin);

  const wsl = isWsl();
  const probeTimeout = wsl ? 10_000 : 5_000;

  const probeDocker = (bin: string): { running: boolean; reason: DockerReason } => {
    try {
      const verRes = spawnSync(bin, ['version', '--format', '{{.Server.Version}}'], {
        encoding: 'utf8',
        timeout: probeTimeout,
        env: dockerEnv(bin),
        windowsHide: true,
      });
      if (verRes.status !== 0 || !`${verRes.stdout ?? ''}`.trim()) {
        return { running: false, reason: classifyDockerProbeError(`${verRes.stderr ?? ''}`, `${verRes.stdout ?? ''}`) };
      }
      const composeRes = spawnSync(bin, ['compose', 'version'], {
        encoding: 'utf8',
        timeout: probeTimeout,
        env: dockerEnv(bin),
        windowsHide: true,
      });
      if (composeRes.status !== 0) {
        return { running: false, reason: 'compose_missing' };
      }
      return { running: true, reason: 'ok' };
    } catch {
      return { running: false, reason: 'daemon_stopped' };
    }
  };

  let dockerBin = findCommand(
    `docker${ext}`,
    process.platform === 'win32' ? [WIN_DOCKER_EXE] : ['/usr/bin/docker', '/usr/local/bin/docker'],
  );
  let dockerRunning = false;
  let containerRunning = false;
  let dockerReason: DockerReason = dockerBin ? 'daemon_stopped' : 'not_installed';
  let viaWindowsInterop = false;

  if (dockerBin) {
    const probed = probeDocker(dockerBin);
    dockerRunning = probed.running;
    dockerReason = probed.reason;
  }

  // In WSL, if native `docker` is missing or is a disabled Docker Desktop stub / stopped daemon,
  // try Windows Docker Desktop (`docker.exe`) via WSL interop.
  if (wsl && !dockerRunning && existsSync(WSL_WIN_DOCKER_EXE)) {
    const fallbackProbed = probeDocker(WSL_WIN_DOCKER_EXE);
    if (fallbackProbed.running || !dockerBin) {
      dockerBin = WSL_WIN_DOCKER_EXE;
      dockerRunning = fallbackProbed.running;
      dockerReason = fallbackProbed.reason;
      viaWindowsInterop = true;
    }
  }

  if (dockerBin && dockerRunning) {
    try {
      const psRes = spawnSync(dockerBin, ['ps', '--filter', 'name=^/mp2-acl$', '--format', '{{.Names}}'], {
        encoding: 'utf8',
        timeout: probeTimeout,
        env: dockerEnv(dockerBin),
        windowsHide: true,
      });
      containerRunning = psRes.status === 0 && `${psRes.stdout ?? ''}`.split(/\r?\n/).some((l) => l.trim() === 'mp2-acl');
    } catch { /* ignore */ }
  }

  return {
    platform: process.platform,
    arch: process.arch,
    ramGb: Math.round(totalmem() / 1024 ** 3),
    node: { version: process.version, ok: nodeSupported(process.version) },
    pnpm: { version: pnpmVer, ok: pnpmVer === '10.18.0' },
    packagesInstalled: existsSync(join(appRoot, 'node_modules', '.pnpm')),
    uiBuilt: existsSync(join(appRoot, 'packages', 'ui', 'dist', 'index.html')),
    gpu,
    ollama: {
      installed: Boolean(ollamaBin) || ollamaRunning,
      bin: ollamaBin,
      running: ollamaRunning,
      models: ollamaModels,
    },
    llamaCpp: {
      installed: Boolean(llamaBin),
      bin: llamaBin,
      version: llamaVer,
      localModels,
    },
    foundry: {
      installed: Boolean(anvil),
      anvil,
      cast,
    },
    tor: {
      installed: Boolean(torBin),
      running: false,
    },
    docker: {
      installed: Boolean(dockerBin),
      running: dockerRunning,
      containerRunning,
      bin: dockerBin,
      reason: dockerReason,
      viaWindowsInterop,
      wsl,
    },
    git: detectGitStatus(appRoot),
    envFile: {
      path: envPath,
      exists: envExists,
      values: envValues,
    },
  };
}
