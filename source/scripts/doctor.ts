/**
 * pnpm run doctor   (not `pnpm doctor`: that is pnpm's own built-in command)
 * Checks what this machine has for each way of running the app and prints exactly what is missing, with the command or
 * setting that fixes it. Reads the repo's .env like the app does. Exit code 1 only when something every run needs is
 * missing (Node, pnpm, installed packages); the model and Foundry are needed only for some runs, so they are reported.
 */
import '../packages/ui/src/load-env.ts';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { llamaServerBinary } from '../packages/ui/src/model-compute.ts';
import { isSha256Hex, verifyModelFileSync } from '../packages/wallet-access-layer/src/profile.ts';

type Level = 'ok' | 'missing' | 'optional';
interface Check { name: string; level: Level; detail: string }

const env = process.env;
const root = join(import.meta.dirname, '..');

/** Node 24.15 or newer, below 27 (package.json `engines`). */
export function nodeSupported(version: string): boolean {
  const [maj = 0, min = 0] = version.replace(/^v/, '').split('.').map(Number);
  return maj >= 25 ? maj < 27 : maj === 24 && min >= 15;
}

const run = (cmd: string, args: string[]): string | null => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 15_000, shell: process.platform === 'win32' });
  return r.status === 0 ? `${r.stdout}`.trim().split('\n')[0]! : null;
};

async function reachable(url: string, headers: Record<string, string> = {}): Promise<boolean> {
  try {
    return (await fetch(url, { headers, signal: AbortSignal.timeout(2000) })).ok;
  } catch {
    return false;
  }
}

async function checks(): Promise<Check[]> {
  const out: Check[] = [];
  const add = (name: string, level: Level, detail: string) => out.push({ name, level, detail });

  add('Node', nodeSupported(process.version) ? 'ok' : 'missing',
    nodeSupported(process.version) ? process.version : `${process.version}; install Node 24.15 or newer, below 27 (see .nvmrc)`);
  const pnpm = /pnpm\/(\S+)/.exec(env.npm_config_user_agent ?? '')?.[1] ?? run('corepack', ['pnpm', '--version']);
  add('pnpm', pnpm === '10.18.0' ? 'ok' : 'missing', pnpm === '10.18.0' ? pnpm : `${pnpm ?? 'not found'}; run "corepack enable" (Node 25+: "npm install -g corepack" first)`);
  add('Packages', existsSync(join(root, 'node_modules', '.pnpm')) ? 'ok' : 'missing',
    existsSync(join(root, 'node_modules', '.pnpm')) ? 'installed' : 'run "corepack pnpm install"');

  const anvil = run('anvil', ['--version']);
  add('Foundry (anvil)', anvil ? 'ok' : 'optional', anvil ?? 'needed for the Anvil demo, forge test and the campaigns: https://getfoundry.sh');
  if (process.platform === 'win32') {
    const ps = join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    add('Windows PowerShell (DPAPI)', existsSync(ps) ? 'ok' : 'missing', existsSync(ps) ? ps : `not at ${ps}; the vault and audit keys need it`);
  }

  const provider = (env.ACL_LLM_PROVIDER ?? 'llamacpp').toLowerCase();
  if (provider === 'ollama') {
    const url = env.ACL_LLM_URL ?? 'http://127.0.0.1:11434';
    const up = await reachable(`${url}/api/tags`);
    add('Model server (Ollama)', up ? 'ok' : 'optional', up ? url : `not answering at ${url}; run "ollama serve", then "ollama pull ${env.ACL_LLM_MODEL ?? 'qwen3:4b-instruct-2507-q4_K_M'}"`);
  } else {
    const bin = llamaServerBinary(env);
    const version = run(bin, ['--version']) ?? (spawnSync(bin, ['--version'], { encoding: 'utf8', shell: process.platform === 'win32' }).stderr.match(/version: \S+/)?.[0] ?? null);
    add('llama-server', version ? 'ok' : 'optional', version ? `${bin} (${version})` : 'needed for the live model: "winget install llama.cpp" (Windows), "brew install llama.cpp" (macOS), or set ACL_LLAMA_SERVER');
    const model = env.ACL_LLAMA_MODEL;
    add('Model file (ACL_LLAMA_MODEL)', model && existsSync(model) ? 'ok' : 'optional',
      !model ? 'set ACL_LLAMA_MODEL in .env to a Qwen3-4B-Instruct-2507 Q4_K_M .gguf (see README "What you need")'
        : existsSync(model) ? model : `file not found: ${model}`);
    const pinnedHash = env.ACL_LLAMA_MODEL_SHA256?.trim();
    if (pinnedHash) {
      if (!isSha256Hex(pinnedHash)) {
        add('Model SHA-256 (ACL_LLAMA_MODEL_SHA256)', 'missing', `invalid SHA-256 hex digest: ${pinnedHash}`);
      } else if (!model || !existsSync(model)) {
        add('Model SHA-256 (ACL_LLAMA_MODEL_SHA256)', 'missing', 'ACL_LLAMA_MODEL_SHA256 is set, but ACL_LLAMA_MODEL file is missing');
      } else {
        try {
          const verified = verifyModelFileSync(model, pinnedHash);
          add('Model SHA-256 (ACL_LLAMA_MODEL_SHA256)', 'ok', verified.sha256);
        } catch (err) {
          add('Model SHA-256 (ACL_LLAMA_MODEL_SHA256)', 'missing', err instanceof Error ? err.message : String(err));
        }
      }
    }
    const key = env.ACL_LLM_API_KEY;
    add('ACL_LLM_API_KEY', key && key !== 'change-me' ? 'ok' : 'optional', key && key !== 'change-me' ? 'set' : 'set it in .env to a long random string (llama-server refuses to start without one)');
    const url = env.ACL_LLM_URL ?? 'http://127.0.0.1:8080';
    const up = await reachable(`${url}/health`, key ? { authorization: `Bearer ${key}` } : {});
    add('Model server (llama-server)', up ? 'ok' : 'optional', up ? `answering at ${url}` : `not running at ${url}; start it with "corepack pnpm llama"`);
  }
  return out;
}

if (import.meta.main) {
  const list = await checks();
  const mark: Record<Level, string> = { ok: 'ok      ', missing: 'MISSING ', optional: 'optional' };
  for (const c of list) console.log(`${mark[c.level]}  ${c.name.padEnd(28)} ${c.detail}`);
  const missing = list.filter((c) => c.level === 'missing');
  console.log(missing.length
    ? `\n${missing.length} required item(s) missing: fix those first.`
    : '\nEverything every run needs is here. "optional" lines matter only for the live model, Anvil or the campaigns.');
  process.exit(missing.length ? 1 : 0);
}
