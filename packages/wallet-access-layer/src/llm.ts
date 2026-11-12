/**
 * Hardened Local LLM Runtime Client (§5.4, §5.15, §11.9).
 * Single shared client for all components (Planner, Reader, Explainer).
 * Supports ModelProfile configuration, native GGUF chat templates, and profile-keyed record/replay.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import type { ModelProfile } from './profile.ts';

export type LLMRuntimeMode = 'LIVE' | 'RECORD' | 'REPLAY';

export interface LLMMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LLMRuntimeConfig {
  host?: string;
  port?: number;
  apiKey: string;
  endpoint?: string;
  modelName?: string;
  mode?: LLMRuntimeMode;
  recordDir?: string;
  modelHash?: string;
  profileId?: string;
  profile?: ModelProfile;
  temperature?: number;
  seed?: number;
  timeoutMs?: number;
}

export interface LLMCompletionRequest<T> {
  messages: LLMMessage[];
  schema: z.ZodType<T>;
  schemaName?: string;
  temperature?: number;
  seed?: number;
  channel?: 'AI1_PLANNER' | 'AI2_READER' | 'AI1_EXPLAINER' | string;
}

export interface LLMCompletionResponse<T> {
  data: T;
  rawText: string;
  cached: boolean;
  durationMs: number;
  profileId: string;
}

export type C4OverrideHandler = (
  request: LLMCompletionRequest<any>,
) => Promise<any | null> | any | null;

export function zodToJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  if (typeof (z as any).toJSONSchema === 'function') {
    return (z as any).toJSONSchema(schema) as Record<string, unknown>;
  }
  // Fail closed: a bare object schema would remove the output grammar.
  throw new Error('zod toJSONSchema is unavailable; refusing to call the model without an output grammar');
}

export class HardenedLLMClient {
  private readonly config: Required<Omit<LLMRuntimeConfig, 'recordDir' | 'profile' | 'endpoint' | 'modelName'>> & {
    recordDir?: string;
    profile?: ModelProfile;
    endpoint?: string;
    modelName?: string;
  };
  private readonly profileId: string;
  private c4OverrideHandler: C4OverrideHandler | null = null;

  constructor(config: LLMRuntimeConfig) {
    const host = config.host ?? '127.0.0.1';
    if (host !== '127.0.0.1' && host !== 'localhost') {
      throw new Error(`Security violation (§5.15): llama-server host must be 127.0.0.1 or localhost, got ${host}`);
    }
    if (!config.apiKey || config.apiKey.trim() === '') {
      throw new Error('Security violation (§5.15): llama-server apiKey is mandatory for surface hardening');
    }

    const profileId = config.profile?.id ?? config.profileId ?? 'qwen3-4b-2507';
    const modelHash = config.profile?.model_hash ?? config.modelHash ?? 'qwen3-4b-instruct-2507-q4_k_m';
    const temperature = config.temperature ?? config.profile?.temperature ?? 0;
    const seed = config.seed ?? config.profile?.seed ?? 42;

    this.profileId = profileId;
    this.config = {
      host,
      port: config.port ?? 8080,
      apiKey: config.apiKey,
      endpoint: config.endpoint,
      modelName: config.modelName,
      mode: config.mode ?? 'LIVE',
      recordDir: config.recordDir,
      profileId,
      profile: config.profile,
      modelHash,
      temperature,
      seed,
      timeoutMs: config.timeoutMs ?? 30000,
    };
  }

  public getProfileId(): string {
    return this.profileId;
  }

  public getProfile(): ModelProfile | undefined {
    return this.config.profile;
  }

  public setC4Override(handler: C4OverrideHandler | null): void {
    this.c4OverrideHandler = handler;
  }

  public getMode(): LLMRuntimeMode {
    return this.config.mode;
  }

  public setMode(mode: LLMRuntimeMode): void {
    this.config.mode = mode;
  }

  private saveRecording(fingerprint: string, data: unknown): void {
    if (this.config.mode === 'RECORD' && this.config.recordDir) {
      // Namespace recordings by profile ID so 4B and 1.7B can sit side by side
      const profileDir = path.join(this.config.recordDir, this.profileId);
      fs.mkdirSync(profileDir, { recursive: true });
      const cachePath = path.join(profileDir, `${fingerprint}.json`);
      fs.writeFileSync(cachePath, JSON.stringify(data, null, 2), 'utf-8');
    }
  }

  public async complete<T>(request: LLMCompletionRequest<T>): Promise<LLMCompletionResponse<T>> {
    const startTime = performance.now();
    const temp = request.temperature ?? this.config.temperature;
    const seed = request.seed ?? this.config.seed;
    const schemaName = request.schemaName ?? 'output_schema';
    const jsonSchema = zodToJsonSchema(request.schema);

    // Profile ID is included in fingerprint so 4B vs 1.7B records are disambiguated
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify({
          profileId: this.profileId,
          modelHash: this.config.modelHash,
          messages: request.messages,
          temp,
          seed,
          schemaName,
          jsonSchema,
        }),
      )
      .digest('hex');

    if (this.c4OverrideHandler) {
      const c4Result = await this.c4OverrideHandler(request);
      if (c4Result !== null && c4Result !== undefined) {
        const validated = request.schema.parse(c4Result);
        this.saveRecording(fingerprint, c4Result);
        return {
          data: validated,
          rawText: JSON.stringify(c4Result),
          cached: false,
          durationMs: performance.now() - startTime,
          profileId: this.profileId,
        };
      }
    }

    if (this.config.mode === 'REPLAY') {
      if (!this.config.recordDir) {
        throw new Error('LLMRuntimeConfig.recordDir is required when running in REPLAY mode');
      }
      // Check namespaced profile dir first, fallback to flat dir
      let cachePath = path.join(this.config.recordDir, this.profileId, `${fingerprint}.json`);
      if (!fs.existsSync(cachePath)) {
        cachePath = path.join(this.config.recordDir, `${fingerprint}.json`);
      }
      if (!fs.existsSync(cachePath)) {
        throw new Error(`[REPLAY] Cache miss for fingerprint: ${fingerprint} (profile: ${this.profileId}) in ${this.config.recordDir}`);
      }
      const rawText = fs.readFileSync(cachePath, 'utf-8');
      const parsedJson = JSON.parse(rawText);
      const data = request.schema.parse(parsedJson);
      return {
        data,
        rawText,
        cached: true,
        durationMs: performance.now() - startTime,
        profileId: this.profileId,
      };
    }

    const url = `http://${this.config.host}:${this.config.port}/v1/chat/completions`;
    const body = {
      messages: request.messages,
      temperature: temp,
      seed,
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: schemaName,
          strict: true,
          schema: jsonSchema,
        },
      },
    };

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.timeoutMs);

    let rawText: string;
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.config.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        throw new Error(`llama-server responded with HTTP ${resp.status}: ${errText}`);
      }

      const respJson: any = await resp.json();
      rawText = respJson.choices?.[0]?.message?.content ?? '';
    } finally {
      clearTimeout(timeout);
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      throw new Error(`llama-server output is not valid JSON: ${rawText}`);
    }

    const data = request.schema.parse(parsedJson);
    this.saveRecording(fingerprint, parsedJson);

    return {
      data,
      rawText,
      cached: false,
      durationMs: performance.now() - startTime,
      profileId: this.profileId,
    };
  }
}
