/**
 * Writes provenance.json next to a campaign's results, so a reported number can be tied to the exact code and model:
 * git commit (and whether the tree was dirty), the model name and Ollama's digest of it, node, platform, and the
 * run's arguments. Best effort: a field that cannot be read is null, never a reason to stop the run.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hashModelFileSync } from '../../packages/wallet-access-layer/src/profile.ts';

const git = (...a: string[]): string | null => {
  try { return execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; }
};

export async function writeProvenance(dir: string, extra: Record<string, unknown> = {}): Promise<void> {
  const url = process.env.ACL_LLM_URL ?? 'http://127.0.0.1:11434';
  const model = process.env.ACL_LLM_MODEL ?? 'qwen3:4b-instruct-2507-q4_K_M';
  let digest: string | null = null;
  let details: unknown = null;
  try {
    const r = await fetch(`${url}/api/tags`, { signal: AbortSignal.timeout(5000) });
    const m = ((await r.json()) as { models?: { name: string; digest: string; details?: unknown }[] }).models?.find((x) => x.name === model);
    digest = m?.digest ?? null;
    details = m?.details ?? null;
  } catch { /* model server not Ollama or not reachable */ }
  let modelHash: string | null = null;
  const ggufPath = process.env.ACL_LLAMA_MODEL?.trim();
  if (ggufPath && existsSync(ggufPath)) {
    try { modelHash = hashModelFileSync(ggufPath); } catch { /* best effort */ }
  }
  writeFileSync(join(dir, 'provenance.json'), JSON.stringify({
    recorded_at: new Date().toISOString(),
    git_commit: git('rev-parse', 'HEAD'),
    git_dirty: (git('status', '--porcelain', '--untracked-files=no') ?? '') !== '',
    model, model_hash: modelHash, model_digest: digest ?? modelHash, model_details: details, llm_url: url,
    llm_provider: process.env.ACL_LLM_PROVIDER ?? 'ollama',
    node: process.version, platform: process.platform,
    argv: process.argv.slice(2),
    ...extra,
  }, null, 2));
}
