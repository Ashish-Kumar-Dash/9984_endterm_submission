import { CaretDown, Check, CircleNotch, Pause, X } from '@phosphor-icons/react';
import { motion } from 'motion/react';
import { useState } from 'react';
import type { Turn } from './App.tsx';
import { describe, STAGES, stageOf, type StageStatus } from './pipeline.ts';
import { useStageProgression } from './useStageProgression.ts';

const NODE: Record<StageStatus, string> = {
  idle: 'border-line bg-panel text-transparent',
  active: 'border-ink-2 bg-panel text-ink',
  done: 'border-ok bg-ok text-bg',
  waiting: 'border-warn bg-panel text-warn',
  stopped: 'border-bad bg-bad text-bg',
  skipped: 'border-dashed border-line bg-panel text-transparent',
};

/** One easing for the whole rail: quick to start, long soft landing, no bounce. */
const GLIDE = { duration: 0.45, ease: [0.22, 1, 0.36, 1] as const };

const STATUS_TEXT: Record<StageStatus, string> = { idle: 'not reached', active: 'running', done: 'done', waiting: 'waiting for you', stopped: 'stopped here', skipped: 'not needed' };
/** Same meaning, same colour as the stage dot: green done, amber waiting on you, red stopped. */
const STATUS_TONE: Record<StageStatus, string> = { idle: 'text-ink-3', active: 'text-ink', done: 'text-ok', waiting: 'text-warn', stopped: 'text-bad', skipped: 'text-ink-3' };

function NodeIcon({ status }: { status: StageStatus }) {
  if (status === 'done') return <Check size={16} weight="bold" />;
  if (status === 'stopped') return <X size={16} weight="bold" />;
  if (status === 'waiting') return <Pause size={14} weight="fill" />;
  if (status === 'active') return <CircleNotch size={17} weight="bold" className="animate-spin motion-reduce:animate-none" />;
  return null;
}

/** The live pipeline for one request: every stage of §4, with the audit events it wrote underneath. */
export function Trace({ turn, onClose }: { turn: Turn | null; onClose?: () => void }) {
  // Only the stage headings show; each one's down arrow opens its details (what it does, and the events it recorded).
  const [openStages, setOpenStages] = useState<ReadonlySet<string>>(new Set());
  const toggle = (key: string) => setOpenStages((cur) => {
    const next = new Set(cur);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });
  // Every hook runs before the early return below: a hook after it would change the hook count when the first request
  // arrives, and React would unmount the whole app (blank page).
  const { statuses } = useStageProgression(turn);
  if (!turn) {
    return (
      <div className="panel-in flex h-full flex-col">
        <header className="flex h-14 shrink-0 items-center gap-3 border-b border-line px-6">
          <h2 className="text-sm font-semibold">Pipeline</h2>
          <span className="ml-auto font-mono text-[11px] text-ink-3" title="0 ms">0 ms</span>
          {onClose && (
          <button onClick={onClose} className="-mr-2 hidden size-9 shrink-0 place-items-center rounded-lg text-ink-2 hover:bg-raised hover:text-ink lg:grid" aria-label="Hide the pipeline panel" title="Hide the pipeline (bring it back with the button at the top right)">
            <X size={16} />
          </button>
        )}
        </header>
        <ol className="flex min-h-0 flex-1 flex-col justify-evenly px-6 py-4">
          {STAGES.map((s) => (
            <li key={s.key} className="flex items-center gap-3.5 text-[15px] text-ink-3">
              <span className="size-8 shrink-0 rounded-full border-2 border-line" aria-hidden />
              <span className="font-semibold">{s.label}</span>
              <span className="ml-auto shrink-0 font-mono text-xs">[{s.tag}]</span>
            </li>
          ))}
        </ol>
        <p className="shrink-0 border-t border-line px-6 py-3 text-sm text-ink-3">Send a request and each step appears here as the orchestrator records it.</p>
      </div>
    );
  }

  const t0 = turn.events[0] ? Date.parse(turn.events[0].ts) : 0;
  const tLast = turn.events.length > 1 ? Date.parse(turn.events.at(-1)!.ts) : t0;
  const elapsed = Number.isFinite(tLast - t0) ? Math.max(0, tLast - t0) : 0;

  return (
    <div className="scroll-thin panel-in flex h-full flex-col overflow-y-auto">
      <header className="sticky top-0 z-10 flex h-14 shrink-0 items-center gap-3 border-b border-line bg-panel/60 px-6 backdrop-blur-md">
        <h2 className="text-sm font-semibold">Pipeline</h2>
        <span className="font-mono text-[11px] text-ink-3" title={turn.id}>{turn.id.slice(0, 8)}</span>
        <span className="ml-auto truncate font-mono text-[11px] text-ink-3" title={`${turn.view?.state ?? 'RECEIVED'} after ${elapsed} ms`}>{turn.view?.state ?? 'RECEIVED'} · {elapsed} ms</span>
        {onClose && (
          <button onClick={onClose} className="-mr-2 hidden size-9 shrink-0 place-items-center rounded-lg text-ink-2 hover:bg-raised hover:text-ink lg:grid" aria-label="Hide the pipeline panel" title="Hide the pipeline (bring it back with the button at the top right)">
            <X size={16} />
          </button>
        )}
      </header>

      <ol className="flex flex-1 flex-col px-6 py-4" aria-live="polite">
        {STAGES.map((s, i) => {
          const status = statuses[s.key];
          const events = status === 'idle' || status === 'skipped' ? [] : turn.events.filter((e) => stageOf(e) === s.key);
          const lastStage = i === STAGES.length - 1;
          return (
            <motion.li layout="position" transition={GLIDE} key={s.key} className="relative grid grow grid-cols-[32px_minmax(0,1fr)] content-start gap-x-3.5 pb-3">
              {/* The rail: a grey line, and a green one that glides down over it once the stage is done. */}
              {!lastStage && (
                <span className="absolute top-9 bottom-0 left-[15px] w-0.5 overflow-hidden rounded-full bg-line" aria-hidden>
                  <motion.span className="absolute inset-0 origin-top bg-ok/70" initial={false} animate={{ scaleY: status === 'done' ? 1 : 0 }} transition={{ duration: 0.6, ease: [0.22, 1, 0.36, 1] }} />
                </span>
              )}
              <motion.span
                initial={false}
                animate={{ scale: status === 'idle' ? 0.88 : 1 }}
                whileHover={{ scale: 1.15 }}
                transition={GLIDE}
                className={`relative z-[1] grid size-8 place-items-center rounded-full border-2 transition-[background-color,border-color,color] duration-500 ease-out ${NODE[status]}`}
                aria-hidden
              >
                <NodeIcon status={status} />
              </motion.span>
              <div className="min-w-0">
                <div className="flex min-h-8 items-center gap-2">
                  <h3 className={`text-[15px] font-semibold tracking-[-0.01em] transition-colors duration-500 ${status === 'idle' || status === 'skipped' ? 'text-ink-3' : 'text-ink'}`}>{s.label}</h3>
                  <span className="font-mono text-xs text-ink-3">[{s.tag}]</span>
                  <span className={`ml-auto shrink-0 text-xs font-medium transition-colors duration-500 ${STATUS_TONE[status]}`}>{STATUS_TEXT[status]}</span>
                </div>
                <button
                  type="button"
                  onClick={() => toggle(s.key)}
                  aria-expanded={openStages.has(s.key)}
                  className="-ml-1 inline-flex min-h-6 items-center gap-1 rounded-md px-1 text-xs leading-none text-ink-3 hover:bg-raised hover:text-ink"
                  aria-label={`${openStages.has(s.key) ? 'Hide' : 'Show'} details for ${s.label}`}
                >
                  <CaretDown size={12} weight="bold" className={`transition-transform duration-300 ${openStages.has(s.key) ? 'rotate-180' : ''}`} aria-hidden />
                  {events.length > 0 ? `${events.length} ${events.length === 1 ? 'step' : 'steps'}` : 'About'}
                </button>
                {openStages.has(s.key) && events.length === 0 && <p className="mt-0.5 text-xs text-ink-3">{s.hint}</p>}
                {openStages.has(s.key) && events.length > 0 && (
                  <ul className="mt-2 -ml-2 flex flex-col gap-0.5">
                    {events.map((e) => (
                      <motion.li
                        key={e.seq}
                        layout="position"
                        initial={{ opacity: 0, x: -12 }}
                        animate={{ opacity: 1, x: 0 }}
                        transition={{ ...GLIDE, delay: (turn.events.findIndex((x) => x.seq === e.seq) - turn.events.findIndex((x) => x.batch === e.batch)) * 0.06 }}
                        className="nudge"
                      >
                        <details className="group rounded-md border border-transparent transition-colors open:border-line open:bg-panel open:shadow-card">
                          <summary className="flex min-h-8 cursor-pointer list-none items-start gap-2 rounded-md px-2 py-1.5 text-xs leading-snug text-ink-2 hover:bg-raised [&::-webkit-details-marker]:hidden">
                            <span className="min-w-0 flex-1 break-words">{describe(e)}</span>
                            {e.stub && <span className="shrink-0 rounded bg-warn/10 px-1 font-mono text-[10px] text-warn" title="Produced by a stub component">stub</span>}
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
            </motion.li>
          );
        })}
      </ol>

      <p className="border-t border-line px-6 py-2 text-[11px] leading-snug text-ink-3">Read back from the encrypted, hash-chained audit log, already redacted. Times in ms from the first event.</p>
    </div>
  );
}
