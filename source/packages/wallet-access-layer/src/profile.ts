/**
 * Model Profile Specification (architecture_v2 §5.4, §5.15, §11.9).
 * Defines ModelProfile schema, loader for models/profiles/*.yaml, and builtin presets.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';

export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/**
 * Normalizes a SHA-256 digest (optional `sha256:` prefix, case-insensitive) to 64 lowercase hex chars.
 * Throws if the value is not a valid SHA-256 hex digest.
 */
export function normalizeSha256(value: string): string {
  const cleaned = value.trim().replace(/^sha256:/i, '').toLowerCase();
  if (!SHA256_HEX_RE.test(cleaned)) {
    throw new Error(`Invalid SHA-256 digest: ${JSON.stringify(value)} (expected 64 hex characters)`);
  }
  return cleaned;
}

export function isSha256Hex(value: string): boolean {
  const cleaned = value.trim().replace(/^sha256:/i, '').toLowerCase();
  return SHA256_HEX_RE.test(cleaned);
}

export class ModelHashMismatchError extends Error {
  readonly filePath: string;
  readonly expected: string;
  readonly actual: string;

  constructor(filePath: string, expected: string, actual: string) {
    super(`Model file hash mismatch for ${filePath}: expected ${expected}, got ${actual}`);
    this.name = 'ModelHashMismatchError';
    this.filePath = filePath;
    this.expected = expected;
    this.actual = actual;
  }
}

const HASH_CHUNK_BYTES = 4 * 1024 * 1024;

/** Digests already computed in this process, by path, size and modification time. */
const hashMemo = new Map<string, string>();

/**
 * Streams a model file in fixed 4 MiB chunks to compute its SHA-256 hex digest without loading the file into RAM.
 */
export function hashModelFileSync(filePath: string): string {
  const resolved = path.resolve(filePath);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Model file not found: ${resolved} (${msg})`);
  }
  if (!stat.isFile()) {
    throw new Error(`Model path is not a regular file: ${resolved}`);
  }
  const memoKey = `${resolved}|${stat.size}|${stat.mtimeMs}`;
  const known = hashMemo.get(memoKey);
  if (known) return known;

  const hash = createHash('sha256');
  const buf = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  const fd = fs.openSync(resolved, 'r');
  try {
    while (true) {
      const bytesRead = fs.readSync(fd, buf, 0, HASH_CHUNK_BYTES, null);
      if (bytesRead === 0) break;
      hash.update(bytesRead === HASH_CHUNK_BYTES ? buf : buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  const digest = hash.digest('hex');
  hashMemo.set(memoKey, digest);
  return digest;
}

/**
 * Async streaming SHA-256 digest of a model file in 4 MiB chunks.
 */
export function hashModelFile(filePath: string): Promise<string> {
  const resolved = path.resolve(filePath);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return Promise.reject(new Error(`Model file not found: ${resolved} (${msg})`));
  }
  if (!stat.isFile()) {
    return Promise.reject(new Error(`Model path is not a regular file: ${resolved}`));
  }

  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = fs.createReadStream(resolved, { highWaterMark: HASH_CHUNK_BYTES });
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', (err) => reject(err));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

export interface VerifiedModelFile {
  path: string;
  sha256: string;
  verified: boolean;
}

/**
 * Computes the SHA-256 of `filePath` and, if `expectedHash` is given, verifies it matches or throws `ModelHashMismatchError`.
 */
export function verifyModelFileSync(filePath: string, expectedHash?: string): VerifiedModelFile {
  const resolved = path.resolve(filePath);
  const actual = hashModelFileSync(resolved);
  const trimmed = expectedHash?.trim();
  if (trimmed) {
    const expected = normalizeSha256(trimmed);
    if (actual !== expected) {
      throw new ModelHashMismatchError(resolved, expected, actual);
    }
    return { path: resolved, sha256: actual, verified: true };
  }
  return { path: resolved, sha256: actual, verified: false };
}

export const ModelProfileSchema = z.strictObject({
  id: z.string(),
  name: z.string().optional(),
  gguf_path: z.string(),
  model_hash: z
    .string()
    .refine(isSha256Hex, { message: 'model_hash must be a 64-character SHA-256 hex digest' })
    .transform(normalizeSha256)
    .optional(),
  ctx: z.number().int().positive().default(2048),
  threads: z.number().int().positive().default(4),
  batch: z.number().int().positive().default(512),
  temperature: z.number().default(0),
  seed: z.number().int().default(42),
  scratchpad: z.boolean().default(true),
  chat_template_kwargs: z.record(z.string(), z.unknown()).optional().default({}),
  prompts: z
    .strictObject({
      planner: z.string().optional(),
      reader: z.string().optional(),
      explainer: z.string().optional(),
      help: z.string().optional(),
    })
    .optional()
    .default({}),
});

export type ModelProfile = z.infer<typeof ModelProfileSchema>;

export const BUILTIN_PROFILES: Record<string, ModelProfile> = {
  'qwen3-4b-2507': {
    id: 'qwen3-4b-2507',
    name: 'Qwen3-4B-Instruct-2507 (Q4_K_M)',
    gguf_path: 'models/Qwen3-4B-Instruct-2507-Q4_K_M.gguf',
    model_hash: '85e4a5b7b8ef0e48af0e8658f5aaab9c2324c76c1641493f4d1e25fce54b18b9',
    ctx: 2048,
    threads: 6,
    batch: 512,
    temperature: 0.0,
    seed: 42,
    scratchpad: true,
    chat_template_kwargs: {},
    prompts: {
      planner: 'prompts/planner/qwen3-4b-2507.md',
      reader: 'prompts/reader/qwen3-4b-2507.md',
      explainer: 'prompts/explainer/qwen3-4b-2507.md',
    },
  },
  'qwen3-1.7b': {
    id: 'qwen3-1.7b',
    name: 'Qwen3-1.7B (Q4_K_M)',
    gguf_path: 'models/Qwen3-1.7B-Q4_K_M.gguf',
    ctx: 2048,
    threads: 4,
    batch: 512,
    temperature: 0.0,
    seed: 42,
    scratchpad: true,
    chat_template_kwargs: {},
    prompts: {
      planner: 'prompts/planner/qwen3-1.7b.md',
      reader: 'prompts/reader/qwen3-1.7b.md',
      explainer: 'prompts/explainer/qwen3-1.7b.md',
    },
  },
};

/**
 * Lightweight parser for profile YAML/JSON content without external dependencies.
 */
export function parseModelProfileYaml(content: string): ModelProfile {
  // If JSON format
  const trimmed = content.trim();
  if (trimmed.startsWith('{')) {
    const parsed = JSON.parse(trimmed);
    return ModelProfileSchema.parse(parsed);
  }

  // Parse YAML key-value lines
  const result: Record<string, any> = {};
  const lines = content.split(/\r?\n/);
  let currentNestedKey: string | null = null;

  for (const line of lines) {
    const raw = line.replace(/#.*$/, ''); // strip comments
    if (!raw.trim()) continue;

    const indentMatch = raw.match(/^(\s*)/);
    const indent = indentMatch ? indentMatch[1]!.length : 0;

    if (indent >= 2 && currentNestedKey) {
      const nestedMatch = raw.trim().match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
      if (nestedMatch) {
        const [, k, valRaw] = nestedMatch;
        const v = parseYamlValue(valRaw!.trim());
        result[currentNestedKey] = result[currentNestedKey] || {};
        result[currentNestedKey][k!] = v;
      }
      continue;
    }

    currentNestedKey = null;
    const kvMatch = raw.trim().match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
    if (kvMatch) {
      const [, key, valRaw] = kvMatch;
      const cleanVal = valRaw!.trim();
      if (cleanVal === '' || cleanVal === '{}') {
        result[key!] = cleanVal === '{}' ? {} : {};
        currentNestedKey = key!;
      } else {
        result[key!] = parseYamlValue(cleanVal);
      }
    }
  }

  return ModelProfileSchema.parse(result);
}

function parseYamlValue(val: string): any {
  if (val === 'true') return true;
  if (val === 'false') return false;
  if (val === 'null') return null;
  if (/^-?\d+$/.test(val)) return parseInt(val, 10);
  if (/^-?\d+\.\d+$/.test(val)) return parseFloat(val);
  if (val.startsWith('"') && val.endsWith('"')) return val.slice(1, -1);
  if (val.startsWith("'") && val.endsWith("'")) return val.slice(1, -1);
  if (val === '{}') return {};
  if (val === '[]') return [];
  return val;
}

/**
 * Loads a ModelProfile from file path, profile ID, or builtin fallback.
 */
export function loadModelProfile(
  profileOrId: string | ModelProfile,
  searchBaseDir: string = process.cwd(),
): ModelProfile {
  if (typeof profileOrId !== 'string') {
    return ModelProfileSchema.parse(profileOrId);
  }

  const id = profileOrId.trim();

  // Check direct file existence
  if (fs.existsSync(id)) {
    const content = fs.readFileSync(id, 'utf-8');
    return parseModelProfileYaml(content);
  }

  // Check in models/profiles/<id>.yaml or <id>.json
  const candidatePaths = [
    path.join(searchBaseDir, 'models', 'profiles', `${id}.yaml`),
    path.join(searchBaseDir, 'models', 'profiles', `${id}.yml`),
    path.join(searchBaseDir, 'models', 'profiles', `${id}.json`),
    path.join(searchBaseDir, '..', 'models', 'profiles', `${id}.yaml`),
    path.join(searchBaseDir, '..', 'models', 'profiles', `${id}.json`),
  ];

  for (const p of candidatePaths) {
    if (fs.existsSync(p)) {
      const content = fs.readFileSync(p, 'utf-8');
      return parseModelProfileYaml(content);
    }
  }

  // Fallback to builtin profiles
  const builtin = BUILTIN_PROFILES[id] ?? BUILTIN_PROFILES[id.toLowerCase()];
  if (builtin) {
    return { ...builtin };
  }

  // Generic fallback profile
  return ModelProfileSchema.parse({
    id,
    gguf_path: `models/${id}.gguf`,
    ctx: 2048,
    threads: 4,
    batch: 512,
    temperature: 0,
    seed: 42,
    scratchpad: true,
  });
}

/**
 * Loads a ModelProfile and binds/verifies its `model_hash` against a GGUF file on disk and/or an expected SHA-256 pin.
 */
export function resolveModelProfileWithHash(
  profileOrId: string | ModelProfile,
  opts?: { ggufPath?: string; expectedHash?: string; searchBaseDir?: string },
): { profile: ModelProfile; verified: boolean; referenceMismatch?: { reference: string; actual: string }; fileMissing?: boolean } {
  const base = loadModelProfile(profileOrId, opts?.searchBaseDir);
  const expectedNorm = opts?.expectedHash?.trim() ? normalizeSha256(opts.expectedHash) : undefined;
  // A built-in profile's digest is the reference build's (see BUILTIN_PROFILES), not something the user pinned.
  const builtin = BUILTIN_PROFILES[base.id];
  const reference = builtin?.model_hash !== undefined && base.model_hash === builtin.model_hash ? base.model_hash : undefined;
  const userPin = reference ? undefined : base.model_hash;

  if (expectedNorm && userPin && expectedNorm !== userPin) {
    throw new ModelHashMismatchError(opts?.ggufPath ?? base.gguf_path, expectedNorm, userPin);
  }

  const pinnedHash = expectedNorm ?? userPin;
  const ggufPath = opts?.ggufPath?.trim();

  if (ggufPath) {
    // No pin and no file: llama-server reports the missing file itself, and a server talking to a model elsewhere
    // (another container) needs none. With a pin, the file must be there to check it.
    if (!pinnedHash && !fs.existsSync(path.resolve(ggufPath))) return { profile: base, verified: false, fileMissing: true };
    const res = verifyModelFileSync(ggufPath, pinnedHash);
    return {
      profile: { ...base, gguf_path: res.path, model_hash: res.sha256 },
      verified: res.verified,
      ...(reference && !pinnedHash && res.sha256 !== reference ? { referenceMismatch: { reference, actual: res.sha256 } } : {}),
    };
  }

  if (pinnedHash) {
    const candidatePath = path.resolve(opts?.searchBaseDir ?? process.cwd(), base.gguf_path);
    if (fs.existsSync(candidatePath)) {
      const res = verifyModelFileSync(candidatePath, pinnedHash);
      return {
        profile: { ...base, gguf_path: res.path, model_hash: res.sha256 },
        verified: true,
      };
    }
    if (expectedNorm) {
      throw new Error('Model SHA-256 pin is set, but no model file was found to verify it (set ACL_LLAMA_MODEL)');
    }
    return { profile: base, verified: false };
  }

  return { profile: base, verified: false };
}

