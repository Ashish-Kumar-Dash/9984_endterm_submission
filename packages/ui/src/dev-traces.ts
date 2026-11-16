/**
 * Developer traces for the dev page (app/dev.html). Off unless ACL_DEV_UI=1.
 *
 * Each request run inside `record()` collects every stage's full output (`devStep` in the pipeline), every state change, every
 * model call, and, for every resolver flag and reader rule, the source line that raised it with the comment above it.
 * Held in memory for the last MAX_TRACES requests, served only through the same token-gated local API as the chat page.
 *
 * The trace shows values the chat page does not (addresses, amounts, the sanitised text, model prompts and outputs). It is a
 * tool for the person running the app on their own machine, which is why it needs an explicit switch.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { relative, resolve, sep } from 'node:path';
import { runWithDevTrace, type DevTraceSink } from '@acl/interfaces/dev-trace';
import { INVARIANTS } from '@acl/interfaces';
import { READER_RULE_SEVERITY, RESOLVER_FLAG_SEVERITY } from '@acl/wallet-access-layer';

/** Read when used, not at import: the server loads the repo's .env after its imports run. */
export const devUiOn = (): boolean => process.env.ACL_DEV_UI === '1';
const MAX_TRACES = 100;
const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

export interface DevOrigin {
  kind: string;
  name: string;
  /** Repo-relative "path:line". */
  where: string;
  line: number | null;
  code: string | null;
  /** The comment lines just above `code`, which usually say why the flag exists. */
  comment: string | null;
  /** Index into `steps` of the step this origin happened during (the next step recorded). */
  during_step: number;
}

export interface DevStepRecord {
  i: number;
  t_ms: number;
  stage: string;
  data: unknown;
}

export interface DevTrace {
  request_id: string;
  kind: string;
  started_at: string;
  steps: DevStepRecord[];
  origins: DevOrigin[];
  errors: Array<{ at: string; name: string; message: string; stack: string | null; t_ms: number }>;
}

const traces = new Map<string, DevTrace>();
const fileCache = new Map<string, string[] | null>();

function sourceLines(file: string): string[] | null {
  if (!fileCache.has(file)) {
    try {
      fileCache.set(file, readFileSync(file, 'utf8').split(/\r?\n/));
    } catch {
      fileCache.set(file, null);
    }
  }
  return fileCache.get(file)!;
}

function locate(where: string): { where: string; line: number | null; code: string | null; comment: string | null } {
  const m = /^(.*):(\d+):(\d+)$/.exec(where);
  if (!m) return { where, line: null, code: null, comment: null };
  const file = m[1]!.startsWith('file://') ? fileURLToPath(m[1]!) : m[1]!;
  const line = Number(m[2]);
  const rel = relative(REPO_ROOT, file).split(sep).join('/');
  const lines = sourceLines(file);
  if (!lines) return { where: `${rel}:${line}`, line, code: null, comment: null };
  const code = lines[line - 1]?.trim() ?? null;
  const comment: string[] = [];
  // Walk up past the enclosing `if`/`else` lines to the nearest comment block (at most 8 lines).
  for (let i = line - 2, seen = 0; i >= 0 && seen < 8; i--, seen++) {
    const l = lines[i]!.trim();
    if (l.startsWith('//') || l.startsWith('*') || l.startsWith('/*')) comment.unshift(l.replace(/^(\/\/+|\/\*+|\*\/?)\s?/, ''));
    else if (comment.length) break;
  }
  return { where: `${rel}:${line}`, line, code, comment: comment.length ? comment.join(' ') : null };
}

function json(value: unknown): unknown {
  // Plain JSON for the page: bigint as string, Sets as arrays, functions and cycles dropped.
  const seen = new WeakSet<object>();
  return JSON.parse(
    JSON.stringify(value, (_k, v) => {
      if (typeof v === 'bigint') return v.toString();
      if (v instanceof Set) return [...v];
      if (v instanceof Map) return Object.fromEntries(v);
      if (typeof v === 'function') return undefined;
      if (v && typeof v === 'object') {
        if (seen.has(v)) return '[circular]';
        seen.add(v);
      }
      return v;
    }) ?? 'null',
  );
}

function traceFor(request_id: string, kind: string): DevTrace {
  let t = traces.get(request_id);
  if (!t) {
    t = { request_id, kind, started_at: new Date().toISOString(), steps: [], origins: [], errors: [] };
    traces.set(request_id, t);
    while (traces.size > MAX_TRACES) traces.delete(traces.keys().next().value!);
  }
  return t;
}

/** Runs one step of a request (submit, resume, confirm) with its trace open. A no-op wrapper when the dev UI is off. */
export function record<T>(request_id: string, kind: string, fn: () => Promise<T>): Promise<T> {
  if (!devUiOn()) return fn();
  const t = traceFor(request_id, kind);
  const t0 = Date.parse(t.started_at);
  const sink: DevTraceSink = {
    step(stage, data) {
      t.steps.push({ i: t.steps.length, t_ms: Date.now() - t0, stage, data: json(data) });
    },
    origin(kind, name, where) {
      t.origins.push({ kind, name, ...locate(where), during_step: t.steps.length });
    },
  };
  sink.step('run', { kind });
  return runWithDevTrace(sink, fn).catch((e: unknown) => {
    t.errors.push({ at: kind, name: e instanceof Error ? e.name : 'Error', message: e instanceof Error ? e.message : String(e), stack: e instanceof Error ? (e.stack ?? null) : null, t_ms: Date.now() - t0 });
    throw e;
  });
}

/** Static explanations the page shows next to rule ids and flags. */
function meta() {
  return {
    invariants: INVARIANTS,
    resolver_flag_severity: RESOLVER_FLAG_SEVERITY,
    reader_rule_severity: READER_RULE_SEVERITY,
  };
}

/** /api/dev/*. Returns null for any other path. */
export function devRoutes(path: string, body: string, live: (request_id: string) => unknown): { status: number; body: unknown } | null {
  if (!path.startsWith('/api/dev/')) return null;
  if (!devUiOn()) return { status: 404, body: { error: 'dev_ui_off', hint: 'Start the server with ACL_DEV_UI=1.' } };
  if (path === '/api/dev/meta') return { status: 200, body: meta() };
  if (path === '/api/dev/requests') {
    const list = [...traces.values()].reverse().map((t) => {
      const states = t.steps.filter((s) => s.stage === 'state');
      const last = states.at(-1)?.data as { to?: string } | undefined;
      return { request_id: t.request_id, kind: t.kind, started_at: t.started_at, state: last?.to ?? null, steps: t.steps.length, errors: t.errors.length };
    });
    return { status: 200, body: { requests: list } };
  }
  if (path === '/api/dev/trace') {
    let id: unknown;
    try {
      id = (JSON.parse(body) as { request_id?: unknown }).request_id;
    } catch {
      return { status: 400, body: { error: 'bad_request' } };
    }
    if (typeof id !== 'string') return { status: 400, body: { error: 'bad_request' } };
    const t = traces.get(id);
    if (!t) return { status: 404, body: { error: 'not_found' } };
    return { status: 200, body: { trace: t, live: json(live(id)) } };
  }
  return { status: 404, body: { error: 'not_found' } };
}
