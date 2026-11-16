/**
 * Developer trace page (dev.html). Lists recent requests and, for the selected one, shows where it stopped and why
 * (deciding rules, the flags behind them and the code that raised each), every stage with what it produced, every state
 * change, every model call, both policy checks rule by rule, and the raw audit events. Needs the server started with
 * ACL_DEV_UI=1; uses the same launch token as the chat page.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { takeToken } from '../api.ts';
import { diagnose, finalState, short, stagesOf, STATE_TEXT, type Cause, type DevMeta, type DevStep, type DevTrace, type LiveJob, type StageStatus, type StageView } from './diagnose.ts';

interface Listed { request_id: string; kind: string; started_at: string; state: string | null; steps: number; errors: number }

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string | null) {
    super(`${status}${code ? ` ${code}` : ''}`);
  }
}

function client(token: string) {
  return async <T,>(path: string, body: unknown = {}): Promise<T> => {
    const res = await fetch(`/api/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-ef-token': token }, body: JSON.stringify(body) });
    if (!res.ok) {
      const b = (await res.json().catch(() => null)) as { error?: string } | null;
      throw new HttpError(res.status, b?.error ?? null);
    }
    return (await res.json()) as T;
  };
}

const TONE: Record<StageStatus | 'clarify' | 'waiting' | 'unknown', string> = {
  ok: 'text-ok border-ok',
  waiting: 'text-ok border-ok',
  warn: 'text-warn border-warn',
  clarify: 'text-warn border-warn',
  stopped: 'text-bad border-bad',
  error: 'text-bad border-bad',
  running: 'text-ink-2 border-line',
  skipped: 'text-ink-3 border-line',
  not_reached: 'text-ink-3 border-line',
  unknown: 'text-ink-2 border-line',
};
const ICON: Record<StageStatus, string> = { ok: '✓', warn: '!', stopped: '■', error: '✕', skipped: '–', not_reached: '○', running: '…' };
const STATUS_WORD: Record<StageStatus, string> = { ok: 'passed', warn: 'passed with flags', stopped: 'stopped here', error: 'error', skipped: 'skipped', not_reached: 'not reached', running: 'running' };

function stateTone(s: string | null): string {
  if (!s) return 'text-ink-3';
  if (['DENIED', 'FAILED', 'BLOCKED_SECRET'].includes(s)) return 'text-bad';
  if (s === 'CLARIFYING') return 'text-warn';
  if (['AWAITING_CONFIRM', 'POST_VERIFIED', 'VERIFIED', 'EXPLAINED'].includes(s)) return 'text-ok';
  return 'text-ink-2';
}

const Mono = ({ children, className = '' }: { children: ReactNode; className?: string }) => <span className={`font-mono text-[12.5px] ${className}`}>{children}</span>;

function Json({ value, label = 'raw JSON' }: { value: unknown; label?: string }) {
  const text = useMemo(() => JSON.stringify(value, null, 2), [value]);
  return (
    <details className="mt-2 group">
      <summary className="cursor-pointer select-none text-xs text-ink-3 hover:text-ink-2">
        {label} <span className="text-ink-3">({text.length.toLocaleString()} chars)</span>
        <button type="button" className="ml-3 text-ink-3 hover:text-ink underline" onClick={(e) => { e.preventDefault(); void navigator.clipboard?.writeText(text); }}>copy</button>
      </summary>
      <pre className="mt-1 max-h-[480px] overflow-auto rounded-md border border-line bg-raised p-3 font-mono text-[12px] leading-[1.5] text-ink whitespace-pre">{text}</pre>
    </details>
  );
}

function Facts({ rows }: { rows: Array<[string, string]> }) {
  if (!rows.length) return null;
  return (
    <dl className="mt-2 grid grid-cols-[minmax(110px,max-content)_1fr] gap-x-4 gap-y-1 text-[13px]">
      {rows.map(([k, v], i) => (
        <div key={i} className="contents">
          <dt className="text-ink-3">{k}</dt>
          <dd className="font-mono text-[12.5px] text-ink break-all">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function Origin({ o }: { o: { where: string; code: string | null; comment: string | null; name: string } }) {
  return (
    <div className="mt-1 rounded-md border border-line bg-raised px-3 py-2">
      <div className="flex flex-wrap items-baseline gap-x-2 text-xs">
        <span className="text-ink-3">raised at</span>
        <Mono className="text-ink">{o.where}</Mono>
      </div>
      {o.comment && <div className="mt-1 text-xs text-ink-2 italic">// {o.comment}</div>}
      {o.code && <pre className="mt-1 overflow-x-auto font-mono text-[12px] text-ink whitespace-pre">{o.code}</pre>}
    </div>
  );
}

function CauseView({ c }: { c: Cause }) {
  return (
    <li className="rounded-lg border border-line bg-panel p-4">
      <div className="font-medium text-ink">{c.title}</div>
      {c.rule && (
        <div className="mt-1 text-sm text-ink-2">
          <span className="text-ink-3">{c.rule.kind === 'POLICY_RULE' ? 'Rule' : c.rule.kind}: </span>
          {c.rule.text}
          {c.rule.detail && <div className="mt-1 text-ink">Detail: {c.rule.detail}</div>}
        </div>
      )}
      {c.body && <div className="mt-2 whitespace-pre-wrap text-sm text-ink">{c.body}</div>}
      {c.reads && c.reads.length > 0 && (
        <div className="mt-3">
          <div className="text-xs uppercase tracking-wide text-ink-3">Inputs this rule reads (policy input)</div>
          <Facts rows={c.reads} />
        </div>
      )}
      {c.flags && c.flags.length > 0 && (
        <div className="mt-3 space-y-3">
          <div className="text-xs uppercase tracking-wide text-ink-3">Flags behind it</div>
          {c.flags.map((f) => (
            <div key={f.name}>
              <div className="flex flex-wrap items-baseline gap-2">
                <Mono className="text-ink font-medium">{f.name}</Mono>
                {f.severity && <span className={`rounded border px-1.5 text-[11px] ${f.severity === 'BLOCK' ? 'border-bad text-bad' : f.severity === 'CLARIFY' ? 'border-warn text-warn' : 'border-line text-ink-3'}`}>{f.severity}</span>}
                <span className="text-xs text-ink-3">{f.kind === 'reader_rule' ? 'reader rule [4]' : 'resolver flag [5]'}</span>
              </div>
              {f.text && <div className="mt-0.5 text-sm text-ink-2">{f.text}</div>}
              {f.origins.length ? f.origins.map((o, i) => <Origin key={i} o={o} />) : <div className="mt-1 text-xs text-ink-3">{f.name === 'RESOLVER_HALT' ? 'Added by the policy bridge (resolver-bridge/policy-input.ts) because the resolver halted.' : 'No source line recorded (added outside a traced set).'}</div>}
            </div>
          ))}
        </div>
      )}
      {c.stack && <Json value={c.stack.split('\n')} label="stack trace" />}
    </li>
  );
}

function StateStrip({ trace }: { trace: DevTrace }) {
  const states = trace.steps.filter((s) => s.stage === 'state');
  if (!states.length) return <div className="text-sm text-ink-3">No state changes recorded.</div>;
  return (
    <ol className="flex flex-wrap items-center gap-y-2 text-[12.5px]">
      <li className="font-mono text-ink-3">RECEIVED</li>
      {states.map((s) => {
        const d = s.data;
        const refused = d.type === 'state.refused';
        const detail = d.detail ? Object.entries(d.detail).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(' ') : String(v)}`).join(', ') : '';
        return (
          <li key={s.i} className="flex items-center">
            <span className="mx-2 text-ink-3">→</span>
            <span title={`${STATE_TEXT[d.to] ?? ''}${detail ? `\n${detail}` : ''}${refused ? `\nREFUSED: ${d.reason}` : ''}\n+${s.t_ms} ms`} className={`rounded border px-1.5 py-0.5 font-mono ${refused ? 'border-bad text-bad line-through' : `border-line ${stateTone(d.to)}`}`}>
              {d.to ?? '?'}
              {detail && <span className="ml-1 text-ink-3">({short(detail, 48)})</span>}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function ModelCall({ s }: { s: DevStep }) {
  const d = s.data;
  const user = (d.messages ?? []).filter((m: any) => m.role !== 'system');
  const system = (d.messages ?? []).find((m: any) => m.role === 'system');
  return (
    <div className="mt-3 rounded-md border border-line p-3">
      <div className="flex flex-wrap gap-x-3 text-xs text-ink-3">
        <span>model call · {d.channel ?? 'model'}</span><span>{d.provider} {d.profile}</span><span>{d.ms} ms{d.cached ? ' · cached' : ''}</span><span>schema {d.schema}</span>
      </div>
      {d.error && <div className="mt-1 text-sm text-bad">{d.error.name}: {d.error.message}</div>}
      {user.map((m: any, i: number) => (
        <div key={i} className="mt-2">
          <div className="text-xs text-ink-3">sent ({m.role})</div>
          <pre className="mt-0.5 max-h-48 overflow-auto rounded bg-raised p-2 font-mono text-[12px] whitespace-pre-wrap text-ink">{typeof m.content === 'string' ? m.content : JSON.stringify(m.content, null, 2)}</pre>
        </div>
      ))}
      {d.raw_output !== undefined && (
        <div className="mt-2">
          <div className="text-xs text-ink-3">model answered (raw)</div>
          <pre className="mt-0.5 max-h-48 overflow-auto rounded bg-raised p-2 font-mono text-[12px] whitespace-pre-wrap text-ink">{d.raw_output}</pre>
        </div>
      )}
      {system && <Json value={system.content} label="system prompt" />}
    </div>
  );
}

function PolicyTable({ steps }: { steps: DevStep[] }) {
  const verdicts = steps.filter((s) => s.stage === 'policy.verdict');
  return (
    <>
      {verdicts.map((v) => {
        const verdict = v.data.verdict;
        return (
          <div key={v.i} className="mt-3">
            <div className="text-xs text-ink-3">{v.data.at}: <span className="font-mono text-ink">{verdict.status}</span></div>
            <table className="mt-1 w-full text-left text-[13px]">
              <thead className="text-xs text-ink-3"><tr><th className="py-1 pr-3 font-normal">rule</th><th className="py-1 pr-3 font-normal">outcome</th><th className="py-1 font-normal">detail</th></tr></thead>
              <tbody>
                {(verdict.outcomes ?? []).map((o: any, i: number) => {
                  const deciding = o.status === verdict.status;
                  return (
                    <tr key={i} className={`border-t border-line ${deciding ? 'bg-raised' : ''}`}>
                      <td className="py-1 pr-3 font-mono">{o.rule_id}{deciding && <span className="ml-1 text-bad" title="This outcome decided the verdict">◆</span>}</td>
                      <td className="py-1 pr-3 font-mono text-ink-2">{o.status}</td>
                      <td className="py-1 text-ink-2">{o.detail ?? ''}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        );
      })}
    </>
  );
}

function StageCard({ v, open, onToggle }: { v: StageView; open: boolean; onToggle: () => void }) {
  const tone = TONE[v.status];
  const reached = v.status !== 'not_reached';
  return (
    <li className={`relative rounded-lg border bg-panel ${v.status === 'stopped' || v.status === 'error' ? 'border-bad' : 'border-line'}`}>
      <button type="button" onClick={onToggle} disabled={!reached} className="flex w-full items-center gap-3 px-4 py-3 text-left disabled:cursor-default">
        <span className={`grid size-6 shrink-0 place-items-center rounded-full border text-[12px] ${tone}`}>{ICON[v.status]}</span>
        <span className={`font-medium ${reached ? 'text-ink' : 'text-ink-3'}`}>{v.label}</span>
        <Mono className="text-ink-3">{v.tag}</Mono>
        <span className={`text-xs ${tone.split(' ')[0]}`}>{STATUS_WORD[v.status]}</span>
        {v.origins.length > 0 && <span className="text-xs text-warn">{v.origins.length} flag{v.origins.length > 1 ? 's' : ''}</span>}
        <span className="ml-auto text-xs text-ink-3">{v.ms !== null ? `${v.ms.toLocaleString()} ms` : ''}</span>
        {reached && <span className="text-ink-3">{open ? '▾' : '▸'}</span>}
      </button>
      {open && reached && (
        <div className="border-t border-line px-4 pb-4 pt-2">
          <div className="text-xs text-ink-3">{v.what}</div>
          <Facts rows={v.facts} />
          {v.states.length > 0 && (
            <div className="mt-3 text-xs text-ink-3">
              state: {v.states.map((s, i) => <span key={i} className={`ml-1 font-mono ${s.refused ? 'text-bad line-through' : stateTone(s.to)}`}>{s.from}→{s.to}{s.detail ? ` ${short(s.detail, 60)}` : ''}{s.refused ? ` (refused: ${s.refused})` : ''}</span>)}
            </div>
          )}
          {v.origins.length > 0 && (
            <div className="mt-3">
              <div className="text-xs uppercase tracking-wide text-ink-3">Flags and rules raised here</div>
              {v.origins.map((o, i) => (
                <div key={i} className="mt-2">
                  <Mono className="text-ink">{o.name}</Mono> <span className="text-xs text-ink-3">({o.kind.replace('_', ' ')})</span>
                  <Origin o={o} />
                </div>
              ))}
            </div>
          )}
          {v.steps.filter((s) => s.stage === 'model').map((s) => <ModelCall key={s.i} s={s} />)}
          {(v.id === 'policy' || v.id === 'policy2' || v.id === 'sign') && <PolicyTable steps={v.steps} />}
          {v.steps.filter((s) => s.stage !== 'model').map((s) => <Json key={s.i} value={s.data} label={`${s.stage} — raw (+${s.t_ms} ms)`} />)}
        </div>
      )}
    </li>
  );
}

function Diagnosis({ trace, meta, live }: { trace: DevTrace; meta: DevMeta | null; live: LiveJob | null }) {
  const d = diagnose(trace, meta, live);
  const tone = TONE[d.outcome === 'ok' ? 'ok' : d.outcome];
  return (
    <section className={`rounded-xl border-2 bg-panel p-5 ${tone.split(' ')[1]}`}>
      <div className="flex flex-wrap items-baseline gap-x-3">
        <h2 className={`text-lg font-semibold ${tone.split(' ')[0]}`}>{d.headline}</h2>
        <Mono className={stateTone(d.state)}>{d.state ?? '—'}</Mono>
        {d.state && <span className="text-sm text-ink-3">{STATE_TEXT[d.state]}</span>}
      </div>
      {d.question && <div className="mt-2 text-sm text-ink">Question shown to the user: <span className="italic">“{d.question}”</span></div>}
      {d.hints.length > 0 && (
        <ul className="mt-3 space-y-2">
          {d.hints.map((h, i) => <li key={i} className="rounded-md border border-warn/60 bg-raised px-3 py-2 text-sm text-ink"><span className="mr-1 font-medium text-warn">Likely cause:</span>{h}</li>)}
        </ul>
      )}
      {d.causes.length > 0 ? <ul className="mt-4 space-y-3">{d.causes.map((c, i) => <CauseView key={i} c={c} />)}</ul> : d.outcome !== 'ok' && d.outcome !== 'waiting' && d.outcome !== 'running' ? <div className="mt-3 text-sm text-ink-3">No deciding rule or error recorded.</div> : null}
    </section>
  );
}

export function DevApp() {
  const [token] = useState(() => takeToken());
  const post = useMemo(() => (token ? client(token) : null), [token]);
  const [meta, setMeta] = useState<DevMeta | null>(null);
  const [list, setList] = useState<Listed[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [data, setData] = useState<{ trace: DevTrace; live: LiveJob | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [auto, setAuto] = useState(true);
  const [open, setOpen] = useState<Record<string, boolean>>({});

  const refresh = useCallback(async () => {
    if (!post) return;
    try {
      const r = await post<{ requests: Listed[] }>('dev/requests');
      setList(r.requests);
      setError(null);
      const id = selected ?? r.requests[0]?.request_id ?? null;
      if (id && id !== selected) setSelected(id);
      if (id) setData(await post<{ trace: DevTrace; live: LiveJob | null }>('dev/trace', { request_id: id }));
    } catch (e) {
      setError(e instanceof HttpError && e.code === 'dev_ui_off' ? 'The server is running without the dev trace. Restart it with ACL_DEV_UI=1.' : e instanceof HttpError && e.status === 401 ? 'The launch token was refused. Open the dev link the server printed.' : `Cannot reach the API: ${e instanceof Error ? e.message : String(e)}`);
    }
  }, [post, selected]);

  useEffect(() => { if (post) post<DevMeta>('dev/meta').then(setMeta).catch(() => {}); }, [post]);
  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    if (!auto) return;
    const t = setInterval(() => void refresh(), 1500);
    return () => clearInterval(t);
  }, [auto, refresh]);

  const stages = useMemo(() => (data ? stagesOf(data.trace, data.live) : []), [data, meta]);
  // Open the stage that stopped (or the last one reached) by default.
  useEffect(() => {
    if (!stages.length) return;
    const focus = stages.find((s) => s.status === 'stopped' || s.status === 'error') ?? stages.filter((s) => s.status !== 'not_reached').at(-1);
    if (focus) setOpen((o) => (Object.keys(o).length ? o : { [focus.id]: true }));
  }, [stages]);

  if (!token) return <main className="p-8 text-ink">No launch token. Open the <Mono>dev.html#token=…</Mono> link the server printed (start it with <Mono>ACL_DEV_UI=1</Mono>).</main>;

  const download = () => {
    if (!data) return;
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `trace-${data.trace.request_id.slice(0, 8)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  return (
    <div className="min-h-dvh bg-bg text-ink">
      <header className="sticky top-0 z-10 flex flex-wrap items-center gap-3 border-b border-line bg-panel px-4 py-3">
        <span className="font-mono text-sm font-medium">access layer</span>
        <span className="rounded border border-line px-2 py-0.5 text-xs text-ink-2">developer trace</span>
        <label className="ml-auto flex items-center gap-2 text-xs text-ink-2"><input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} /> auto-refresh</label>
        <button type="button" className="rounded border border-line px-2 py-1 text-xs hover:bg-raised" onClick={() => void refresh()}>Refresh</button>
        <button type="button" className="rounded border border-line px-2 py-1 text-xs hover:bg-raised disabled:opacity-50" disabled={!data} onClick={download}>Download JSON</button>
        <a className="text-xs text-ink-2 underline" href="/">chat</a>
      </header>
      {error && <div className="border-b border-bad bg-raised px-4 py-2 text-sm text-bad">{error}</div>}
      <div className="grid grid-cols-1 md:grid-cols-[280px_1fr]">
        <aside className="border-b border-line md:min-h-[calc(100dvh-53px)] md:border-b-0 md:border-r">
          <div className="px-4 pt-3 text-xs uppercase tracking-wide text-ink-3">Requests ({list.length})</div>
          {list.length === 0 && <div className="px-4 py-3 text-sm text-ink-3">Send a message in the chat; it shows up here.</div>}
          <ul className="max-h-[40vh] overflow-auto py-2 md:max-h-none">
            {list.map((r) => (
              <li key={r.request_id}>
                <button type="button" onClick={() => { setSelected(r.request_id); setOpen({}); }} className={`block w-full px-4 py-2 text-left hover:bg-raised ${r.request_id === selected ? 'bg-raised' : ''}`}>
                  <div className="flex items-baseline gap-2">
                    <Mono className={stateTone(r.state)}>{r.state ?? '…'}</Mono>
                    {r.errors > 0 && <span className="text-xs text-bad">error</span>}
                  </div>
                  <div className="text-xs text-ink-3">{new Date(r.started_at).toLocaleTimeString()} · {r.kind} · <Mono className="text-[11px]">{r.request_id.slice(0, 8)}</Mono></div>
                </button>
              </li>
            ))}
          </ul>
        </aside>
        <main className="min-w-0 space-y-5 p-4 md:p-6">
          {!data && <div className="text-sm text-ink-3">Select a request.</div>}
          {data && (
            <>
              <div className="flex flex-wrap items-baseline gap-x-3 text-xs text-ink-3">
                <Mono className="text-ink-2">{data.trace.request_id}</Mono>
                <span>{data.trace.kind}</span>
                <span>started {new Date(data.trace.started_at).toLocaleString()}</span>
                <span>{data.trace.steps.length} steps · {data.trace.origins.length} flags · {data.live?.events.length ?? 0} audit events</span>
                {data.live?.running && <span className="text-ink-2">running…</span>}
              </div>
              <Diagnosis trace={data.trace} meta={meta} live={data.live} />
              <section>
                <h3 className="mb-2 text-xs uppercase tracking-wide text-ink-3">State machine</h3>
                <StateStrip trace={data.trace} />
                <div className="mt-1 text-xs text-ink-3">Final: <span className={stateTone(finalState(data.trace, data.live))}>{finalState(data.trace, data.live) ?? '—'}</span>. Hover a state for its detail and time.</div>
              </section>
              <section>
                <h3 className="mb-2 text-xs uppercase tracking-wide text-ink-3">Pipeline, stage by stage</h3>
                <ol className="space-y-2">
                  {stages.map((v) => <StageCard key={v.id} v={v} open={!!open[v.id]} onToggle={() => setOpen((o) => ({ ...o, [v.id]: !o[v.id] }))} />)}
                </ol>
              </section>
              <section>
                <h3 className="mb-2 text-xs uppercase tracking-wide text-ink-3">Policy input (last evaluated)</h3>
                {(() => {
                  const pi = [...data.trace.steps].reverse().find((s) => s.stage === 'policy.input')?.data?.policy_input;
                  return pi ? <Facts rows={Object.entries(pi).map(([k, v]) => [k, short(v, 200)])} /> : <div className="text-sm text-ink-3">Policy did not run.</div>;
                })()}
              </section>
              <section>
                <h3 className="mb-2 text-xs uppercase tracking-wide text-ink-3">Audit log events (what the chat page sees)</h3>
                <table className="w-full text-left text-[13px]">
                  <tbody>
                    {(data.live?.events ?? []).map((e) => (
                      <tr key={e.seq} className="border-t border-line align-top">
                        <td className="py-1 pr-3 font-mono text-ink-3">{e.seq}</td>
                        <td className="py-1 pr-3 font-mono">{e.event}{e.stub && <span className="ml-1 text-warn">stub</span>}</td>
                        <td className="py-1 font-mono text-[12px] text-ink-2 break-all">{short(e.data, 220)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
            </>
          )}
        </main>
      </div>
    </div>
  );
}
