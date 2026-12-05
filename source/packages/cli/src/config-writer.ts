import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { aclHome } from './catalog.ts';

export function parseEnvText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

/**
 * Updates or appends keys in an existing `.env` string while preserving comments and unrelated keys.
 * Keys mapped to `null` are removed if present.
 */
export function mergeEnvText(existing: string, updates: Readonly<Record<string, string | null>>): string {
  const remaining = new Map<string, string | null>(Object.entries(updates));
  const lines = existing ? existing.split(/\r?\n/) : [];
  const next: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      next.push(line);
      continue;
    }
    const eq = trimmed.indexOf('=');
    if (eq <= 0) {
      next.push(line);
      continue;
    }
    const key = trimmed.slice(0, eq).trim();
    if (!remaining.has(key)) {
      next.push(line);
      continue;
    }
    const val = remaining.get(key);
    remaining.delete(key);
    if (val !== null && val !== undefined) {
      next.push(`${key}=${val}`);
    }
  }

  for (const [key, val] of remaining.entries()) {
    if (val !== null && val !== undefined) {
      next.push(`${key}=${val}`);
    }
  }

  return next.join('\n').replace(/\n*$/, '\n');
}

export function ensureApiKey(existing?: string): string {
  if (existing && existing !== 'change-me' && existing.length >= 16) return existing;
  return randomBytes(32).toString('hex');
}

/** `~/.acl/model-compute.json` (or `$ACL_MODEL_COMPUTE`): the CPU/GPU choice shared with the UI's Settings panel. */
export const computeChoicePath = (): string => process.env.ACL_MODEL_COMPUTE || join(aclHome(), 'model-compute.json');

/** The saved CPU/GPU choice, or null when none was made (missing or unreadable file). */
export function readComputeChoice(path = computeChoicePath()): boolean | null {
  try {
    const v = JSON.parse(readFileSync(path, 'utf8')) as { gpu?: unknown };
    return typeof v.gpu === 'boolean' ? v.gpu : null;
  } catch {
    return null;
  }
}

/**
 * The CPU/GPU choice in effect, by the same rule `pnpm llama` and the Settings panel use (`effectiveGpu` in
 * packages/ui/src/model-compute.ts): the saved choice, else ACL_LLAMA_GPU from `.env`. The Settings panel and a GPU
 * start that fails write only the saved choice, so `.env` alone can be out of date.
 */
export function effectiveGpu(envValues: Readonly<Record<string, string | undefined>>, path = computeChoicePath()): boolean {
  return readComputeChoice(path) ?? /^(on|true|1)$/i.test(envValues.ACL_LLAMA_GPU ?? '');
}

export interface WriteConfigOptions {
  envPath: string;
  provider: 'ollama' | 'llamacpp' | 'stub' | 'docker';
  gpu: boolean;
  model?: string;
  llamaServerBin?: string;
  profile?: string;
  defaultNetwork?: 'sepolia' | 'anvil';
}

export function writeAclConfig(opts: WriteConfigOptions): void {
  mkdirSync(dirname(opts.envPath), { recursive: true });
  const existingText = existsSync(opts.envPath) ? readFileSync(opts.envPath, 'utf8') : '';
  const existing = parseEnvText(existingText);
  const apiKey = ensureApiKey(existing.ACL_LLM_API_KEY);

  const updates: Record<string, string | null> = {
    ACL_LLM_API_KEY: apiKey,
    ACL_LLM_THINKING: 'off',
    // 120000 was the old default, too short for a cold CPU model: move it to the new one.
    ACL_LLM_TIMEOUT_MS: existing.ACL_LLM_TIMEOUT_MS && existing.ACL_LLM_TIMEOUT_MS !== '120000' ? existing.ACL_LLM_TIMEOUT_MS : '300000',
    ACL_DEFAULT_NETWORK: opts.defaultNetwork ?? existing.ACL_DEFAULT_NETWORK ?? 'sepolia',
    ACL_MODEL_PROFILE: opts.profile ?? null,
    ACL_RUN_MODE: opts.provider,
  };

  if (opts.provider === 'ollama') {
    updates.ACL_LLM_PROVIDER = 'ollama';
    updates.ACL_LLM_URL = 'http://127.0.0.1:11434';
    updates.ACL_LLM_MODEL = opts.model ?? existing.ACL_LLM_MODEL ?? 'qwen3:4b-instruct-2507-q4_K_M';
    updates.ACL_LLAMA_GPU = opts.gpu ? 'on' : 'off';
  } else if (opts.provider === 'llamacpp') {
    updates.ACL_LLM_PROVIDER = 'llamacpp';
    updates.ACL_LLM_URL = 'http://127.0.0.1:8080';
    updates.ACL_LLM_MODEL = null;
    if (opts.model) updates.ACL_LLAMA_MODEL = opts.model.replaceAll('\\', '/');
    if (opts.llamaServerBin) updates.ACL_LLAMA_SERVER = opts.llamaServerBin.replaceAll('\\', '/');
    updates.ACL_LLAMA_GPU = opts.gpu ? 'on' : 'off';
    updates.ACL_LLAMA_CTX = existing.ACL_LLAMA_CTX ?? '8192';
  } else if (opts.provider === 'docker') {
    updates.ACL_LLM_PROVIDER = 'llamacpp';
    updates.ACL_LLM_URL = 'http://127.0.0.1:8080';
    updates.ACL_LLM_MODEL = null;
    updates.ACL_LLAMA_MODEL = opts.model ? opts.model.replaceAll('\\', '/') : null;
    updates.ACL_LLAMA_GPU = 'off';
  } else {
    updates.ACL_LLM_PROVIDER = 'llamacpp';
    updates.ACL_LLAMA_GPU = 'off';
  }

  const merged = mergeEnvText(existingText, updates);
  const tmpEnv = `${opts.envPath}.${process.pid}.tmp`;
  writeFileSync(tmpEnv, merged, 'utf8');
  renameSync(tmpEnv, opts.envPath);

  // Sync ~/.acl/model-compute.json so `llama.ts` and the Settings panel match the chosen GPU/CPU mode. Docker and stub
  // force CPU in .env without the user choosing it, so they leave the saved choice alone for a later local run.
  if (opts.provider === 'docker' || opts.provider === 'stub') return;
  const computeFile = computeChoicePath();
  mkdirSync(dirname(computeFile), { recursive: true });
  const tmpCompute = `${computeFile}.${process.pid}.tmp`;
  writeFileSync(tmpCompute, JSON.stringify({ gpu: opts.gpu }, null, 2) + '\n', 'utf8');
  renameSync(tmpCompute, computeFile);
}
