/**
 * Hardened LLM Runtime Client (§5.4, §5.15, §11.9).
 * Single shared client for all components (Planner, Reader, Explainer).
 * Supports ModelProfile configuration, swappable providers (provider.ts), and profile-keyed record/replay.
 *
 * Providers: llama-server (default), Ollama, or a remote OpenAI-compatible API. A request that leaves the device
 * (remote provider, or `privacy: 'strict'` for a local closed-weight model) goes through the strict alias pass and
 * needs the user's approval of an exact preview first (remote-filter.ts). Without an approval callback the client
 * refuses to send.
 */
import { devStep, devTraceActive } from '@acl/interfaces/dev-trace';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import {
  loadModelProfile,
  ModelHashMismatchError,
  normalizeSha256,
  resolveModelProfileWithHash,
  type ModelProfile,
} from './profile.ts';
import { resolveProvider, type ProviderKind, type ProviderSettings, type ResolvedProvider } from './provider.ts';
import { aliasForRemote, type AliasEntry } from './remote-filter.ts';

export type LLMRuntimeMode = 'LIVE' | 'RECORD' | 'REPLAY';

export interface LLMMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** Exactly what one request will send, for the user to approve before it leaves the device. */
export interface EgressPreview {
  provider: ProviderKind;
  endpoint: string;
  model?: string;
  channel?: string;
  /** The exact request body, byte for byte as it would be sent. */
  body: string;
  bytes: number;
  /** What the strict pass hid, and what each alias stands for. Local only; never part of `body`. */
  aliases: AliasEntry[];
  strict: boolean;
}

export type EgressApproval = (preview: EgressPreview) => boolean | Promise<boolean>;

export class EgressDeclinedError extends Error {
  constructor() {
    super('The user did not approve sending this request to the model provider');
    this.name = 'EgressDeclinedError';
  }
}

export interface LLMRuntimeConfig {
  /** Where requests go. Defaults to llama-server on `host:port`. */
  provider?: ProviderSettings;
  /** Legacy llama-server settings, used when `provider` is absent. */
  host?: string;
  port?: number;
  apiKey?: string;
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
  /**
   * false turns off a thinking model's hidden reasoning before it answers (Qwen3, Qwen3.5). The output schema already
   * holds the answer, and on a CPU the reasoning is most of the latency (about 10x on Qwen3-1.7B). Sent as
   * `think: false` to Ollama, `reasoning_effort: "none"` to remote providers, and as `chat_template_kwargs.enable_thinking` to
   * llama-server. Unset sends nothing, so the model's own default applies.
   */
  thinking?: boolean;
  /**
   * 'strict' applies the alias pass and the preview to every request. Always strict when the provider leaves the
   * device; set it explicitly for a closed-weight model running locally.
   */
  privacy?: 'standard' | 'strict';
  /** Required whenever privacy is strict: shows the preview and returns true to send. */
  approveEgress?: EgressApproval;
  /**
   * The user's "local model only" privacy setting (@acl/settings). Refuses any provider that sends the prompt off this
   * machine, including a local relay that forwards to a remote model.
   */
  localOnly?: boolean;
  /**
   * Told after each live model request (not replays or C4 overrides): where it went (scheme, host and port only, never a
   * path or key), how many bytes the prompt was, whether it left this machine, and which role asked. For the per-request
   * privacy receipt; the prompt itself is never passed. A throwing hook is ignored.
   */
  onModelCall?: (call: ModelCallRecord) => void;
}

/** One live model request, for the privacy receipt (`LLMRuntimeConfig.onModelCall`). */
export interface ModelCallRecord {
  dest: string;
  bytes: number;
  leavesDevice: boolean;
  provider: ProviderKind;
  channel?: string;
  ok: boolean;
}

/** The endpoint's origin only: no path, query or credentials in the URL. */
export function modelDest(endpoint: string): string {
  try {
    const u = new URL(endpoint);
    return `${u.protocol}//${u.host}`;
  } catch {
    return 'model endpoint';
  }
}

export interface LLMCompletionRequest<T> {
  messages: LLMMessage[];
  schema: z.ZodType<T>;
  schemaName?: string;
  temperature?: number;
  seed?: number;
  channel?: 'AI1_PLANNER' | 'AI2_READER' | 'AI1_EXPLAINER' | string;
  /** Extra strings the strict pass must hide, such as contact labels. Ignored when privacy is standard. */
  sensitiveTerms?: readonly string[];
  /**
   * The output grammar (a JSON Schema) when it is stricter than what `schema` exports, e.g. the planner's
   * IntentIRGrammar (D-020): slot rules that live in superRefine never reach a schema generated from `schema`.
   * The output is still parsed with `schema`.
   */
  grammar?: Record<string, unknown>;
}

export interface RecordedLLMCall {
  key: string;
  profile_id: string;
  model_hash: string | null;
  prompt_hash: string;
  params: Record<string, string | number | boolean | null>;
  output: unknown;
  recorded_at: string;
}

export interface LLMCompletionResponse<T> {
  data: T;
  rawText: string;
  cached: boolean;
  durationMs: number;
  profileId: string;
  modelHash?: string;
}

export type C4OverrideHandler = (
  request: LLMCompletionRequest<any>,
) => Promise<any | null> | any | null;

/** The output grammar for a schema. Throws rather than fall back to a schema that admits any object. */
export function zodToJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  if (typeof (z as any).toJSONSchema === 'function') {
    return (z as any).toJSONSchema(schema) as Record<string, unknown>;
  }
  throw new Error('zod toJSONSchema is unavailable; refusing to call the model without an output grammar');
}

interface BuiltRequest {
  body: string;
  messages: LLMMessage[];
  aliases: AliasEntry[];
  temp: number;
  seed: number;
  schemaName: string;
  jsonSchema: Record<string, unknown>;
}

/** Room for the ~4k-token planner prompt plus its answer; Ollama's default is 4096 below 24 GB of VRAM. */
const OLLAMA_NUM_CTX = 8192;
const OLLAMA_KEEP_ALIVE = '30m';

export class HardenedLLMClient {
  private readonly config: {
    mode: LLMRuntimeMode;
    recordDir?: string;
    profile?: ModelProfile;
    modelHash?: string;
    temperature: number;
    seed: number;
    timeoutMs: number;
    thinking?: boolean;
  };
  private readonly provider: ResolvedProvider;
  private readonly strict: boolean;
  private readonly approveEgress?: EgressApproval;
  private readonly profileId: string;
  private c4OverrideHandler: C4OverrideHandler | null = null;
  private readonly onModelCall?: (call: ModelCallRecord) => void;

  constructor(config: LLMRuntimeConfig) {
    this.provider = config.provider
      ? resolveProvider(config.provider)
      : resolveProvider({
          kind: 'llamacpp',
          baseUrl: `http://${config.host ?? '127.0.0.1'}:${config.port ?? 8080}`,
          ...(config.apiKey !== undefined ? { apiKey: config.apiKey } : {}),
          ...(config.modelName ? { model: config.modelName } : {}),
        });
    if (config.localOnly && this.provider.leavesDevice) {
      throw new Error(`Privacy setting "local model only": the ${this.provider.kind} provider sends prompts off this machine`);
    }
    this.strict = this.provider.leavesDevice || config.privacy === 'strict';
    if (this.strict && !config.approveEgress) {
      throw new Error('Strict privacy (remote or closed model) needs approveEgress, so the user sees each request before it is sent');
    }
    this.approveEgress = config.approveEgress;
    this.onModelCall = config.onModelCall;

    const profileId = config.profile?.id ?? config.profileId ?? 'qwen3-4b-2507';
    this.profileId = profileId;
    const profileHash = config.profile?.model_hash ? normalizeSha256(config.profile.model_hash) : undefined;
    const configHash = config.modelHash?.trim() ? normalizeSha256(config.modelHash) : undefined;
    if (profileHash && configHash && profileHash !== configHash) {
      throw new ModelHashMismatchError(config.profile?.gguf_path ?? profileId, profileHash, configHash);
    }
    this.config = {
      mode: config.mode ?? 'LIVE',
      recordDir: config.recordDir,
      profile: config.profile,
      modelHash: profileHash ?? configHash,
      temperature: config.temperature ?? config.profile?.temperature ?? 0,
      seed: config.seed ?? config.profile?.seed ?? 42,
      timeoutMs: config.timeoutMs ?? 30000,
      ...(config.thinking !== undefined ? { thinking: config.thinking } : {}),
    };
  }

  public getProfileId(): string {
    return this.profileId;
  }

  public getProfile(): ModelProfile | undefined {
    return this.config.profile;
  }

  public getModelHash(): string | undefined {
    return this.config.modelHash;
  }

  /** The provider requests go to (no API key). */
  public getProvider(): { kind: ProviderKind; endpoint: string; model?: string; leavesDevice: boolean; strict: boolean } {
    const { kind, endpoint, model, leavesDevice } = this.provider;
    return { kind, endpoint, ...(model ? { model } : {}), leavesDevice, strict: this.strict };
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

  /** The request exactly as `complete` would send it, without sending it. Throws EgressBlockedError on a secret. */
  public previewRequest<T>(request: LLMCompletionRequest<T>): EgressPreview {
    return this.toPreview(this.build(request), request.channel);
  }

  private build<T>(request: LLMCompletionRequest<T>): BuiltRequest {
    const temp = request.temperature ?? this.config.temperature;
    const seed = request.seed ?? this.config.seed;
    const schemaName = request.schemaName ?? 'output_schema';
    const jsonSchema = request.grammar ?? zodToJsonSchema(request.schema);
    const { messages, aliases } = this.strict
      ? aliasForRemote(request.messages, request.sensitiveTerms ?? [])
      : { messages: request.messages, aliases: [] as AliasEntry[] };
    const body = JSON.stringify(
      this.provider.kind === 'ollama'
        ? {
            model: this.provider.model,
            messages,
            stream: false,
            format: jsonSchema,
            // The planner prompt alone is ~4k tokens: Ollama's 4096 default (any machine without a big GPU) cuts it.
            options: { temperature: temp, seed, num_ctx: OLLAMA_NUM_CTX },
            // Ollama unloads after 5 idle minutes, and reloading plus re-reading the prompt costs minutes on a CPU.
            keep_alive: OLLAMA_KEEP_ALIVE,
            ...this.thinkingFields(),
          }
        : {
            ...(this.provider.model ? { model: this.provider.model } : {}),
            messages,
            temperature: temp,
            seed,
            stream: false,
            response_format: { type: 'json_schema', json_schema: { name: schemaName, strict: true, schema: jsonSchema } },
            ...this.thinkingFields(),
          },
    );
    return { body, messages, aliases, temp, seed, schemaName, jsonSchema };
  }

  private thinkingFields(): Record<string, unknown> {
    const t = this.config.thinking;
    if (t === undefined) return {};
    if (this.provider.kind === 'llamacpp') return { chat_template_kwargs: { enable_thinking: t } };
    if (this.provider.kind === 'ollama') return t ? {} : { think: false };
    return t ? {} : { reasoning_effort: 'none' };
  }

  private toPreview(b: BuiltRequest, channel?: string): EgressPreview {
    return {
      provider: this.provider.kind,
      endpoint: this.provider.endpoint,
      ...(this.provider.model ? { model: this.provider.model } : {}),
      ...(channel ? { channel } : {}),
      body: b.body,
      bytes: Buffer.byteLength(b.body),
      aliases: b.aliases,
      strict: this.strict,
    };
  }

  private saveRecording(entry: Omit<RecordedLLMCall, 'recorded_at'>): void {
    if (this.config.mode === 'RECORD' && this.config.recordDir) {
      // Namespace recordings by profile ID so 4B and 1.7B can sit side by side
      const profileDir = path.join(this.config.recordDir, this.profileId);
      fs.mkdirSync(profileDir, { recursive: true });
      const recorded_at = new Date().toISOString();
      const record: RecordedLLMCall = { ...entry, recorded_at };
      const cachePath = path.join(profileDir, `${entry.key}.json`);
      fs.writeFileSync(cachePath, JSON.stringify(record, null, 2), 'utf-8');
      const jsonlLine = JSON.stringify({
        key: entry.key,
        model_hash: entry.model_hash ?? '',
        prompt_hash: entry.prompt_hash,
        params: entry.params,
        output: JSON.stringify(entry.output),
        profile_id: entry.profile_id,
        recorded_at,
      });
      fs.appendFileSync(path.join(profileDir, 'replay.jsonl'), `${jsonlLine}\n`, 'utf-8');
    }
  }

  public async complete<T>(request: LLMCompletionRequest<T>): Promise<LLMCompletionResponse<T>> {
    if (!devTraceActive()) return this.completeOnce(request);
    const t0 = performance.now();
    const call = () => {
      const built = this.build(request);
      return {
        channel: request.channel,
        schema: built.schemaName,
        provider: this.provider.kind,
        endpoint: this.provider.endpoint,
        profile: this.profileId,
        ...(this.config.modelHash ? { model_hash: this.config.modelHash } : {}),
        messages: built.messages,
      };
    };
    try {
      const r = await this.completeOnce(request);
      devStep('model', () => ({ ...call(), ms: Math.round(r.durationMs), cached: r.cached, raw_output: r.rawText, parsed: r.data }));
      return r;
    } catch (e) {
      devStep('model', () => ({ ...call(), ms: Math.round(performance.now() - t0), error: e instanceof Error ? { name: e.name, message: e.message } : String(e) }));
      throw e;
    }
  }

  private async completeOnce<T>(request: LLMCompletionRequest<T>): Promise<LLMCompletionResponse<T>> {
    const startTime = performance.now();
    const built = this.build(request);
    const promptHash = createHash('sha256').update(JSON.stringify(built.messages)).digest('hex');
    const params: Record<string, string | number | boolean | null> = {
      temperature: built.temp,
      seed: built.seed,
      schemaName: built.schemaName,
      ...(this.config.thinking !== undefined ? { thinking: this.config.thinking } : {}),
      ...(this.provider.kind !== 'llamacpp' ? { provider: this.provider.kind, model: this.provider.model ?? null } : {}),
    };

    // Profile ID is included so 4B vs 1.7B records are disambiguated. The provider is added only when it is not the
    // default, so recordings made against llama-server keep their fingerprints.
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify({
          profileId: this.profileId,
          modelHash: this.config.modelHash ?? null,
          ...(this.provider.kind !== 'llamacpp' ? { provider: this.provider.kind, model: this.provider.model ?? null } : {}),
          messages: built.messages,
          temp: built.temp,
          seed: built.seed,
          schemaName: built.schemaName,
          jsonSchema: built.jsonSchema,
          ...(this.config.thinking !== undefined ? { thinking: this.config.thinking } : {}),
        }),
      )
      .digest('hex');

    if (this.c4OverrideHandler) {
      const c4Result = await this.c4OverrideHandler(request);
      if (c4Result !== null && c4Result !== undefined) {
        const validated = request.schema.parse(c4Result);
        this.saveRecording({
          key: fingerprint,
          profile_id: this.profileId,
          model_hash: this.config.modelHash ?? null,
          prompt_hash: promptHash,
          params,
          output: c4Result,
        });
        return {
          data: validated,
          rawText: JSON.stringify(c4Result),
          cached: false,
          durationMs: performance.now() - startTime,
          profileId: this.profileId,
          ...(this.config.modelHash ? { modelHash: this.config.modelHash } : {}),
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
      const parsedJson: unknown = JSON.parse(rawText);
      let outputVal: unknown = parsedJson;
      let outputRaw = rawText;
      if (
        typeof parsedJson === 'object' &&
        parsedJson !== null &&
        !Array.isArray(parsedJson) &&
        'output' in parsedJson &&
        'key' in parsedJson &&
        'model_hash' in parsedJson
      ) {
        const rec = parsedJson as { model_hash: string | null; output: unknown };
        if (this.config.modelHash && rec.model_hash !== this.config.modelHash) {
          throw new ModelHashMismatchError(cachePath, this.config.modelHash, String(rec.model_hash ?? ''));
        }
        outputVal = rec.output;
        outputRaw = JSON.stringify(rec.output);
      }
      const data = request.schema.parse(outputVal);
      return {
        data,
        rawText: outputRaw,
        cached: true,
        durationMs: performance.now() - startTime,
        profileId: this.profileId,
        ...(this.config.modelHash ? { modelHash: this.config.modelHash } : {}),
      };
    }

    if (this.strict) {
      const approved = await this.approveEgress!(this.toPreview(built, request.channel));
      if (approved !== true) throw new EgressDeclinedError();
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.timeoutMs);

    let rawText: string;
    let ok = false;
    try {
      const resp = await fetch(this.provider.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(this.provider.apiKey ? { Authorization: `Bearer ${this.provider.apiKey}` } : {}),
        },
        // The body the user approved, unchanged.
        body: built.body,
        signal: controller.signal,
      });

      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        throw new Error(`${this.provider.kind} responded with HTTP ${resp.status}: ${errText.slice(0, 200)}`);
      }

      const respJson: any = await resp.json();
      rawText = (this.provider.kind === 'ollama' ? respJson.message?.content : respJson.choices?.[0]?.message?.content) ?? '';
      ok = true;
    } finally {
      clearTimeout(timeout);
      // The body was handed to fetch, so it may have left even when the reply failed: report it either way.
      try {
        this.onModelCall?.({
          dest: modelDest(this.provider.endpoint),
          bytes: Buffer.byteLength(built.body),
          leavesDevice: this.provider.leavesDevice,
          provider: this.provider.kind,
          ...(request.channel ? { channel: request.channel } : {}),
          ok,
        });
      } catch { /* a receipt hook never fails the request */ }
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      throw new Error(`${this.provider.kind} output is not valid JSON: ${rawText.slice(0, 200)}`);
    }

    const data = request.schema.parse(parsedJson);
    this.saveRecording({
      key: fingerprint,
      profile_id: this.profileId,
      model_hash: this.config.modelHash ?? null,
      prompt_hash: promptHash,
      params,
      output: parsedJson,
    });

    return {
      data,
      rawText,
      cached: false,
      durationMs: performance.now() - startTime,
      profileId: this.profileId,
      ...(this.config.modelHash ? { modelHash: this.config.modelHash } : {}),
    };
  }
}

/**
 * The model client a running app uses, from the environment:
 *
 *   ACL_LLM_PROVIDER=llamacpp|ollama   ACL_LLM_URL=http://127.0.0.1:11434   ACL_LLM_MODEL=qwen3:4b-instruct-2507-q4_K_M
 *   ACL_LLM_API_KEY=...                (llama-server only)
 *   ACL_LLM_THINKING=on|off            (default off: on a CPU the hidden reasoning is most of the latency)
 *   ACL_LLM_TIMEOUT_MS=300000          (default 300 s: a cold 4B model on a laptop CPU took ~155 s for one ~4k-token planner call)
 *
 * Always local only: a server has no screen to show the remote-egress preview on, so a remote provider is refused.
 */
export function llmConfigFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
  overrides: { profileId?: string; profile?: ModelProfile; modelHash?: string; onModelCall?: (call: ModelCallRecord) => void } = {},
): LLMRuntimeConfig {
  const kind = (env.ACL_LLM_PROVIDER ?? 'llamacpp').trim().toLowerCase() as ProviderKind;
  const thinking = (env.ACL_LLM_THINKING ?? 'off').trim().toLowerCase();
  const timeoutMs = Number(env.ACL_LLM_TIMEOUT_MS ?? 300_000);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error(`ACL_LLM_TIMEOUT_MS must be a positive number of milliseconds`);

  const profileTarget = overrides.profile ?? overrides.profileId ?? (env.ACL_MODEL_PROFILE?.trim() || 'qwen3-4b-2507');
  const modeEnv = env.ACL_LLM_MODE?.trim().toUpperCase();
  const mode = modeEnv === 'RECORD' || modeEnv === 'REPLAY' || modeEnv === 'LIVE' ? modeEnv : undefined;
  const recordDir = env.ACL_LLM_RECORD_DIR?.trim() || undefined;

  let resolvedProfile: ModelProfile;
  let resolvedHash: string | undefined;
  if (kind === 'llamacpp') {
    const resolved = resolveModelProfileWithHash(profileTarget, {
      ggufPath: env.ACL_LLAMA_MODEL?.trim() || undefined,
      expectedHash: env.ACL_LLAMA_MODEL_SHA256?.trim() || overrides.modelHash || undefined,
    });
    resolvedProfile = resolved.profile;
    resolvedHash = resolved.profile.model_hash;
    if (resolved.referenceMismatch) {
      console.warn(`[model] ${resolvedProfile.gguf_path} is not the reference build of ${resolvedProfile.id} (sha256 ${resolved.referenceMismatch.actual}, reference ${resolved.referenceMismatch.reference}). It is used as is; set ACL_LLAMA_MODEL_SHA256 to pin the file you trust.`);
    }
    if (resolved.fileMissing) console.warn(`[model] ACL_LLAMA_MODEL (${env.ACL_LLAMA_MODEL}) is not on this machine; the model hash is not checked here.`);
  } else {
    resolvedProfile = loadModelProfile(profileTarget);
    resolvedHash = overrides.modelHash?.trim() ? normalizeSha256(overrides.modelHash) : resolvedProfile.model_hash;
  }

  return {
    provider: {
      kind,
      ...(env.ACL_LLM_URL ? { baseUrl: env.ACL_LLM_URL } : {}),
      ...(env.ACL_LLM_API_KEY ? { apiKey: env.ACL_LLM_API_KEY } : {}),
      ...(env.ACL_LLM_MODEL ? { model: env.ACL_LLM_MODEL } : {}),
    },
    localOnly: true,
    timeoutMs,
    thinking: thinking === 'on' || thinking === 'true' || thinking === '1',
    profile: resolvedProfile,
    profileId: resolvedProfile.id,
    ...(resolvedHash ? { modelHash: resolvedHash } : {}),
    ...(mode ? { mode } : {}),
    ...(recordDir ? { recordDir } : {}),
    ...(overrides.onModelCall ? { onModelCall: overrides.onModelCall } : {}),
  };
}

/**
 * The two clients the access layer needs: one for the planner [3], one for the quarantined reader [4]. Same settings,
 * deliberately not the same object.
 *
 * [4] reads attacker-controlled document text and [3] does not, so the two sit on opposite sides of a trust boundary.
 * A shared client would give them one record/replay fingerprint stream and one alias allocator - a channel between the
 * two roles that the design does not intend, and one that no test would notice until it mattered.
 *
 * `overrides.profileId` is how a CLI flag beats the environment without a second copy of the parsing above.
 */
export function createModelClients(
  env: Readonly<Record<string, string | undefined>> = process.env,
  overrides: { profileId?: string; profile?: ModelProfile; modelHash?: string; onModelCall?: (call: ModelCallRecord) => void } = {},
): { planner: HardenedLLMClient; reader: HardenedLLMClient } {
  const config = llmConfigFromEnv(env, overrides);
  return { planner: new HardenedLLMClient(config), reader: new HardenedLLMClient(config) };
}
