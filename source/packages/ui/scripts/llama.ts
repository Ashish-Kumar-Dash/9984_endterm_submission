/**
 * Starts llama-server (llama.cpp) for the planner and reader, from the repo's .env (see .env.example):
 *
 *   corepack pnpm llama
 *
 * Binds 127.0.0.1 only, on the port in ACL_LLM_URL, with ACL_LLM_API_KEY as its API key (§5.15: the key is mandatory,
 * HardenedLLMClient refuses llama-server without one). Model, threads and context come from ACL_LLAMA_*.
 *
 * CPU or GPU comes from the Settings panel (src/model-compute.ts), else ACL_LLAMA_GPU. This process stays running and
 * restarts llama-server when the panel's choice changes. If llama-server stops on the GPU without being asked to (out of
 * video memory, a driver fault), it starts again on the CPU and saves CPU as the choice.
 */
import '../src/load-env.ts'; // first: the repo's .env before any module reads process.env (load-env.ts)
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, watchFile } from 'node:fs';
import { cpus } from 'node:os';
import { resolve } from 'node:path';
import { resolveModelProfileWithHash, verifyModelFileSync } from '@acl/wallet-access-layer';
import { afterExit, choicePath, clearRunning, deviceArgs, effectiveGpu, gpuFailedNote, llamaServerBinary, parseDevices, pickGpu, runningPath, writeChoice, writeRunning } from '../src/model-compute.ts';

const env = process.env;

function fail(msg: string): never {
  console.error(`[llama] ${msg}`);
  process.exit(1);
}

if ((env.ACL_LLM_PROVIDER ?? 'llamacpp') !== 'llamacpp') fail(`ACL_LLM_PROVIDER is "${env.ACL_LLM_PROVIDER}", not llamacpp`);
const rawModel = env.ACL_LLAMA_MODEL;
if (!rawModel) fail('set ACL_LLAMA_MODEL in .env to a .gguf file (see .env.example)');
const model: string = rawModel;
if (!existsSync(model)) fail(`model file not found: ${model}`);
const profileArgIdx = process.argv.indexOf('--profile');
const profileId = (profileArgIdx >= 0 ? process.argv[profileArgIdx + 1] : undefined) ?? env.ACL_MODEL_PROFILE?.trim() ?? undefined;
const expectedHash = env.ACL_LLAMA_MODEL_SHA256?.trim() || undefined;
let modelHash: string;
let hashVerified: boolean;
try {
  if (profileId) {
    const resolved = resolveModelProfileWithHash(profileId, { ggufPath: model, expectedHash });
    modelHash = resolved.profile.model_hash!;
    hashVerified = resolved.verified;
  } else {
    const res = verifyModelFileSync(model, expectedHash);
    modelHash = res.sha256;
    hashVerified = res.verified;
  }
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
}
console.log(`[llama] model sha256 ${modelHash}${hashVerified ? ' (verified)' : ''}`);
const key = env.ACL_LLM_API_KEY;
if (!key || key === 'change-me') fail('set ACL_LLM_API_KEY in .env to a long random string');
const url = new URL(env.ACL_LLM_URL ?? 'http://127.0.0.1:8080');
if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') fail(`ACL_LLM_URL must be on 127.0.0.1, got ${url.hostname}`);
const port = url.port || '8080';
// Physical cores: llama.cpp gets no faster from hyper-threads.
const threads = env.ACL_LLAMA_THREADS ?? String(Math.max(1, Math.floor(cpus().length / 2)));

const base = [
  '-m', resolve(model),
  '--host', '127.0.0.1',
  '--port', port,
  '--api-key', key,
  '-c', env.ACL_LLAMA_CTX ?? '8192',
  '-t', threads,
  // The model's own chat template (Qwen3), so chat_template_kwargs such as enable_thinking apply.
  '--jinja',
  '--no-webui',
];
const bin = llamaServerBinary(env);
const choiceFile = choicePath(env);
const runningFile = runningPath(choiceFile);

/**
 * The device for this start. CPU unless the Settings panel (or ACL_LLAMA_GPU=on) asks for the GPU; then
 * ACL_LLAMA_DEVICE, else the discrete GPU with the most memory. Integrated GPUs are skipped: Vulkan lists them first
 * (Vulkan0) and they are slower than the CPU here. Without a discrete GPU it falls back to CPU and says so.
 */
function chooseDevice(): { gpu: boolean; device: string | null; name: string | null; note: string | null } {
  if (!effectiveGpu(choiceFile, env)) return { gpu: false, device: null, name: null, note: null };
  if (env.ACL_LLAMA_DEVICE) return { gpu: true, device: env.ACL_LLAMA_DEVICE, name: env.ACL_LLAMA_DEVICE, note: null };
  const listed = spawnSync(bin, ['--list-devices'], { encoding: 'utf8', timeout: 30_000 });
  const gpu = pickGpu(parseDevices(`${listed.stdout ?? ''}
${listed.stderr ?? ''}`));
  if (!gpu) return { gpu: false, device: null, name: null, note: 'GPU asked for, but this llama.cpp build sees no discrete GPU; running on CPU.' };
  return { gpu: true, device: gpu.id, name: gpu.name, note: null };
}

let child: ChildProcess | null = null;
let restarting = false;
let stopping = false;

/** Calls `report` when llama-server answers /health (the model is loaded); gives up if this child is replaced or exits. */
async function reportWhenReady(c: ChildProcess, report: () => void): Promise<void> {
  while (c === child && c.exitCode === null && c.signalCode === null) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(1_500) });
      if (res.ok) {
        if (c === child && c.exitCode === null) report();
        return;
      }
    } catch {
      // still loading
    }
    await new Promise((ok) => setTimeout(ok, 500));
  }
}

/** `fallbackNote`: this start follows a failed GPU run, so it runs on the CPU and reports why. */
function start(fallbackNote?: string): void {
  try {
    verifyModelFileSync(model, modelHash);
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
  const d = fallbackNote ? { gpu: false, device: null, name: null, note: fallbackNote } : chooseDevice();
  if (d.note) console.log(`[llama] ${d.note}`);
  console.log(`[llama] ${bin}
[llama] model ${model}, sha256 ${modelHash}, http://127.0.0.1:${port}, ${threads} threads, ${d.device ? `GPU ${d.device} (${d.name})` : 'CPU only'}`);
  const c = spawn(bin, [...base, ...deviceArgs(d.device)], { stdio: 'inherit' });
  child = c;
  c.on('error', (e) => fail(`could not start ${bin}: ${e.message} (set ACL_LLAMA_SERVER in .env)`));
  // Reported only once the model has loaded: a GPU run that fails while loading (out of video memory) must not show
  // in the Settings panel as running on the GPU.
  c.on('spawn', () => void reportWhenReady(c, () => writeRunning(runningFile, { gpu: d.device !== null, device: d.device, device_name: d.name, pid: process.pid, started_at: new Date().toISOString(), note: d.note, model_hash: modelHash, model_path: resolve(model) })));
  c.on('exit', (code, signal) => {
    if (c !== child) return;
    const next = afterExit({ restarting, stopping, onGpu: d.device !== null });
    restarting = false;
    if (next === 'restart') return start();
    if (next === 'cpu') {
      const note = gpuFailedNote(code, signal); // start() prints it
      last = false; // set first, so the watcher does not restart again for the choice written below
      try {
        writeChoice(choiceFile, false);
      } catch {
        // Not saved: this run still uses the CPU; the next start reads the old choice.
      }
      return start(note);
    }
    clearRunning(runningFile);
    process.exit(code ?? 0);
  });
}

/** The Settings panel writes the choice file; a change restarts llama-server on the new device (about 10 s). */
let last = effectiveGpu(choiceFile, env);
watchFile(choiceFile, { interval: 1000 }, () => {
  const now = effectiveGpu(choiceFile, env);
  if (now === last || !child) return;
  last = now;
  console.log(`[llama] the Settings panel chose ${now ? 'GPU' : 'CPU'}; restarting llama-server`);
  restarting = true;
  child.kill();
});

start();
// SIGHUP is what Node gets on Windows when its terminal window or tab is closed; without it llama-server outlived the
// tab and kept its memory (several GB) until killed by hand.
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(sig, () => {
    stopping = true;
    clearRunning(runningFile);
    child?.kill();
  });
}
