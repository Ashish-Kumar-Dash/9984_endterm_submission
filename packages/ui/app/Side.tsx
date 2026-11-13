import { ArrowSquareOut, MagnifyingGlass, Trash } from '@phosphor-icons/react';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError, errorDetail, type api, type Contact, type Payment, type Session } from './api.ts';
import type { Turn } from './App.tsx';
import { Details } from './Chat.tsx';

type Client = ReturnType<typeof api>;
type Tab = 'history' | 'payments' | 'contacts';
const TABS: Array<[Tab, string]> = [['history', 'History'], ['payments', 'Payments'], ['contacts', 'Contacts']];

/** Left panel: this session's requests, the account's payment history, and the address book. */
export function Side({ client, session, turns, selected, onSelect, refresh, name, onRename }: {
  client: Client | null;
  session: Session | null;
  turns: Turn[];
  selected: string | null;
  onSelect: (id: string) => void;
  /** Changes whenever a request finishes, so the payment list reloads. */
  refresh: number;
  /** The user's name for this session. */
  name: string;
  onRename: (name: string) => void;
}) {
  const [tab, setTab] = useState<Tab>('history');
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex gap-1 border-b border-line p-2" role="tablist" aria-label="Panel">
        {TABS.map(([k, label]) => (
          <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)} className={`min-h-9 flex-1 rounded-md px-2 text-xs ${tab === k ? 'bg-raised text-ink' : 'text-ink-2 hover:text-ink'}`}>
            {label}
          </button>
        ))}
      </div>
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto p-3" role="tabpanel">
        {tab === 'history' && <History turns={turns} selected={selected} onSelect={onSelect} name={name} onRename={onRename} />}
        {tab === 'payments' && <Payments client={client} session={session} refresh={refresh} />}
        {tab === 'contacts' && <Contacts client={client} />}
      </div>
    </div>
  );
}

const STATE_LABEL: Record<string, [string, string]> = {
  POST_VERIFIED: ['Sent', 'text-ok'],
  AWAITING_CONFIRM: ['Needs approval', 'text-warn'],
  SENT_TO_WALLET: ['In wallet', 'text-warn'],
  CLARIFYING: ['Needs info', 'text-warn'],
  VERIFIED: ['Prepared', 'text-ink-2'],
  EXPLAINED: ['Answered', 'text-ink-2'],
  DENIED: ['Stopped', 'text-bad'],
  FAILED: ['Failed', 'text-bad'],
  BLOCKED_SECRET: ['Blocked', 'text-bad'],
};

const time = (iso: string | undefined) => (iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '');

/** A search box. Filtering happens as you type. */
function Search({ value, onChange, label }: { value: string; onChange: (v: string) => void; label: string }) {
  return (
    <label className="relative block">
      <span className="sr-only">{label}</span>
      <MagnifyingGlass size={14} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-ink-3" aria-hidden />
      <input type="search" value={value} onChange={(e) => onChange(e.target.value)} maxLength={100} placeholder={label} className="min-h-9 w-full rounded-lg border border-line bg-panel pr-2 pl-8 text-sm placeholder:text-ink-3 focus:border-ink-3 focus:outline-none" />
    </label>
  );
}

function summary(t: Turn) {
  const file = t.segments.find((s) => s.file)?.file;
  const typed = t.segments.find((s) => !s.pasted && s.text.trim());
  const title = t.view?.state === 'BLOCKED_SECRET' ? 'Hidden: contained a secret' : typed?.text ?? (file ? `Attached ${file}` : 'Pasted text');
  const [label, tone] = t.running ? ['Running', 'text-ink-2'] : t.error ? ['Error', 'text-bad'] : STATE_LABEL[t.view?.state ?? ''] ?? [t.view?.state ?? '…', 'text-ink-3'];
  // Everything shown or sent in the turn is searchable; a blocked message's text is already gone from the page.
  const text = [title, label, ...t.segments.map((s) => `${s.file ?? ''} ${s.text}`), t.view?.tx_hash ?? ''].join(' ').toLowerCase();
  return { title, label, tone, text };
}

function History({ turns, selected, onSelect, name, onRename }: { turns: Turn[]; selected: string | null; onSelect: (id: string) => void; name: string; onRename: (name: string) => void }) {
  const [q, setQ] = useState('');
  const needle = q.trim().toLowerCase();
  const rows = [...turns].reverse().map((t) => ({ t, ...summary(t) })).filter((r) => !needle || r.text.includes(needle));
  return (
    <div className="flex flex-col gap-2">
      <input value={name} onChange={(e) => onRename(e.target.value)} maxLength={60} placeholder="Name this session" aria-label="Session name" className="min-h-9 w-full rounded-lg border border-transparent bg-transparent px-2 text-sm font-semibold text-ink placeholder:font-normal placeholder:text-ink-3 hover:border-line focus:border-ink-3 focus:bg-panel focus:outline-none" />
      {turns.length === 0 ? (
        <p className="p-1 text-sm text-ink-3">Requests you send in this session show up here.</p>
      ) : (
        <>
          <Search value={q} onChange={setQ} label="Search history" />
          {rows.length === 0 && <p className="p-1 text-sm text-ink-3">Nothing matches “{q.trim()}”.</p>}
          <ol className="flex flex-col gap-1">
            {rows.map(({ t, title, label, tone }) => (
          <li key={t.id}>
            <button onClick={() => onSelect(t.id)} aria-current={t.id === selected} className={`flex w-full flex-col gap-0.5 rounded-lg px-3 py-2 text-left hover:bg-raised ${t.id === selected ? 'bg-raised' : ''}`}>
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

const PAYMENT_LABEL: Record<string, [string, string]> = { POST_VERIFIED: ['Confirmed', 'text-ok'], FAILED: ['Failed', 'text-bad'] };

function Payments({ client, session, refresh }: { client: Client | null; session: Session | null; refresh: number }) {
  const [rows, setRows] = useState<Payment[]>([]);
  const [more, setMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState('');
  // Only the latest request may fill the list, so a slow answer for an older search cannot overwrite a newer one.
  const latest = useRef(0);

  const load = useCallback(async (offset: number) => {
    if (!client) return;
    const n = ++latest.current;
    try {
      const r = await client.payments(offset, q.trim());
      if (n !== latest.current) return;
      setRows((prev) => (offset === 0 ? r.payments : [...prev, ...r.payments]));
      setMore(r.more);
      setError(null);
    } catch (e) {
      if (n === latest.current) setError(errorDetail(e));
    }
  }, [client, q]);

  // Searched on the server (the list is paged), after a short pause in typing.
  useEffect(() => {
    const id = setTimeout(() => void load(0), 200);
    return () => clearTimeout(id);
  }, [load, refresh, session?.from]);

  if (!session?.from) return <p className="p-1 text-sm text-ink-3">Connect a wallet to see its payments.</p>;
  return (
    <div className="flex flex-col gap-2">
      <Search value={q} onChange={setQ} label="Search payments" />
      {error && <div className="text-sm text-bad">Could not load payments.<Details rows={[['Error', error]]} /></div>}
      {rows.length === 0 && !error && <p className="p-1 text-sm text-ink-3">{q.trim() ? `No payments match “${q.trim()}”.` : 'No payments from this account yet.'}</p>}
      <ol className="flex flex-col gap-1">
        {rows.map((p) => {
          const [label, tone] = PAYMENT_LABEL[p.status] ?? ['Pending', 'text-warn'];
          return (
            <li key={p.request_id} className="rounded-lg border border-line px-3 py-2">
              <p className="truncate text-sm">{p.amount ?? '?'} {p.asset && !p.amount?.includes(p.asset) ? p.asset : ''}</p>
              <p className="truncate font-mono text-[11px] text-ink-2" title={p.recipient ?? undefined}>to {p.recipient ?? 'unknown'}</p>
              <p className="mt-1 flex items-center gap-2 text-[11px]">
                <span className={tone}>{label}</span>
                <span className="text-ink-3">{new Date(p.ts).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}</span>
                {session.explorer_url && (
                  <a href={`${session.explorer_url}/tx/${p.tx_hash}`} target="_blank" rel="noreferrer noopener" className="ml-auto inline-flex items-center gap-1 text-ink-2 hover:text-ink" aria-label="Open in explorer">
                    tx <ArrowSquareOut size={11} aria-hidden />
                  </a>
                )}
              </p>
            </li>
          );
        })}
      </ol>
      {more && <button onClick={() => void load(rows.length)} className="min-h-9 rounded-lg border border-line text-xs text-ink-2 hover:bg-raised">Load more</button>}
    </div>
  );
}

const SAVE_ERRORS: Record<string, string> = {
  duplicate_name: 'That name is already saved. Pick another or remove the old one.',
  too_many_contacts: 'The address book is full (200 entries).',
  bad_request: 'Use letters, numbers, spaces, dots, dashes or underscores for the name (up to 40), and a full 0x address.',
};

function Contacts({ client }: { client: Client | null }) {
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [label, setLabel] = useState('');
  const [address, setAddress] = useState('');
  const [error, setError] = useState<{ text: string; detail: string } | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    client?.contacts().then((r) => setContacts(r.contacts)).catch((e: unknown) => setError({ text: 'Could not load contacts.', detail: errorDetail(e) }));
  }, [client]);

  const run = async (f: () => Promise<{ contacts: Contact[] }>) => {
    setSaving(true);
    try {
      setContacts((await f()).contacts);
      setError(null);
      return true;
    } catch (e) {
      const code = e instanceof ApiError ? e.code ?? '' : '';
      setError({ text: SAVE_ERRORS[code] ?? 'Could not save. The address book was not changed.', detail: errorDetail(e) });
      return false;
    } finally {
      setSaving(false);
    }
  };

  const validAddress = /^0x[0-9a-fA-F]{40}$/.test(address.trim());
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!client || !label.trim() || !validAddress) return;
    if (await run(() => client.saveContact(label.trim(), address.trim()))) {
      setLabel('');
      setAddress('');
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <form onSubmit={(e) => void save(e)} className="flex flex-col gap-2">
        <label className="text-xs text-ink-3" htmlFor="contact-name">Name</label>
        <input id="contact-name" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={40} placeholder="Alice" className="min-h-10 rounded-lg border border-line bg-panel px-3 text-sm focus:border-ink-3 focus:outline-none" />
        <label className="text-xs text-ink-3" htmlFor="contact-address">Address</label>
        <input id="contact-address" value={address} onChange={(e) => setAddress(e.target.value)} placeholder="0x…" spellCheck={false} className="min-h-10 rounded-lg border border-line bg-panel px-3 font-mono text-xs focus:border-ink-3 focus:outline-none" />
        {address.trim() && !validAddress && <p className="text-xs text-warn">An address is 0x followed by 40 hex characters.</p>}
        <button type="submit" disabled={!client || saving || !label.trim() || !validAddress} className="min-h-10 rounded-lg bg-accent text-sm font-medium text-on-accent hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40">
          Save address
        </button>
        <p className="text-[11px] text-ink-3">Saved names are trusted as your address book: "send 0.01 ETH to Alice" will use this address. Check it before saving.</p>
      </form>
      {error && <div role="alert" className="text-sm text-bad">{error.text}<Details rows={[['Error', error.detail]]} /></div>}
      <div>
        <p className="mb-1 text-xs text-ink-3">Saved ({contacts.length})</p>
        {contacts.length === 0 ? (
          <p className="text-sm text-ink-3">No saved addresses yet.</p>
        ) : (
          <ol className="flex flex-col divide-y divide-line rounded-lg border border-line font-mono text-[11px]">
            {[...contacts].reverse().map((c) => (
              <li key={c.contact_id} className="flex items-start gap-2 px-2 py-1.5">
                <div className="min-w-0 flex-1">
                  <p className="flex gap-2"><span className="text-ink-3">{new Date(c.added_at).toLocaleDateString()}</span><span className="truncate font-sans text-xs text-ink">{c.label}</span></p>
                  <p className="break-all text-ink-2">{c.address}</p>
                </div>
                <button onClick={() => client && void run(() => client.removeContact(c.contact_id))} disabled={saving} className="grid size-8 shrink-0 place-items-center rounded-md text-ink-3 hover:bg-raised hover:text-bad" aria-label={`Remove ${c.label}`}>
                  <Trash size={14} />
                </button>
              </li>
            ))}
          </ol>
        )}
      </div>
    </div>
  );
}
