import { MagnifyingGlass } from '@phosphor-icons/react';
import { useState } from 'react';
import type { Turn } from './App.tsx';

const STATE_LABEL: Record<string, [string, string]> = {
  POST_VERIFIED: ['Sent', 'text-ok'],
  AWAITING_CONFIRM: ['Needs approval', 'text-warn'],
  SENT_TO_WALLET: ['In wallet', 'text-warn'],
  CLARIFYING: ['Needs info', 'text-warn'],
  VERIFIED: ['Prepared', 'text-ink-2'],
  EXPLAINED: ['Answered', 'text-ink-2'],
  DENIED: ['Stopped', 'text-bad'],
  STOPPED: ['Stopped by you', 'text-ink-2'],
  FAILED: ['Failed', 'text-bad'],
  BLOCKED_SECRET: ['Blocked', 'text-bad'],
};

const time = (iso: string | undefined) => (iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '');

/** A search box. Filtering happens as you type. */
export function Search({ value, onChange, label }: { value: string; onChange: (v: string) => void; label: string }) {
  return (
    <label className="relative block">
      <span className="sr-only">{label}</span>
      <MagnifyingGlass size={14} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-ink-3" aria-hidden />
      <input type="search" value={value} onChange={(e) => onChange(e.target.value)} maxLength={100} placeholder={`${label}…`} autoComplete="off" spellCheck={false} className="min-h-9 w-full rounded-lg border border-line bg-panel pr-2 pl-8 text-sm placeholder:text-ink-3 focus:border-ink-3" />
    </label>
  );
}

function summary(t: Turn) {
  const typed = t.segments.find((s) => !s.pasted && s.text.trim());
  const title = t.view?.state === 'BLOCKED_SECRET' ? 'Hidden: contained a secret' : typed?.text ?? (t.segments.length ? 'Pasted text' : 'Message');
  const [label, tone] = t.running ? ['Running', 'text-ink-2'] : t.error ? ['Error', 'text-bad'] : STATE_LABEL[t.view?.state ?? ''] ?? [t.view?.state ?? '…', 'text-ink-3'];
  // Everything shown in the turn is searchable; a blocked message's text is already gone from the page.
  const text = [title, label, ...t.segments.map((s) => s.text), t.view?.tx_hash ?? ''].join(' ').toLowerCase();
  return { title, label, tone, text };
}

/** This conversation's requests, newest first: name the session, search it, jump to a request. */
export function SessionList({ turns, selected, onSelect, name, onRename }: {
  turns: Turn[];
  selected: string | null;
  onSelect: (id: string) => void;
  name: string;
  onRename: (name: string) => void;
}) {
  const [q, setQ] = useState('');
  const needle = q.trim().toLowerCase();
  const rows = turns.filter((t) => !t.local).reverse().map((t) => ({ t, ...summary(t) })).filter((r) => !needle || r.text.includes(needle));
  return (
    <div className="flex flex-col gap-3">
      <input value={name} onChange={(e) => onRename(e.target.value)} maxLength={60} placeholder="Name this session…" aria-label="Session name" autoComplete="off" className="min-h-9 w-full rounded-lg border border-transparent bg-transparent px-2 text-sm font-semibold text-ink placeholder:font-normal placeholder:text-ink-3 hover:border-line focus:border-ink-3 focus:bg-panel" />
      {rows.length === 0 && !needle ? (
        <p className="rounded-xl border border-dashed border-line px-4 py-6 text-center text-sm text-ink-3">Requests you send in this session show up here.</p>
      ) : (
        <>
          <Search value={q} onChange={setQ} label="Search this session" />
          {rows.length === 0 && <p className="p-1 text-sm text-ink-3">Nothing matches “{q.trim()}”.</p>}
          <ol className="flex flex-col gap-1">
            {rows.map(({ t, title, label, tone }) => (
              <li key={t.id}>
                <button onClick={() => onSelect(t.id)} aria-current={t.id === selected} className={`nudge flex w-full flex-col gap-0.5 rounded-lg px-3 py-2 text-left hover:bg-raised ${t.id === selected ? 'bg-raised' : ''}`}>
                  <span className="truncate text-sm text-ink">{title}</span>
                  <span className="flex gap-2 text-[11px]">
                    <span className={tone}>{label}</span>
                    <span className="ml-auto font-mono text-ink-3">{time(t.events[0]?.ts)}</span>
                  </span>
                </button>
              </li>
            ))}
          </ol>
        </>
      )}
    </div>
  );
}
