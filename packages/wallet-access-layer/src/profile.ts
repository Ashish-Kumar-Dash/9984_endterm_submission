/**
 * Model Profile Specification (architecture_v2 §5.4, §5.15, §11.9).
 * Defines ModelProfile schema, loader for models/profiles/*.yaml, and builtin presets.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';

export const ModelProfileSchema = z.strictObject({
  id: z.string(),
  name: z.string().optional(),
  gguf_path: z.string(),
  model_hash: z.string(),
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
    model_hash: 'qwen3-4b-instruct-2507-q4_k_m',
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
    model_hash: 'qwen3-1.7b-q4_k_m',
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
    model_hash: id,
    ctx: 2048,
    threads: 4,
    batch: 512,
    temperature: 0,
    seed: 42,
    scratchpad: true,
  });
}

