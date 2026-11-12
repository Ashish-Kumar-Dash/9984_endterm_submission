import { CaretDown, Check, CircleNotch, Pause, X } from '@phosphor-icons/react';
import { motion } from 'motion/react';
import type { Turn } from './App.tsx';
import { describe, STAGES, stageOf, stageStatuses, type StageStatus } from './pipeline.ts';

const NODE: Record<StageStatus, string> = {
  idle: 'border-line bg-panel text-transparent',
  active: 'border-ink-2 bg-panel text-ink',
  done: 'border-ok bg-ok text-bg',
  waiting: 'border-warn bg-panel text-warn',
  stopped: 'border-bad bg-bad text-bg',
};

const STATUS_TEXT: Record<StageStatus, string> = { idle: 'not reached', active: 'running', done: 'done', waiting: 'waiting for you', stopped: 'stopped here' };

function NodeIcon({ status }: { status: StageStatus }) {
  if (status === 'done') return <Check size={12} weight="bold" />;
  if (status === 'stopped') return <X size={12} weight="bold" />;
  if (status === 'waiting') return <Pause size={11} weight="fill" />;
  if (status === 'active') return <CircleNotch size={13} weight="bold" className="animate-spin motion-reduce:animate-none" />;
  return null;
}

/** The live pipeline for one request: every stage of §4, with the audit events it wrote underneath. */
export function Trace({ turn }: { turn: Turn | null }) {
  if (!turn) {
    return (
      <div className="flex h-full flex-col p-6">
        <h2 className="text-sm font-semibold">Pipeline</h2>
        <ol className="mt-6 flex flex-col gap-5">
          {STAGES.map((s) => (
            <li key={s.key} className="flex items-center gap-3 text-sm text-ink-3">
              <span className="size-5 rounded-full border border-line" aria-hidden />
              <span>{s.label}</span>
              <span className="ml-auto font-mono text-[11px]">[{s.tag}]</span>
            </li>
          ))}
        </ol>
        <p className="mt-8 text-sm text-ink-3">Send a request and each step appears here as the orchestrator records it.</p>
      </div>
    );
  }

  const statuses = stageStatuses(turn.events, turn.view?.state ?? null, turn.running);
  const t0 = turn.events[0] ? Date.parse(turn.events[0].ts) : 0;
  const elapsed = turn.events.length > 1 ? Date.parse(turn.events.at(-1)!.ts) - t0 : 0;

  return (
    <div className="scroll-thin flex h-full flex-col overflow-y-auto">
      <header className="sticky top-0 z-10 flex items-baseline gap-3 border-b border-line bg-bg/90 px-6 py-4 backdrop-blur-sm">
        <h2 className="text-sm font-semibold">Pipeline</h2>
        <span className="font-mono text-[11px] text-ink-3">{turn.id.slice(0, 8)}</span>
        <span className="ml-auto font-mono text-[11px] text-ink-3">{turn.view?.state ?? 'RECEIVED'} · {elapsed} ms</span>
      </header>

      <ol className="flex-1 px-6 py-5" aria-live="polite">
        {STAGES.map((s, i) => {
          const status = statuses[s.key];
          const events = turn.events.filter((e) => stageOf(e) === s.key);
          const lastStage = i === STAGES.length - 1;
          return (
            <li key={s.key} className="relative grid grid-cols-[20px_minmax(0,1fr)] gap-x-3 pb-5">
              {!lastStage && <span className={`absolute top-6 bottom-0 left-[9.5px] w-px ${status === 'done' ? 'bg-ok/60' : 'bg-line'}`} aria-hidden />}
              <motion.span
                layout
                className={`relative z-[1] mt-0.5 grid size-5 place-items-center rounded-full border-[1.5px] transition-colors duration-300 ${NODE[status]}`}
                aria-hidden
              >
                <NodeIcon status={status} />
              </motion.span>
              <div className="min-w-0">
                <div className="flex items-baseline gap-2">
                  <h3 className={`text-sm font-medium ${status === 'idle' ? 'text-ink-3' : 'text-ink'}`}>{s.label}</h3>
                  <span className="font-mono text-[11px] text-ink-3">[{s.tag}]</span>
                  <span className={`ml-auto text-[11px] ${status === 'stopped' ? 'text-bad' : status === 'waiting' ? 'text-warn' : 'text-ink-3'}`}>{STATUS_TEXT[status]}</span>
                </div>
                {events.length === 0 && status === 'idle' && <p className="mt-0.5 text-xs text-ink-3">{s.hint}</p>}
                {events.length > 0 && (
                  <ul className="mt-2 flex flex-col gap-1">
                    {events.map((e) => (
                      <motion.li
                        key={e.seq}
                        initial={{ opacity: 0, x: -6 }}
                        animate={{ opacity: 1, x: 0 }}
                        transition={{ duration: 0.22, delay: (turn.events.findIndex((x) => x.seq === e.seq) - turn.events.findIndex((x) => x.batch === e.batch)) * 0.07 }}
                      >
                        <details className="group rounded-md border border-transparent open:border-line open:bg-panel">
                          <summary className="flex min-h-8 cursor-pointer list-none items-start gap-2 rounded-md px-2 py-1 text-xs text-ink-2 hover:bg-raised [&::-webkit-details-marker]:hidden">
                            <span className="min-w-0 flex-1 break-words">{describe(e)}</span>
                            {e.stub && <span className="shrink-0 rounded border border-warn/40 px-1 font-mono text-[10px] text-warn" title="Produced by a stub component">stub</span>}
                            <span className="shrink-0 font-mono text-[10px] text-ink-3 tabular-nums">+{Date.parse(e.ts) - t0}</span>
                            <CaretDown size={12} className="mt-0.5 shrink-0 text-ink-3 transition-transform group-open:rotate-180" aria-hidden />
                          </summary>
                          <pre className="scroll-thin max-h-64 overflow-auto border-t border-line px-2 py-2 font-mono text-[11px] leading-relaxed text-ink-2">
                            <span className="text-ink-3">{e.event} #{e.seq}</span>{'\n'}{JSON.stringify(e.data, null, 2)}
                          </pre>
                        </details>
                      </motion.li>
                    ))}
                  </ul>
                )}
              </div>
            </li>
          );
        })}
      </ol>

      <p className="border-t border-line px-6 py-3 text-[11px] text-ink-3">Read back from the encrypted, hash-chained audit log, already redacted. Times in ms from the first event.</p>
    </div>
  );
}
