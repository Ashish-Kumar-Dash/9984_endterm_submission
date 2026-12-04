import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { LLAMA_CPP_LINUX_X64, binDir } from './catalog.ts';
import { WSL_WIN_DOCKER_EXE, isWsl, resolveSpawn, torBrowserDir, torCandidates } from './detect.ts';
import { installFoundryWindows, prependToPath, verifyFoundryBinaries } from './foundry-install.ts';
import { clearProgressLine, renderProgress, startSpinner, statusLine } from './ui.ts';

function runInherit(cmd: string, args: string[], cwd?: string): Promise<number> {
  return new Promise((resolve) => {
    const spec = resolveSpawn(cmd, args);
    const child = spawn(spec.file, spec.args, {
      stdio: 'inherit',
      cwd,
      shell: false,
      ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    child.on('error', () => resolve(1));
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

export async function installPackages(appRoot: string): Promise<boolean> {
  statusLine('info', 'Installing workspace dependencies (pnpm install)...');
  const code = await runInherit('corepack', ['pnpm', 'install', '--frozen-lockfile'], appRoot);
  if (code === 0) return true;
  const fallback = await runInherit('pnpm', ['install', '--frozen-lockfile'], appRoot);
  return fallback === 0;
}

export async function buildUiDist(appRoot: string): Promise<boolean> {
  statusLine('info', 'Building web UI bundle...');
  const code = await runInherit('corepack', ['pnpm', '--filter', '@acl/ui', 'build'], appRoot);
  if (code === 0) return true;
  const fallback = await runInherit('pnpm', ['--filter', '@acl/ui', 'build'], appRoot);
  return fallback === 0;
}

async function waitForOllama(url = 'http://127.0.0.1:11434', timeoutMs = 20_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${url}/api/tags`, { signal: AbortSignal.timeout(1_500) });
      if (r.ok) return true;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

export async function ensureOllamaServing(ollamaBin = 'ollama'): Promise<boolean> {
  if (await waitForOllama('http://127.0.0.1:11434', 1_500)) return true;
  const spin = startSpinner('Starting Ollama background service...');
  try {
    const child = spawn(ollamaBin, ['serve'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
  } catch {
    spin.stop('Could not launch `ollama serve`.');
    return false;
  }
  const ok = await waitForOllama('http://127.0.0.1:11434', 20_000);
  spin.stop(ok ? '✓ Ollama is running on 127.0.0.1:11434' : '✗ Ollama did not answer on 127.0.0.1:11434');
  return ok;
}

export async function installOllama(): Promise<boolean> {
  statusLine('info', 'Installing Ollama...');
  let code = 1;
  if (process.platform === 'win32') {
    code = await runInherit('winget', [
      'install', '-e', '--id', 'Ollama.Ollama',
      '--accept-package-agreements', '--accept-source-agreements',
    ]);
    if (code !== 0) {
      statusLine('warn', 'winget install failed; downloading official OllamaSetup.exe...');
      const setupPath = join(binDir(), 'OllamaSetup.exe');
      await downloadFile('https://ollama.com/download/OllamaSetup.exe', setupPath);
      code = await runInherit(setupPath, ['/VERYSILENT']);
    }
  } else if (process.platform === 'darwin') {
    code = await runInherit('brew', ['install', 'ollama']);
  } else {
    code = await runInherit('sh', ['-c', 'curl -fsSL https://ollama.com/install.sh | sh']);
  }
  if (code !== 0) {
    statusLine('err', 'Ollama installation did not complete.');
    return false;
  }
  statusLine('ok', 'Ollama installed.');
  return ensureOllamaServing();
}

export async function pullOllamaModel(tag: string, ollamaBin = 'ollama'): Promise<boolean> {
  if (!(await ensureOllamaServing(ollamaBin))) return false;
  statusLine('info', `Pulling ${tag} via Ollama...`);
  const code = await runInherit(ollamaBin, ['pull', tag]);
  return code === 0;
}

export async function installLlamaCpp(): Promise<string | null> {
  statusLine('info', 'Installing llama.cpp (llama-server)...');
  if (process.platform === 'win32') {
    const code = await runInherit('winget', [
      'install', '-e', '--id', 'ggml.llamacpp',
      '--accept-package-agreements', '--accept-source-agreements',
    ]);
    return code === 0 ? 'llama-server' : null;
  }
  if (process.platform === 'darwin') {
    const code = await runInherit('brew', ['install', 'llama.cpp']);
    return code === 0 ? 'llama-server' : null;
  }
  if (process.platform === 'linux' && process.arch === 'x64') {
    const destDir = binDir();
    mkdirSync(destDir, { recursive: true });
    const tgz = join(destDir, 'llama-cpp.tar.gz');
    await downloadFile(LLAMA_CPP_LINUX_X64.url, tgz, LLAMA_CPP_LINUX_X64.sha256);
    const r = spawnSync('tar', ['xzf', tgz, '-C', destDir, '--strip-components=1'], { stdio: 'inherit' });
    try { unlinkSync(tgz); } catch { /* ignore */ }
    const bin = join(destDir, 'llama-server');
    return r.status === 0 && existsSync(bin) ? bin : null;
  }
  statusLine('err', `Automatic llama.cpp install is not available for ${process.platform}/${process.arch}.`);
  return null;
}

async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Resumable streaming HTTPS downloader with progress bar and optional SHA-256 verification.
 */
export async function downloadFile(url: string, destPath: string, expectedSha256?: string): Promise<string> {
  mkdirSync(dirname(destPath), { recursive: true });
  const partPath = `${destPath}.part`;
  const existingBytes = existsSync(partPath) ? statSync(partPath).size : 0;

  const headers: Record<string, string> = {};
  if (existingBytes > 0) headers.Range = `bytes=${existingBytes}-`;

  const res = await fetch(url, { headers, redirect: 'follow' });
  if (res.status === 416 && existingBytes > 0) {
    // Already complete on disk
  } else if (!res.ok) {
    throw new Error(`Download failed (${res.status} ${res.statusText}) for ${url}`);
  } else {
    const append = res.status === 206 && existingBytes > 0;
    const base = append ? existingBytes : 0;
    const contentLen = Number(res.headers.get('content-length') ?? '0') || null;
    const total = contentLen ? base + contentLen : null;

    if (!res.body) throw new Error(`Empty response body from ${url}`);
    const out = createWriteStream(partPath, { flags: append ? 'a' : 'w' });
    let received = base;
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.byteLength;
        await new Promise<void>((resolve, reject) => {
          if (out.write(value)) resolve();
          else out.once('drain', resolve);
          out.once('error', reject);
        });
        renderProgress('Downloading', received, total);
      }
    } finally {
      out.end();
      await new Promise<void>((resolve) => out.once('finish', resolve));
      clearProgressLine();
    }
  }

  if (expectedSha256) {
    const spin = startSpinner('Verifying SHA-256 checksum...');
    const actual = await sha256File(partPath);
    if (actual.toLowerCase() !== expectedSha256.toLowerCase()) {
      spin.stop(`✗ Checksum mismatch (expected ${expectedSha256}, got ${actual})`);
      unlinkSync(partPath);
      throw new Error('SHA-256 checksum verification failed');
    }
    spin.stop('✓ SHA-256 verified');
  }

  renameSync(partPath, destPath);
  statusLine('ok', `Saved to ${destPath}`);
  return destPath;
}

export async function installFoundry(): Promise<boolean> {
  statusLine('info', 'Installing Foundry (anvil & cast)...');
  if (process.platform === 'win32') {
    return installFoundryWindows((url, destPath) => downloadFile(url, destPath));
  }
  const code = await runInherit('sh', ['-c', 'curl -fsSL https://foundry.paradigm.xyz | bash && "$HOME/.foundry/bin/foundryup"']);
  if (code !== 0) {
    statusLine('err', 'Foundry installation did not complete.');
    return false;
  }
  const foundryBinDir = join(homedir(), '.foundry', 'bin');
  process.env.PATH = prependToPath(foundryBinDir, process.env.PATH);
  const check = verifyFoundryBinaries(foundryBinDir);
  if (!check.ok) {
    statusLine('err', check.error ?? 'Foundry verification failed.');
    return false;
  }
  statusLine('ok', `Foundry installed to ${foundryBinDir}`);
  return true;
}

export async function installTor(): Promise<boolean> {
  statusLine('info', 'Installing Tor...');
  if (process.platform === 'win32') {
    // winget has no Tor Expert Bundle, only Tor Browser. Its Browser\TorBrowser\Tor\tor.exe runs on its own,
    // and the app starts it on 127.0.0.1:9050 (Tor Browser itself uses 9150 and only while open).
    const code = await runInherit('winget', [
      'install', '-e', '--id', 'TorProject.TorBrowser', '--location', torBrowserDir(),
      '--accept-package-agreements', '--accept-source-agreements',
    ]);
    const tor = torCandidates(process.env).find((p) => existsSync(p));
    if (tor) {
      statusLine('ok', `Tor found at ${tor}. The app starts it when Settings -> How transactions are sent -> Through Tor is chosen.`);
      return true;
    }
    statusLine('warn', code === 0
      ? `Tor Browser installed, but no tor.exe was found under ${torBrowserDir()}. Set TOR_BIN to its Browser\\TorBrowser\\Tor\\tor.exe.`
      : 'winget could not install Tor Browser. Install Tor (Expert Bundle or Tor Browser) and set TOR_BIN to its tor.exe.');
    return false;
  }
  if (process.platform === 'darwin') {
    // Installed only; the app starts tor itself when Tor is chosen in Settings.
    return (await runInherit('brew', ['install', 'tor'])) === 0;
  }
  return (await runInherit('sh', ['-c', 'sudo apt-get update && sudo apt-get install -y tor'])) === 0;
}

export async function installDocker(): Promise<boolean> {
  statusLine('info', 'Installing Docker...');
  if (process.platform === 'win32') {
    const code = await runInherit('winget', [
      'install', '-e', '--id', 'Docker.DockerDesktop',
      '--accept-package-agreements', '--accept-source-agreements',
    ]);
    return code === 0;
  }
  if (isWsl()) {
    if (existsSync(WSL_WIN_DOCKER_EXE)) {
      const distro = process.env.WSL_DISTRO_NAME ?? 'this distro';
      statusLine('info', `Docker Desktop is already installed on Windows. Start Docker Desktop and enable WSL Integration for ${distro} (Settings -> Resources -> WSL Integration).`);
      return false;
    }
    statusLine('info', 'On WSL, install Docker Desktop on Windows and enable WSL Integration, or install Docker Engine inside WSL.');
    return false;
  }
  if (process.platform === 'darwin') {
    return (await runInherit('brew', ['install', '--cask', 'docker'])) === 0;
  }
  return (await runInherit('sh', ['-c', 'curl -fsSL https://get.docker.com | sh'])) === 0;
}
