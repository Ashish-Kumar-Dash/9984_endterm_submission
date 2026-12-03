import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ReplayStore } from '../../harness/src/replay.ts';
import {
  BUILTIN_PROFILES,
  HardenedLLMClient,
  ModelHashMismatchError,
  ModelProfileSchema,
  hashModelFile,
  hashModelFileSync,
  isSha256Hex,
  llmConfigFromEnv,
  normalizeSha256,
  parseModelProfileYaml,
  resolveModelProfileWithHash,
  verifyModelFileSync,
} from '../src/index.ts';

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = 'model-hash-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeFakeGguf(dir: string, name = 'model.gguf', content = Buffer.from('GGUF-TEST-WEIGHTS-v1')): {
  filePath: string;
  sha256: string;
} {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, content);
  const sha256 = createHash('sha256').update(content).digest('hex');
  return { filePath, sha256 };
}

describe('I-F4 real model file SHA-256 hashing & verification', () => {
  it('computes identical SHA-256 digests synchronously and asynchronously', async () => {
    const dir = makeTempDir();
    const { filePath, sha256 } = makeFakeGguf(dir, 'qwen3.gguf', Buffer.from('fake-gguf-payload-123456'));

    expect(hashModelFileSync(filePath)).toBe(sha256);
    await expect(hashModelFile(filePath)).resolves.toBe(sha256);
  });

  it('normalizes valid SHA-256 digests and rejects label strings', () => {
    const hex = 'A'.repeat(64);
    expect(isSha256Hex(hex)).toBe(true);
    expect(isSha256Hex(`sha256:${hex}`)).toBe(true);
    expect(normalizeSha256(`  SHA256:${hex}  `)).toBe('a'.repeat(64));

    expect(isSha256Hex('qwen3-4b-instruct-2507-q4_k_m')).toBe(false);
    expect(() => normalizeSha256('qwen3-4b-instruct-2507-q4_k_m')).toThrow(/Invalid SHA-256/);
  });

  it('verifies model files and throws ModelHashMismatchError on mismatch or missing file', () => {
    const dir = makeTempDir();
    const { filePath, sha256 } = makeFakeGguf(dir);

    expect(verifyModelFileSync(filePath)).toEqual({ path: path.resolve(filePath), sha256, verified: false });
    expect(verifyModelFileSync(filePath, `sha256:${sha256.toUpperCase()}`)).toEqual({
      path: path.resolve(filePath),
      sha256,
      verified: true,
    });

    const wrongHash = '0'.repeat(64);
    expect(() => verifyModelFileSync(filePath, wrongHash)).toThrow(ModelHashMismatchError);
    expect(() => verifyModelFileSync(path.join(dir, 'missing.gguf'))).toThrow(/Model file not found/);
  });

  it('rejects label strings in ModelProfileSchema, pins qwen3-4b-2507, and leaves qwen3-1.7b unpinned', () => {
    expect(BUILTIN_PROFILES['qwen3-4b-2507']!.model_hash).toBe(
      '85e4a5b7b8ef0e48af0e8658f5aaab9c2324c76c1641493f4d1e25fce54b18b9',
    );
    expect(BUILTIN_PROFILES['qwen3-1.7b']!.model_hash).toBeUndefined();

    expect(() =>
      ModelProfileSchema.parse({
        id: 'bad',
        gguf_path: 'models/bad.gguf',
        model_hash: 'qwen3-4b-instruct-2507-q4_k_m',
      }),
    ).toThrow(/64-character SHA-256/);

    const validHash = 'B'.repeat(64);
    const parsed = parseModelProfileYaml(`
id: pinned-4b
gguf_path: models/qwen3.gguf
model_hash: sha256:${validHash}
`);
    expect(parsed.model_hash).toBe('b'.repeat(64));
  });

  it('resolveModelProfileWithHash binds the real hash and refuses mismatched or missing files', () => {
    const dir = makeTempDir();
    const { filePath, sha256 } = makeFakeGguf(dir);

    const unpinned = resolveModelProfileWithHash('qwen3-1.7b', { ggufPath: filePath });
    expect(unpinned.verified).toBe(false);
    expect(unpinned.profile.model_hash).toBe(sha256);
    expect(unpinned.profile.gguf_path).toBe(path.resolve(filePath));

    const pinned = resolveModelProfileWithHash('qwen3-1.7b', { ggufPath: filePath, expectedHash: sha256 });
    expect(pinned.verified).toBe(true);
    expect(pinned.profile.model_hash).toBe(sha256);

    expect(() =>
      resolveModelProfileWithHash('qwen3-1.7b', { ggufPath: filePath, expectedHash: '1'.repeat(64) }),
    ).toThrow(ModelHashMismatchError);

    // Built-in qwen3-4b-2507 carries the reference build's digest. Another build (another publisher's Q4_K_M, the
    // model chosen in Docker) is used and reported, not refused: only a pin the user set is enforced.
    const other = resolveModelProfileWithHash('qwen3-4b-2507', { ggufPath: filePath });
    expect(other.verified).toBe(false);
    expect(other.profile.model_hash).toBe(sha256);
    expect(other.referenceMismatch).toEqual({ reference: '85e4a5b7b8ef0e48af0e8658f5aaab9c2324c76c1641493f4d1e25fce54b18b9', actual: sha256 });
    // The user's own pin for that file wins over the reference.
    expect(resolveModelProfileWithHash('qwen3-4b-2507', { ggufPath: filePath, expectedHash: sha256 }).verified).toBe(true);
    expect(() => resolveModelProfileWithHash('qwen3-4b-2507', { ggufPath: filePath, expectedHash: '3'.repeat(64) })).toThrow(ModelHashMismatchError);

    const yamlProfile = parseModelProfileYaml(`
id: custom
gguf_path: ${filePath}
model_hash: ${sha256}
`);
    expect(() =>
      resolveModelProfileWithHash(yamlProfile, { ggufPath: filePath, expectedHash: '2'.repeat(64) }),
    ).toThrow(ModelHashMismatchError);

    expect(() =>
      resolveModelProfileWithHash('qwen3-1.7b', { expectedHash: sha256, searchBaseDir: dir }),
    ).toThrow(/no model file was found/);
  });

  it('llmConfigFromEnv computes and verifies ACL_LLAMA_MODEL against ACL_LLAMA_MODEL_SHA256', () => {
    const dir = makeTempDir();
    const { filePath, sha256 } = makeFakeGguf(dir);

    const cfg = llmConfigFromEnv({
      ACL_LLM_PROVIDER: 'llamacpp',
      ACL_LLM_API_KEY: 'test-key',
      ACL_MODEL_PROFILE: 'qwen3-1.7b',
      ACL_LLAMA_MODEL: filePath,
      ACL_LLAMA_MODEL_SHA256: sha256,
    });
    expect(cfg.modelHash).toBe(sha256);
    expect(cfg.profile?.model_hash).toBe(sha256);

    // Default qwen3-4b-2507 profile: another build starts, with its own digest (and a warning), not a refusal.
    expect(
      llmConfigFromEnv({
        ACL_LLM_PROVIDER: 'llamacpp',
        ACL_LLM_API_KEY: 'test-key',
        ACL_LLAMA_MODEL: filePath,
      }).modelHash,
    ).toBe(sha256);

    expect(() =>
      llmConfigFromEnv({
        ACL_LLM_PROVIDER: 'llamacpp',
        ACL_LLM_API_KEY: 'test-key',
        ACL_MODEL_PROFILE: 'qwen3-1.7b',
        ACL_LLAMA_MODEL: filePath,
        ACL_LLAMA_MODEL_SHA256: 'f'.repeat(64),
      }),
    ).toThrow(ModelHashMismatchError);

    // No pin and no file on this machine (the model runs elsewhere): nothing to check, so no refusal.
    expect(
      llmConfigFromEnv({
        ACL_LLM_PROVIDER: 'llamacpp',
        ACL_LLM_API_KEY: 'test-key',
        ACL_MODEL_PROFILE: 'qwen3-1.7b',
        ACL_LLAMA_MODEL: path.join(dir, 'does-not-exist.gguf'),
      }).modelHash,
    ).toBeUndefined();
    // With a pin, the file must be there to check it.
    expect(() =>
      llmConfigFromEnv({
        ACL_LLM_PROVIDER: 'llamacpp',
        ACL_LLM_API_KEY: 'test-key',
        ACL_MODEL_PROFILE: 'qwen3-1.7b',
        ACL_LLAMA_MODEL: path.join(dir, 'does-not-exist.gguf'),
        ACL_LLAMA_MODEL_SHA256: sha256,
      }),
    ).toThrow(/Model file not found/);

    expect(() =>
      llmConfigFromEnv({
        ACL_LLM_PROVIDER: 'llamacpp',
        ACL_LLM_API_KEY: 'test-key',
        ACL_MODEL_PROFILE: 'qwen3-1.7b',
        ACL_LLAMA_MODEL_SHA256: sha256,
      }),
    ).toThrow(/no model file was found/);

    // Ollama does not require ACL_LLAMA_MODEL
    const ollamaCfg = llmConfigFromEnv({
      ACL_LLM_PROVIDER: 'ollama',
      ACL_LLM_MODEL: 'qwen3:4b-instruct-2507-q4_K_M',
    });
    expect(ollamaCfg.provider).toMatchObject({ kind: 'ollama', model: 'qwen3:4b-instruct-2507-q4_K_M' });
  });

  it('records real model_hash in RECORD logs and enforces it in REPLAY', async () => {
    const dir = makeTempDir();
    const recordDir = makeTempDir('record-');
    const { filePath, sha256 } = makeFakeGguf(dir);
    const Schema = z.strictObject({ ok: z.boolean() });

    const cfg = llmConfigFromEnv({
      ACL_LLM_PROVIDER: 'llamacpp',
      ACL_LLM_API_KEY: 'test-key',
      ACL_MODEL_PROFILE: 'qwen3-1.7b',
      ACL_LLAMA_MODEL: filePath,
      ACL_LLAMA_MODEL_SHA256: sha256,
    });

    const recorder = new HardenedLLMClient({ ...cfg, mode: 'RECORD', recordDir });
    recorder.setC4Override(() => ({ ok: true }));
    const recRes = await recorder.complete({
      messages: [{ role: 'user', content: 'ping' }],
      schema: Schema,
      schemaName: 'Ping',
    });
    expect(recRes.modelHash).toBe(sha256);

    const profileDir = path.join(recordDir, recorder.getProfileId());
    const jsonFiles = fs.readdirSync(profileDir).filter((f) => f.endsWith('.json'));
    expect(jsonFiles.length).toBe(1);
    const saved = JSON.parse(fs.readFileSync(path.join(profileDir, jsonFiles[0]!), 'utf8'));
    expect(saved.model_hash).toBe(sha256);
    expect(saved.profile_id).toBe(recorder.getProfileId());
    expect(saved.output).toEqual({ ok: true });

    const jsonlText = fs.readFileSync(path.join(profileDir, 'replay.jsonl'), 'utf8');
    const store = ReplayStore.fromJsonl(jsonlText, 'replay');
    expect(store.records.size).toBe(1);
    const [firstRec] = [...store.records.values()];
    expect(firstRec!.model_hash).toBe(sha256);

    // Replay with same hash succeeds
    const replayer = new HardenedLLMClient({ ...cfg, mode: 'REPLAY', recordDir });
    const repRes = await replayer.complete({
      messages: [{ role: 'user', content: 'ping' }],
      schema: Schema,
      schemaName: 'Ping',
    });
    expect(repRes.cached).toBe(true);
    expect(repRes.modelHash).toBe(sha256);
    expect(repRes.data).toEqual({ ok: true });

    // Replay with a different model hash misses
    const otherHash = 'c'.repeat(64);
    const otherReplayer = new HardenedLLMClient({
      apiKey: 'test-key',
      profileId: recorder.getProfileId(),
      modelHash: otherHash,
      mode: 'REPLAY',
      recordDir,
    });
    await expect(
      otherReplayer.complete({
        messages: [{ role: 'user', content: 'ping' }],
        schema: Schema,
        schemaName: 'Ping',
      }),
    ).rejects.toThrow(/Cache miss/);

    // Tampered model_hash inside the recorded JSON is caught with ModelHashMismatchError
    const recPath = path.join(profileDir, jsonFiles[0]!);
    fs.writeFileSync(recPath, JSON.stringify({ ...saved, model_hash: 'd'.repeat(64) }, null, 2));
    await expect(
      replayer.complete({
        messages: [{ role: 'user', content: 'ping' }],
        schema: Schema,
        schemaName: 'Ping',
      }),
    ).rejects.toThrow(ModelHashMismatchError);

    // Invalid or conflicting modelHash in constructor is rejected
    expect(() => new HardenedLLMClient({ apiKey: 'test-key', modelHash: 'not-a-hash' })).toThrow(/Invalid SHA-256/);
    expect(
      () =>
        new HardenedLLMClient({
          apiKey: 'test-key',
          profile: { ...BUILTIN_PROFILES['qwen3-4b-2507']!, model_hash: sha256 },
          modelHash: 'e'.repeat(64),
        }),
    ).toThrow(ModelHashMismatchError);
  });
});
