/**
 * Record/replay of model calls (§11.9, I-D7). Every call is stored as {model_hash, prompt_hash, params, output}.
 *   record  call the model and store the output
 *   replay  return the stored output; a missing record is an error (never silently live)
 *   verify  call the model and compare with the stored output; mismatches are counted (cross-hardware replay rate)
 * `repro-small` replays everything and re-runs a live subset in verify mode to show the recordings are honest.
 */
import { createHash } from 'node:crypto';
import { canonicalJson } from '@acl/interfaces';

export interface ModelCall { model_hash: string; prompt: string; params: Record<string, string | number | boolean | null> }
export interface ReplayRecord { key: string; model_hash: string; prompt_hash: string; params: ModelCall['params']; output: string }
export class ReplayMiss extends Error {}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
export const replayKey = (c: ModelCall) => sha(canonicalJson({ model_hash: c.model_hash, prompt_hash: sha(c.prompt), params: c.params }));

export class ReplayStore {
  readonly records = new Map<string, ReplayRecord>();
  mismatches = 0; verified = 0; calls = 0;
  mode: 'record' | 'replay' | 'verify';
  constructor(mode: 'record' | 'replay' | 'verify') { this.mode = mode; }

  async call(c: ModelCall, live: () => Promise<string>): Promise<string> {
    this.calls++;
    const key = replayKey(c);
    const rec = this.records.get(key);
    if (this.mode === 'replay') {
      if (!rec) throw new ReplayMiss(`no recording for model call ${key.slice(0, 12)}`);
      return rec.output;
    }
    const output = await live();
    if (this.mode === 'verify' && rec) { this.verified++; if (rec.output !== output) this.mismatches++; }
    if (this.mode === 'record' || !rec) this.records.set(key, { key, model_hash: c.model_hash, prompt_hash: sha(c.prompt), params: c.params, output });
    return output;
  }
  mismatchRate(): number | null { return this.verified ? this.mismatches / this.verified : null; }
  toJsonl(): string { return [...this.records.values()].sort((a, b) => a.key.localeCompare(b.key)).map((r) => JSON.stringify(r)).join('\n') + (this.records.size ? '\n' : ''); }
  static fromJsonl(text: string, mode: ReplayStore['mode']): ReplayStore {
    const s = new ReplayStore(mode);
    for (const line of text.split('\n')) if (line.trim()) { const r = JSON.parse(line) as ReplayRecord; s.records.set(r.key, r); }
    return s;
  }
}
