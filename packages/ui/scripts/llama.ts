/**
 * Starts llama-server (llama.cpp) for the planner and reader, from the repo's .env (see .env.example):
 *
 *   corepack pnpm llama
 *
 * Binds 127.0.0.1 only, on the port in ACL_LLM_URL, with ACL_LLM_API_KEY as its API key (§5.15: the key is mandatory,
 * HardenedLLMClient refuses llama-server without one). Model, threads and context come from ACL_LLAMA_*.
 */
import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { cpus } from 'node:os';
import { join, resolve } from 'node:path';
import { loadRepoEnv } from '../src/env.ts';

loadRepoEnv();
const env = process.env;

function fail(msg: string): never {
  console.error(`[llama] ${msg}`);
  process.exit(1);
}

/** ACL_LLAMA_SERVER, else winget's install folder, else llama-server on PATH. */
function serverBinary(): string {
  if (env.ACL_LLAMA_SERVER) return env.ACL_LLAMA_SERVER;
  if (process.platform === 'win32' && env.LOCALAPPDATA) {
    const pkgs = join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Packages');
    const dir = existsSync(pkgs) ? readdirSync(pkgs).find((d) => d.startsWith('ggml.llamacpp_')) : undefined;
    if (dir && existsSync(join(pkgs, dir, 'llama-server.exe'))) return join(pkgs, dir, 'llama-server.exe');
  }
  return 'llama-server';
}

if ((env.ACL_LLM_PROVIDER ?? 'llamacpp') !== 'llamacpp') fail(`ACL_LLM_PROVIDER is "${env.ACL_LLM_PROVIDER}", not llamacpp`);
const model = env.ACL_LLAMA_MODEL;
if (!model) fail('set ACL_LLAMA_MODEL in .env to a .gguf file (see .env.example)');
if (!existsSync(model)) fail(`model file not found: ${model}`);
const key = env.ACL_LLM_API_KEY;
if (!key || key === 'change-me') fail('set ACL_LLM_API_KEY in .env to a long random string');
const url = new URL(env.ACL_LLM_URL ?? 'http://127.0.0.1:8080');
if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') fail(`ACL_LLM_URL must be on 127.0.0.1, got ${url.hostname}`);
const port = url.port || '8080';
// Physical cores: llama.cpp gets no faster from hyper-threads.
const threads = env.ACL_LLAMA_THREADS ?? String(Math.max(1, Math.floor(cpus().length / 2)));

const args = [
  '-m', resolve(model),
  '--host', '127.0.0.1',
  '--port', port,
  '--api-key', key,
  '-c', env.ACL_LLAMA_CTX ?? '8192',
  '-t', threads,
  // The model's own chat template (Qwen3), so chat_template_kwargs such as enable_thinking apply.
  '--jinja',
  '--no-webui',
  // CPU only unless ACL_LLAMA_GPU=on: the target is a laptop without a usable GPU, and a Vulkan/CUDA build would
  // otherwise offload layers to whatever GPU it finds.
  ...(/^(on|true|1)$/i.test(env.ACL_LLAMA_GPU ?? '') ? [] : ['--device', 'none', '-ngl', '0']),
];
const bin = serverBinary();
console.log(`[llama] ${bin}\n[llama] model ${model}, http://127.0.0.1:${port}, ${threads} threads, ${args.includes('none') ? 'CPU only' : 'GPU allowed'}`);
const child = spawn(bin, args, { stdio: 'inherit' });
child.on('error', (e) => fail(`could not start ${bin}: ${e.message} (set ACL_LLAMA_SERVER in .env)`));
child.on('exit', (code) => process.exit(code ?? 0));
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => child.kill(sig));
