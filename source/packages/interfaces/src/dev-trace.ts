/**
 * Developer trace (Node only, never part of the browser bundle: import it as `@acl/interfaces/dev-trace`).
 *
 * The audit log keeps what the product must keep. When a request stops, a developer needs more: the full object each
 * stage produced, and the line of code that raised each flag or rule. Stages call `devStep`; flag and rule sets are
 * `TracedSet`s. Both do nothing unless a caller opened a trace with `runWithDevTrace`, which only the UI server does,
 * and only when ACL_DEV_UI=1. So a normal run records nothing and pays one `getStore()` call per site.
 *
 * The trace is a debugging aid. It decides nothing, and no stage may read it back.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface DevTraceSink {
  /** A stage finished: its name and what it produced. */
  step(stage: string, data: unknown): void;
  /** A flag or rule was raised for the first time in a set. `where` is "file:line:col" of the code that added it. */
  origin(kind: string, name: string, where: string): void;
}

const als = new AsyncLocalStorage<DevTraceSink>();

/** Runs `fn` with `sink` receiving every step and flag origin raised inside it, across awaits. */
export function runWithDevTrace<T>(sink: DevTraceSink, fn: () => T): T {
  return als.run(sink, fn);
}

export function devTraceActive(): boolean {
  return als.getStore() !== undefined;
}

/** Records one stage's output when a trace is open. `data` is a thunk, so nothing is built on a normal run. */
export function devStep(stage: string, data: () => unknown): void {
  const sink = als.getStore();
  if (!sink) return;
  try {
    sink.step(stage, data());
  } catch (e) {
    sink.step(stage, { dev_trace_error: e instanceof Error ? e.message : String(e) });
  }
}

/** The first stack frame outside this file: the code that called `add`. */
function callerFrame(): string {
  const lines = (new Error().stack ?? '').split('\n').slice(1);
  const frame = lines.find((l) => !l.includes('dev-trace.ts')) ?? '';
  const m = /\(?((?:file:\/\/)?[^()\s]+):(\d+):(\d+)\)?\s*$/.exec(frame.trim());
  return m ? `${m[1]}:${m[2]}:${m[3]}` : frame.trim();
}

/** A Set that tells the open trace where each new member was added. Behaves exactly like a Set otherwise. */
export class TracedSet<T extends string> extends Set<T> {
  private readonly kind: string;
  constructor(kind: string) {
    super();
    this.kind = kind;
  }
  override add(value: T): this {
    const sink = als.getStore();
    if (sink && !this.has(value)) sink.origin(this.kind, value, callerFrame());
    return super.add(value);
  }
}
