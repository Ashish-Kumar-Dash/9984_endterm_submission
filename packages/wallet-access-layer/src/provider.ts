/**
 * Model provider setting (§5.4, §8.1, §9.6). The planner, reader and explainer all talk the OpenAI-compatible
 * chat-completions API, so one setting picks where those calls go:
 *
 *   llamacpp  llama-server on this machine (default). API key required (§5.15).
 *   ollama    Ollama on this machine. No API key; Ollama checks Origin itself (OLLAMA_ORIGINS).
 *   remote    Any OpenAI-compatible endpoint that is not on this machine, or a local relay that forwards to one
 *             (for example a zkAPI client, §9.6). The prompt leaves the device, so the client applies the strict
 *             alias pass and asks the user to approve a preview of every request (see remote-filter.ts).
 *
 * The provider never changes what the model is allowed to do: outputs are grammar-constrained and re-validated
 * with zod, and every decision stays in deterministic code. It only changes who can read the prompt.
 */
export const PROVIDER_KINDS = ['llamacpp', 'ollama', 'remote'] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

export interface ProviderSettings {
  kind: ProviderKind;
  /** Base URL of the OpenAI-compatible API, e.g. http://127.0.0.1:8080 or https://api.example.com/v1. */
  baseUrl?: string;
  apiKey?: string;
  /** Model name sent in the request. Required by Ollama and remote providers; llama-server ignores it. */
  model?: string;
}

export interface ResolvedProvider {
  kind: ProviderKind;
  /** The full chat-completions URL every request goes to. */
  endpoint: string;
  apiKey?: string;
  model?: string;
  /** True when the prompt leaves this machine. Forces the strict alias pass and the egress preview. */
  leavesDevice: boolean;
}

const DEFAULT_BASE: Record<Exclude<ProviderKind, 'remote'>, string> = {
  llamacpp: 'http://127.0.0.1:8080',
  ollama: 'http://127.0.0.1:11434',
};

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
export const isLoopbackUrl = (u: URL): boolean => LOOPBACK.has(u.hostname);

function parseUrl(raw: string): URL {
  try {
    return new URL(raw);
  } catch {
    throw new Error(`Model provider: "${raw}" is not a valid URL`);
  }
}

/** `<base>/v1/chat/completions`, accepting a base that already ends in `/v1` or `/v1/`. */
function chatEndpoint(base: URL): string {
  const path = base.pathname.replace(/\/+$/, '');
  const v1 = path.endsWith('/v1') ? path : `${path}/v1`;
  return `${base.origin}${v1}/chat/completions`;
}

/** Validates a provider setting and fails closed on anything that would weaken §5.15 or leak silently. */
export function resolveProvider(settings: ProviderSettings): ResolvedProvider {
  const kind = settings.kind;
  if (!(PROVIDER_KINDS as readonly string[]).includes(kind)) {
    throw new Error(`Model provider: unknown kind "${String(kind)}" (use ${PROVIDER_KINDS.join(', ')})`);
  }
  const apiKey = settings.apiKey?.trim() || undefined;
  const model = settings.model?.trim() || undefined;

  if (kind === 'remote') {
    if (!settings.baseUrl) throw new Error('Model provider "remote" needs a baseUrl');
    const url = parseUrl(settings.baseUrl);
    const loopback = isLoopbackUrl(url);
    // Plain HTTP is allowed only to a relay on this machine; the network hop must be TLS.
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
      throw new Error('Model provider "remote" must use https (http only for a relay on 127.0.0.1)');
    }
    if (!model) throw new Error('Model provider "remote" needs a model name');
    if (!apiKey && !loopback) throw new Error('Model provider "remote" needs an apiKey');
    return { kind, endpoint: chatEndpoint(url), ...(apiKey ? { apiKey } : {}), model, leavesDevice: true };
  }

  const url = parseUrl(settings.baseUrl ?? DEFAULT_BASE[kind]);
  if (!isLoopbackUrl(url)) {
    throw new Error(`Security violation (§5.15): ${kind} must run on 127.0.0.1 or localhost; use kind "remote" for anything else`);
  }
  if (kind === 'llamacpp' && !apiKey) {
    throw new Error('Security violation (§5.15): llama-server apiKey is mandatory for surface hardening');
  }
  if (kind === 'ollama' && !model) throw new Error('Model provider "ollama" needs a model name (e.g. qwen3:4b)');
  return { kind, endpoint: chatEndpoint(url), ...(apiKey ? { apiKey } : {}), ...(model ? { model } : {}), leavesDevice: false };
}

/**
 * The provider from the environment, so a user can switch without code changes:
 *   ACL_LLM_PROVIDER=llamacpp|ollama|remote  ACL_LLM_URL=...  ACL_LLM_API_KEY=...  ACL_LLM_MODEL=...
 * Defaults to llama-server on 127.0.0.1:8080.
 */
export function providerFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): ResolvedProvider {
  const kind = (env.ACL_LLM_PROVIDER ?? 'llamacpp').trim().toLowerCase() as ProviderKind;
  return resolveProvider({
    kind,
    ...(env.ACL_LLM_URL ? { baseUrl: env.ACL_LLM_URL } : {}),
    ...(env.ACL_LLM_API_KEY ? { apiKey: env.ACL_LLM_API_KEY } : {}),
    ...(env.ACL_LLM_MODEL ? { model: env.ACL_LLM_MODEL } : {}),
  });
}
