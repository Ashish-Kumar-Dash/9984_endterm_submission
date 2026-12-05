import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CURATED_MODELS } from '../src/catalog.ts';
import { effectiveGpu, ensureApiKey, mergeEnvText, parseEnvText, readComputeChoice, writeAclConfig } from '../src/config-writer.ts';
import { detectGitStatus, resolveSpawn } from '../src/detect.ts';
import { llamaLines, startStaticUiServer } from '../src/launcher.ts';
import { padAnsi, stripAnsi, truncateAnsi } from '../src/ui.ts';

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'acl-cli-test-'));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe('config-writer', () => {
  it('preserves comments and unrelated keys while updating and removing keys', () => {
    const existing = [
      '# header comment',
      'ACL_LLM_PROVIDER=llamacpp',
      'ACL_LLM_MODEL=old-model',
      'CUSTOM_KEEP=hello',
      '',
    ].join('\n');

    const merged = mergeEnvText(existing, {
      ACL_LLM_PROVIDER: 'ollama',
      ACL_LLM_MODEL: null,
      ACL_NEW_KEY: 'world',
    });

    expect(merged).toContain('# header comment');
    expect(merged).toContain('CUSTOM_KEEP=hello');
    expect(merged).toContain('ACL_LLM_PROVIDER=ollama');
    expect(merged).not.toContain('ACL_LLM_MODEL=old-model');
    expect(merged).toContain('ACL_NEW_KEY=world');

    const parsed = parseEnvText(merged);
    expect(parsed).toEqual({
      ACL_LLM_PROVIDER: 'ollama',
      CUSTOM_KEEP: 'hello',
      ACL_NEW_KEY: 'world',
    });
  });

  it('replaces placeholder API keys with a 64-hex random key', () => {
    const k1 = ensureApiKey('change-me');
    const k2 = ensureApiKey(undefined);
    expect(k1).toMatch(/^[0-9a-f]{64}$/);
    expect(k2).toMatch(/^[0-9a-f]{64}$/);
    expect(ensureApiKey(k1)).toBe(k1);
  });

  it('writes .env and model-compute.json for ollama and llamacpp', () => {
    const d = tempDir();
    const envPath = join(d, '.env');
    const computePath = join(d, 'model-compute.json');
    process.env.ACL_MODEL_COMPUTE = computePath;
    try {
      writeAclConfig({
        envPath,
        provider: 'ollama',
        gpu: true,
        model: 'qwen3:4b-instruct-2507-q4_K_M',
        profile: 'qwen3-4b-2507',
        defaultNetwork: 'sepolia',
      });
      const env1 = parseEnvText(readFileSync(envPath, 'utf8'));
      expect(env1.ACL_LLM_PROVIDER).toBe('ollama');
      expect(env1.ACL_LLM_URL).toBe('http://127.0.0.1:11434');
      expect(env1.ACL_LLM_MODEL).toBe('qwen3:4b-instruct-2507-q4_K_M');
      expect(env1.ACL_LLAMA_GPU).toBe('on');
      expect(env1.ACL_LLM_TIMEOUT_MS).toBe('300000');
      expect(env1.ACL_LLM_API_KEY).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.parse(readFileSync(computePath, 'utf8'))).toEqual({ gpu: true });

      writeAclConfig({
        envPath,
        provider: 'llamacpp',
        gpu: false,
        model: 'C:\\models\\qwen3.gguf',
        profile: 'qwen3-4b-2507',
        defaultNetwork: 'anvil',
      });
      const env2 = parseEnvText(readFileSync(envPath, 'utf8'));
      expect(env2.ACL_LLM_PROVIDER).toBe('llamacpp');
      expect(env2.ACL_LLM_URL).toBe('http://127.0.0.1:8080');
      expect(env2.ACL_LLM_MODEL).toBeUndefined();
      expect(env2.ACL_LLAMA_MODEL).toBe('C:/models/qwen3.gguf');
      expect(env2.ACL_LLAMA_GPU).toBe('off');
      expect(env2.ACL_LLM_API_KEY).toBe(env1.ACL_LLM_API_KEY);
      expect(JSON.parse(readFileSync(computePath, 'utf8'))).toEqual({ gpu: false });

      writeAclConfig({
        envPath,
        provider: 'docker',
        gpu: false,
        model: 'C:\\models\\qwen3.gguf',
        defaultNetwork: 'sepolia',
      });
      const env3 = parseEnvText(readFileSync(envPath, 'utf8'));
      expect(env3.ACL_RUN_MODE).toBe('docker');
      // Docker forces CPU in .env, but the local choice is kept for a later local run.
      writeFileSync(computePath, JSON.stringify({ gpu: true }));
      writeAclConfig({ envPath, provider: 'docker', gpu: false, defaultNetwork: 'sepolia' });
      writeAclConfig({ envPath, provider: 'stub', gpu: false, defaultNetwork: 'sepolia' });
      expect(readComputeChoice(computePath)).toBe(true);
      expect(env3.ACL_DEFAULT_NETWORK).toBe('sepolia');
      expect(env3.ACL_LLAMA_MODEL).toBe('C:/models/qwen3.gguf');

      // The old 120 s default moves to the new one; a value the user chose stays.
      writeFileSync(envPath, readFileSync(envPath, 'utf8').replace(/ACL_LLM_TIMEOUT_MS=\d+/, 'ACL_LLM_TIMEOUT_MS=120000'));
      writeAclConfig({ envPath, provider: 'ollama', gpu: false });
      expect(parseEnvText(readFileSync(envPath, 'utf8')).ACL_LLM_TIMEOUT_MS).toBe('300000');
      writeFileSync(envPath, readFileSync(envPath, 'utf8').replace(/ACL_LLM_TIMEOUT_MS=\d+/, 'ACL_LLM_TIMEOUT_MS=600000'));
      writeAclConfig({ envPath, provider: 'ollama', gpu: false });
      expect(parseEnvText(readFileSync(envPath, 'utf8')).ACL_LLM_TIMEOUT_MS).toBe('600000');
    } finally {
      delete process.env.ACL_MODEL_COMPUTE;
    }
  });
});

describe('CPU/GPU choice shared with the Settings panel', () => {
  it('reads the saved choice first, as pnpm llama does, and .env only when none was made', () => {
    const d = tempDir();
    const computePath = join(d, 'model-compute.json');
    expect(readComputeChoice(computePath)).toBeNull();
    expect(effectiveGpu({ ACL_LLAMA_GPU: 'on' }, computePath)).toBe(true);
    expect(effectiveGpu({}, computePath)).toBe(false);
    // GPU chosen in the UI: .env still says off, the CLI must show GPU.
    writeFileSync(computePath, JSON.stringify({ gpu: true }));
    expect(effectiveGpu({ ACL_LLAMA_GPU: 'off' }, computePath)).toBe(true);
    // A GPU start that failed saved CPU: .env still says on, the CLI must show CPU.
    writeFileSync(computePath, JSON.stringify({ gpu: false }));
    expect(effectiveGpu({ ACL_LLAMA_GPU: 'on' }, computePath)).toBe(false);
    writeFileSync(computePath, 'not json');
    expect(effectiveGpu({ ACL_LLAMA_GPU: 'on' }, computePath)).toBe(true);
  });
});

describe('llama.ts output in the launcher', () => {
  it('shows only its [llama] status lines', () => {
    const chunk = '[llama] the Settings panel chose GPU; restarting llama-server\r\nmain: loading model\n[llama] model x.gguf\n';
    expect(llamaLines(chunk)).toEqual(['[llama] the Settings panel chose GPU; restarting llama-server', '[llama] model x.gguf']);
  });
});

describe('catalog', () => {
  it('defines valid curated models with profiles and URLs', () => {
    expect(CURATED_MODELS.length).toBeGreaterThanOrEqual(4);
    for (const m of CURATED_MODELS) {
      expect(m.ollamaTag.length).toBeGreaterThan(0);
      expect(m.ggufFile).toMatch(/\.gguf$/);
      expect(m.ggufUrl).toMatch(/^https:\/\//);
      expect(['qwen3-4b-2507', 'qwen3-1.7b', 'default']).toContain(m.profile);
    }
  });
});

describe('startStaticUiServer', () => {
  it('serves index.html and proxies /api/* to the API server', async () => {
    const d = tempDir();
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'index.html'), '<html><body>ok-ui</body></html>');

    const api = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ path: req.url, method: req.method }));
    });
    await new Promise<void>((r) => api.listen(0, '127.0.0.1', r));
    const apiPort = (api.address() as { port: number }).port;

    const ui = await startStaticUiServer(d, apiPort, 0);
    const uiPort = (ui.address() as { port: number }).port;

    try {
      const htmlRes = await fetch(`http://127.0.0.1:${uiPort}/`);
      expect(htmlRes.status).toBe(200);
      expect(await htmlRes.text()).toContain('ok-ui');

      const apiRes = await fetch(`http://127.0.0.1:${uiPort}/api/session`, { method: 'POST' });
      expect(apiRes.status).toBe(200);
      expect(await apiRes.json()).toEqual({ path: '/api/session', method: 'POST' });
    } finally {
      ui.close();
      api.close();
    }
  });
});

describe('tui ansi helpers', () => {
  it('strips, truncates, and pads ANSI-colored strings to exact visible width', () => {
    const colored = '\x1b[36mHello World From Access Layer\x1b[0m';
    expect(stripAnsi(colored)).toBe('Hello World From Access Layer');
    const trunc = truncateAnsi(colored, 12);
    expect(stripAnsi(trunc)).toBe('Hello World…');
    expect(trunc.endsWith('\x1b[0m')).toBe(true);
    const padded = padAnsi('\x1b[32mok\x1b[0m', 6);
    expect(stripAnsi(padded)).toBe('ok    ');
  });
});

describe('detectGitStatus', () => {
  it('detects clean main vs branch ahead of main and uncommitted changes', () => {
    const repo = tempDir();
    const git = (args: string[]) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);
    writeFileSync(join(repo, 'a.txt'), 'v1');
    git(['add', 'a.txt']);
    git(['commit', '-m', 'init']);

    const clean = detectGitStatus(repo);
    expect(clean.isRepo).toBe(true);
    expect(clean.branch).toBe('main');
    expect(clean.hasLocalChanges).toBe(false);

    git(['checkout', '-b', 'feat/test']);
    writeFileSync(join(repo, 'b.txt'), 'v2');
    git(['add', 'b.txt']);
    git(['commit', '-m', 'ahead']);

    const ahead = detectGitStatus(repo);
    expect(ahead.branch).toBe('feat/test');
    expect(ahead.aheadOfMain).toBe(1);
    expect(ahead.hasLocalChanges).toBe(true);
  });
});

describe('resolveSpawn', () => {
  it('avoids cmd.exe for native executables on Windows and quotes args with spaces for .cmd shims', () => {
    const native = resolveSpawn('git', ['--git-dir', 'C:\\My Folder\\repo'], 'win32');
    expect(native).toEqual({ file: 'git', args: ['--git-dir', 'C:\\My Folder\\repo'] });

    const shim = resolveSpawn('pnpm', ['--dir', 'C:\\My Folder\\source', 'build'], 'win32');
    expect(shim.windowsVerbatimArguments).toBe(true);
    expect(shim.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
    expect(shim.args[3]).toContain('"C:\\My Folder\\source"');
  });
});
