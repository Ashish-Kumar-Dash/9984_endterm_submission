import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { afterExit, computeRoutes, deviceArgs, effectiveGpu, gpuFailedNote, parseDevices, pickGpu, readRunning, runningPath, writeChoice, writeRunning } from '../src/model-compute.ts';

// What llama.cpp's Vulkan build prints on a laptop with Intel graphics and an RTX 3050: the iGPU comes first and
// reports more (shared) memory, so neither "first" nor "most memory" alone would pick the right one.
const LAPTOP = `Available devices:
  Vulkan0: Intel(R) UHD Graphics (8035 MiB, 7378 MiB free)
  Vulkan1: NVIDIA GeForce RTX 3050 6GB Laptop GPU (6002 MiB, 5234 MiB free)
`;

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function env(extra: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'compute-'));
  dirs.push(dir);
  return { ACL_MODEL_COMPUTE: join(dir, 'model-compute.json'), ...extra };
}

describe('device choice', () => {
  it('picks the discrete GPU, never the integrated one listed first', () => {
    const devices = parseDevices(LAPTOP);
    expect(devices.map((d) => d.id)).toEqual(['Vulkan0', 'Vulkan1']);
    expect(pickGpu(devices)?.id).toBe('Vulkan1');
  });

  it('finds no GPU when only integrated graphics or nothing is listed', () => {
    expect(pickGpu(parseDevices('Available devices:\n  Vulkan0: Intel(R) UHD Graphics (8035 MiB, 7378 MiB free)\n'))).toBeNull();
    expect(pickGpu(parseDevices('Available devices:\n'))).toBeNull();
  });

  it('puts every layer and a single slot on the chosen GPU, or nothing on any GPU for CPU', () => {
    expect(deviceArgs('Vulkan1')).toEqual(['--device', 'Vulkan1', '-ngl', '999', '-np', '1']);
    expect(deviceArgs(null)).toEqual(['--device', 'none', '-ngl', '0']);
  });
});

describe('the choice', () => {
  it('follows ACL_LLAMA_GPU until the panel chooses, then the panel wins', () => {
    const e = env({ ACL_LLAMA_GPU: 'on' });
    expect(effectiveGpu(e.ACL_MODEL_COMPUTE, e)).toBe(true);
    writeChoice(e.ACL_MODEL_COMPUTE, false);
    expect(effectiveGpu(e.ACL_MODEL_COMPUTE, e)).toBe(false);
  });

  it('ignores a running file left by a process that has exited', () => {
    const e = env();
    const file = runningPath(e.ACL_MODEL_COMPUTE);
    writeRunning(file, { gpu: true, device: 'Vulkan1', device_name: 'RTX', pid: process.pid, started_at: 'now', note: null });
    expect(readRunning(file)?.device).toBe('Vulkan1');
    writeFileSync(file, JSON.stringify({ gpu: true, device: 'Vulkan1', device_name: 'RTX', pid: 2 ** 30, started_at: 'now', note: null }));
    expect(readRunning(file)).toBeNull();
  });

  it('records and validates model_hash and model_path in the running file', () => {
    const e = env();
    const file = runningPath(e.ACL_MODEL_COMPUTE);
    const hash = 'a'.repeat(64);
    writeRunning(file, {
      gpu: false,
      device: null,
      device_name: null,
      pid: process.pid,
      started_at: 'now',
      note: null,
      model_hash: hash,
      model_path: '/models/qwen3.gguf',
    });
    expect(readRunning(file)).toMatchObject({ model_hash: hash, model_path: '/models/qwen3.gguf' });
    expect(() =>
      writeRunning(file, {
        gpu: false,
        device: null,
        device_name: null,
        pid: process.pid,
        started_at: 'now',
        note: null,
        model_hash: 'qwen3-4b-instruct-2507-q4_k_m',
      }),
    ).toThrow();
  });
});

describe('/api/model/compute', () => {
  it('saves a choice and reports it', () => {
    const e = env();
    const route = computeRoutes(() => false, e);
    expect(route('/api/model/compute/get', '')).toMatchObject({ status: 200, body: { gpu: false, source: 'env', running: null } });
    expect(route('/api/model/compute/save', '{"gpu":true}')).toMatchObject({ status: 200, body: { gpu: true, source: 'settings' } });
    expect(route('/api/model/compute/get', '')).toMatchObject({ body: { gpu: true } });
  });

  it('refuses a change while a request runs, and anything but a boolean', () => {
    const e = env();
    expect(computeRoutes(() => true, e)('/api/model/compute/save', '{"gpu":true}')?.status).toBe(409);
    const route = computeRoutes(() => false, e);
    expect(route('/api/model/compute/save', '{"gpu":"yes"}')?.status).toBe(400);
    expect(route('/api/model/compute/save', '{"gpu":true,"device":"Vulkan0"}')?.status).toBe(400);
    expect(route('/api/other', '')).toBeNull();
  });
});

describe('when llama-server exits', () => {
  it('restarts on the new device after a Settings change, on the CPU after a GPU failure, and stops otherwise', () => {
    expect(afterExit({ restarting: true, stopping: false, onGpu: true })).toBe('restart');
    expect(afterExit({ restarting: true, stopping: false, onGpu: false })).toBe('restart');
    // Out of video memory or a driver fault: not asked to stop, so fall back instead of leaving no model.
    expect(afterExit({ restarting: false, stopping: false, onGpu: true })).toBe('cpu');
    // The CPU run failing has nothing left to fall back to.
    expect(afterExit({ restarting: false, stopping: false, onGpu: false })).toBe('exit');
  });

  it('stops on Ctrl+C or a closed terminal, even on the GPU or mid-restart', () => {
    expect(afterExit({ restarting: false, stopping: true, onGpu: true })).toBe('exit');
    expect(afterExit({ restarting: true, stopping: true, onGpu: true })).toBe('exit');
  });

  it('says why it fell back and how to retry', () => {
    expect(gpuFailedNote(1, null)).toMatch(/exit code 1\).*CPU.*Choose GPU again/);
    expect(gpuFailedNote(null, 'SIGSEGV')).toContain('signal SIGSEGV');
  });

  it('a fallback saved as CPU wins over ACL_LLAMA_GPU=on, so the next start does not fail the same way', () => {
    const e = env({ ACL_LLAMA_GPU: 'on' });
    writeChoice(e.ACL_MODEL_COMPUTE, false);
    expect(effectiveGpu(e.ACL_MODEL_COMPUTE, e)).toBe(false);
  });
});
