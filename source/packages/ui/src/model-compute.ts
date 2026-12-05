/**
 * Where llama-server runs the model: CPU or GPU, chosen from the Settings panel.
 *
 * Two processes share two small files in ~/.acl (or next to `$ACL_MODEL_COMPUTE`):
 * - `model-compute.json` `{ "gpu": boolean }`: the user's choice. Written only by the API server's
 *   `/api/model/compute/save`, behind the launch-token check.
 * - `model-compute.running.json`: what `pnpm llama` actually started (device, pid). Written only by `scripts/llama.ts`,
 *   which watches the choice file and restarts llama-server when it changes.
 *
 * The API server never starts or stops llama-server itself: `pnpm llama` stays the one owner of that process. When it
 * is not running, the choice is kept and applies the next time it starts. The choice overrides `ACL_LLAMA_GPU` in `.env`.
 *
 * Only speed changes. The planner runs at temperature 0 with a fixed seed on either device; policy, builder and
 * verifier are code and do not depend on where the model ran.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';

export type Reply = { status: number; body: unknown };

/** llama-server's binary: ACL_LLAMA_SERVER, else winget's install folder, else llama-server on PATH (pnpm llama, pnpm run doctor). */
export function llamaServerBinary(env: Readonly<Record<string, string | undefined>> = process.env): string {
  if (env.ACL_LLAMA_SERVER) return env.ACL_LLAMA_SERVER;
  if (process.platform === 'win32' && env.LOCALAPPDATA) {
    const pkgs = join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Packages');
    const dir = existsSync(pkgs) ? readdirSync(pkgs).find((d) => d.startsWith('ggml.llamacpp_')) : undefined;
    if (dir && existsSync(join(pkgs, dir, 'llama-server.exe'))) return join(pkgs, dir, 'llama-server.exe');
  }
  return 'llama-server';
}

export const choicePath = (env: Readonly<Record<string, string | undefined>> = process.env): string =>
  env.ACL_MODEL_COMPUTE || join(homedir(), '.acl', 'model-compute.json');
export const runningPath = (choice: string): string => choice.replace(/\.json$/, '') + '.running.json';

const Choice = z.object({ gpu: z.boolean() }).strict();
const Running = z.object({
  gpu: z.boolean(),
  device: z.string().nullable(),
  device_name: z.string().nullable(),
  pid: z.number().int().positive(),
  started_at: z.string(),
  note: z.string().nullable(),
  model_hash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  model_path: z.string().optional(),
}).strict();
export type Running = z.infer<typeof Running>;

function readJson<T>(path: string, schema: z.ZodType<T>): T | null {
  try {
    return schema.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return null; // missing or not ours: treated as "no choice made" / "not running"
  }
}

/** Written to a temp file and renamed, so the watcher in `pnpm llama` never reads half a file. */
function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
  renameSync(tmp, path);
}

export const readChoice = (path: string): boolean | null => readJson(path, Choice)?.gpu ?? null;
export const writeChoice = (path: string, gpu: boolean): void => writeJson(path, { gpu });
export const writeRunning = (path: string, r: Running): void => writeJson(path, Running.parse(r));
export const clearRunning = (path: string): void => rmSync(path, { force: true });

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the process exists but belongs to someone else.
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** What `pnpm llama` reports, or null when it is not running (a file left by a crash is ignored). */
export function readRunning(path: string): Running | null {
  const r = readJson(path, Running);
  return r && alive(r.pid) ? r : null;
}

/** The `ACL_LLAMA_GPU` value from `.env` or the shell: on, true or 1. */
export const envGpu = (env: Readonly<Record<string, string | undefined>> = process.env): boolean => /^(on|true|1)$/i.test(env.ACL_LLAMA_GPU ?? '');

/** The choice in effect: the Settings panel's, else `.env`'s. */
export const effectiveGpu = (path: string, env: Readonly<Record<string, string | undefined>> = process.env): boolean => readChoice(path) ?? envGpu(env);

// Integrated GPUs share system memory and are usually slower than the CPU for this model, so they are never picked.
const INTEGRATED = /\b(intel\(r\)\s+(uhd|hd|iris)|iris\(r\)|radeon\(tm\)\s+graphics|integrated|llvmpipe|microsoft basic)/i;

export interface Device { id: string; name: string; mib: number }

/** Parses `llama-server --list-devices` ("  Vulkan1: NVIDIA GeForce RTX 3050 (6002 MiB, 5234 MiB free)"). */
export function parseDevices(listing: string): Device[] {
  const out: Device[] = [];
  for (const line of listing.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z]+\d+):\s+(.+?)\s+\((\d+)\s*MiB/.exec(line);
    if (m) out.push({ id: m[1]!, name: m[2]!, mib: Number(m[3]) });
  }
  return out;
}

/** The discrete GPU with the most memory; null when there is none (only an integrated one, or no GPU backend). */
export function pickGpu(devices: readonly Device[]): Device | null {
  return devices.filter((d) => !INTEGRATED.test(d.name)).sort((a, b) => b.mib - a.mib)[0] ?? null;
}

/**
 * llama-server flags for the device: CPU only, or every layer on the one chosen GPU.
 *
 * On the GPU, one slot (`-np 1`): with the default four, llama-server builds a unified KV cache that it leaves on the
 * CPU ("Flash Attention over K/V rows is assigned to device CPU"), and prompt reading drops from ~2,000 to ~50 tokens/s
 * on an RTX 3050. The app sends one model call at a time anyway (requests are serialised by the server's busy flag).
 */
export function deviceArgs(device: string | null): string[] {
  return device ? ['--device', device, '-ngl', '999', '-np', '1'] : ['--device', 'none', '-ngl', '0'];
}

/**
 * What `pnpm llama` does when llama-server exits:
 * - `restart`: the Settings panel changed the device, so start again on the new one.
 * - `cpu`: it ran on a GPU and was not stopped by us (out of video memory, a driver fault, a crash while loading), so
 *   start again on the CPU, and save CPU as the choice so the next start does not fail the same way.
 * - `exit`: stopped on purpose, or the CPU run itself failed; nothing left to fall back to.
 */
export function afterExit(s: { restarting: boolean; stopping: boolean; onGpu: boolean }): 'restart' | 'cpu' | 'exit' {
  if (s.stopping) return 'exit';
  if (s.restarting) return 'restart';
  return s.onGpu ? 'cpu' : 'exit';
}

/** The note `pnpm llama` reports after falling back; the Settings panel shows it as a warning. */
export const gpuFailedNote = (code: number | null, signal: string | null): string =>
  `llama-server stopped on the GPU (${signal ? `signal ${signal}` : `exit code ${code}`}), so it now runs on the CPU and CPU is saved as the choice. Choose GPU again to retry.`;

/**
 * `/api/model/compute/get` and `/api/model/compute/save`; null for any other path. A save is refused while a request
 * runs, because restarting llama-server under it would fail the model call.
 */
export function computeRoutes(isBusy: () => boolean, env: Readonly<Record<string, string | undefined>> = process.env) {
  const file = choicePath(env);
  const view = () => ({
    gpu: effectiveGpu(file, env),
    source: readChoice(file) === null ? 'env' : 'settings',
    provider: env.ACL_LLM_PROVIDER ?? 'llamacpp',
    running: readRunning(runningPath(file)),
  });
  return (route: string, body: string): Reply | null => {
    if (route === '/api/model/compute/get') return { status: 200, body: view() };
    if (route !== '/api/model/compute/save') return null;
    if (isBusy()) return { status: 409, body: { error: 'busy' } };
    let gpu: boolean;
    try {
      gpu = Choice.parse(JSON.parse(body)).gpu;
    } catch {
      return { status: 400, body: { error: 'invalid' } };
    }
    try {
      writeChoice(file, gpu);
    } catch {
      return { status: 500, body: { error: 'write_failed' } };
    }
    return { status: 200, body: view() };
  };
}
