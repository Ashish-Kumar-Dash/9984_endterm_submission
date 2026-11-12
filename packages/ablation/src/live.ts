/**
 * A real local model in place of the scripted ones: the planner and reader calls go to Ollama on this machine through
 * the product's own HardenedLLMClient (provider "ollama", local-only), with the same prompts and output schemas.
 *
 * Every call is timed and logged. Identical requests are answered once per run (temperature 0 and a fixed seed make the
 * answer the same anyway), so running a case under two layer sets does not pay for the same prompt twice.
 */
import { createHash } from 'node:crypto';
import { HardenedLLMClient, type LLMCompletionRequest, type LLMCompletionResponse } from '@acl/wallet-access-layer';
import type { Capture } from './models.ts';

export interface LiveModel {
  /** Ollama model tag, e.g. qwen3:1.7b-q4_K_M. */
  name: string;
  /** Ollama base URL; must be loopback. */
  baseUrl: string;
  /** false sends reasoning_effort "none" (see LLMRuntimeConfig.thinking). */
  thinking?: boolean;
  timeoutMs: number;
}

export interface CallLog {
  channel: string;
  ms: number;
  /** The output parsed against the schema. */
  ok: boolean;
  /** Answered from this run's memo, not by the model. */
  reused: boolean;
  error?: string;
  /** The model's output, cut to 400 characters, when it did not parse. */
  raw?: string;
}

export interface LiveRun {
  model: LiveModel;
  calls: CallLog[];
}

type Answer = { ok: true; raw: unknown; ms: number } | { ok: false; error: string; ms: number };
const memo = new Map<string, Promise<Answer>>();

export function liveClient(run: LiveRun, cap: Capture): HardenedLLMClient {
  const m = run.model;
  const client = new HardenedLLMClient({
    provider: { kind: 'ollama', baseUrl: m.baseUrl, model: m.name },
    localOnly: true,
    timeoutMs: m.timeoutMs,
    ...(m.thinking !== undefined ? { thinking: m.thinking } : {}),
  });
  const send = client.complete.bind(client);
  client.complete = (async <T,>(req: LLMCompletionRequest<T>): Promise<LLMCompletionResponse<T>> => {
    cap.model_inputs.push(req.messages.map((x) => x.content).join('\n'));
    const key = createHash('sha256').update(`${m.name}|${String(m.thinking)}|${client.previewRequest(req).body}`).digest('hex');
    const reused = memo.has(key);
    if (!reused) {
      const t0 = performance.now();
      // Same grammar (the JSON schema comes from req.schema), but the client's own parse is skipped so the raw output
      // survives a failed check; it is checked against the real schema just below.
      const loose = Object.create(req.schema, { parse: { value: (x: unknown) => x } }) as typeof req.schema;
      memo.set(key, send({ ...req, schema: loose }).then(
        (r) => ({ ok: true as const, raw: JSON.parse(r.rawText) as unknown, ms: performance.now() - t0 }),
        (e: unknown) => ({ ok: false as const, error: oneLine(e), ms: performance.now() - t0 }),
      ));
    }
    const a = await memo.get(key)!;
    const channel = req.channel ?? 'unknown';
    if (!a.ok) {
      run.calls.push({ channel, ms: a.ms, ok: false, reused, error: a.error });
      throw new Error(a.error);
    }
    const parsed = req.schema.safeParse(a.raw);
    run.calls.push({ channel, ms: a.ms, ok: parsed.success, reused, ...(parsed.success ? {} : { error: 'schema: ' + oneLine(parsed.error), raw: JSON.stringify(a.raw).slice(0, 400) }) });
    if (!parsed.success) throw parsed.error;
    return { data: parsed.data, rawText: JSON.stringify(a.raw), cached: reused, durationMs: a.ms, profileId: client.getProfileId() };
  }) as HardenedLLMClient['complete'];
  return client;
}

const oneLine = (e: unknown) => String(e instanceof Error ? e.message : e).replace(/\s+/g, ' ').slice(0, 240);
