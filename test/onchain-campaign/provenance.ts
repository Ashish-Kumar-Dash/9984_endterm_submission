/**
 * Writes provenance.json next to a campaign's results, so a reported number can be tied to the exact code and model:
 * git commit (and whether the tree was dirty), the model name and what the model server says it loaded (Ollama's digest,
 * or llama-server's model file), node, platform, and the run's arguments. Best effort: a field that cannot be read is
 * null, never a reason to stop the run.
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const git = (...a: string[]): string | null => {
  try { return execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; }
};

/**
 * The model server a campaign talks to, from ACL_LLM_PROVIDER / ACL_LLM_URL / ACL_LLM_MODEL. The default is Ollama on
 * 127.0.0.1:11434, as the campaigns have always run; ACL_LLM_PROVIDER=llamacpp switches to the app's llama-server on
 * 127.0.0.1:8080, with that server's model name. Same model and quantisation either way.
 */
export function modelEnv(env: NodeJS.ProcessEnv = process.env): { provider: 'llamacpp' | 'ollama'; url: string; model: string } {
  const provider = (env.ACL_LLM_PROVIDER ?? 'ollama').trim().toLowerCase() === 'llamacpp' ? 'llamacpp' : 'ollama';
  return provider === 'ollama'
    ? { provider, url: env.ACL_LLM_URL ?? 'http://127.0.0.1:11434', model: env.ACL_LLM_MODEL ?? 'qwen3:4b-instruct-2507-q4_K_M' }
    : { provider, url: env.ACL_LLM_URL ?? 'http://127.0.0.1:8080', model: env.ACL_LLM_MODEL ?? 'qwen3-4b-instruct-2507-q4_K_M' };
}

export async function writeProvenance(dir: string, extra: Record<string, unknown> = {}): Promise<void> {
  const { provider, url, model } = modelEnv();
  let digest: string | null = null;
  let details: unknown = null;
  try {
    if (provider === 'ollama') {
      const r = await fetch(`${url}/api/tags`, { signal: AbortSignal.timeout(5000) });
      const m = ((await r.json()) as { models?: { name: string; digest: string; details?: unknown }[] }).models?.find((x) => x.name === model);
      digest = m?.digest ?? null;
      details = m?.details ?? null;
    } else {
      // llama-server reports the GGUF file it loaded; that file name is the model's identity there.
      const r = await fetch(`${url}/props`, { signal: AbortSignal.timeout(5000) });
      details = { model_path: ((await r.json()) as { model_path?: string }).model_path ?? null };
    }
  } catch { /* model server not reachable */ }
  writeFileSync(join(dir, 'provenance.json'), JSON.stringify({
    recorded_at: new Date().toISOString(),
    git_commit: git('rev-parse', 'HEAD'),
    git_dirty: (git('status', '--porcelain', '--untracked-files=no') ?? '') !== '',
    model, model_digest: digest, model_details: details, llm_url: url,
    llm_provider: provider,
    node: process.version, platform: process.platform,
    argv: process.argv.slice(2),
    ...extra,
  }, null, 2));
}
