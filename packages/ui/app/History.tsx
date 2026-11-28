import { ArrowClockwise, ArrowSquareOut, ClockCounterClockwise, FileText } from '@phosphor-icons/react';
import { useCallback, useEffect, useState } from 'react';
import type { HistoryEntry, HistoryStatus } from './api.ts';
import { Search } from './Session.tsx';
import { StatementPreview } from './Statement.tsx';

const STATUS: Record<HistoryStatus, { label: string; title: string; tone: string }> = {
  CONFIRMED: { label: 'Confirmed', title: 'Mined, and the mined transaction matched what you approved (K6).', tone: 'border-ok/50 text-ok' },
  UNVERIFIED: { label: 'Mined, not checked', title: 'Mined, but the app could not confirm it matches what you approved.', tone: 'border-warn/50 text-warn' },
  PENDING: { label: 'Pending', title: 'Sent, no receipt yet.', tone: 'border-line text-ink-2' },
  FAILED: { label: 'Failed', title: 'The transaction reverted. No funds moved.', tone: 'border-bad/50 text-bad' },
};
/** A PENDING entry whose receipt lookup the RPC providers refused: not "no receipt yet", but "could not ask". */
const UNCHECKED = { label: "Couldn't check", title: 'Sent, but the RPC providers refused the receipt lookup (rate limit or daily quota used up), so the app cannot tell whether it was mined. It may well have gone through: open the transaction link before retrying.', tone: 'border-warn/50 text-warn' };

const VERB: Record<string, string> = { TRANSFER_NATIVE: 'Sent', TRANSFER_ERC20: 'Sent', APPROVE: 'Approved', REVOKE_APPROVAL: 'Revoked' };
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** The history list, loaded when shown. `load` comes from api.ts; the server checks receipts for pending entries. */
export function useHistory(load: (() => Promise<{ entries: HistoryEntry[] }>) | null) {
  const [entries, setEntries] = useState<HistoryEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    if (!load) return;
    try {
      setEntries((await load()).entries);
      setError(null);
    } catch {
      setError('Could not load the history from the local server.');
    }
  }, [load]);
  return { entries, error, refresh };
}

export function History({ state, explorer, network, account, active }: {
  state: ReturnType<typeof useHistory>;
  explorer: string | null;
  network: string | null;
  /** The connected account, printed on the statement. */
  account?: string | null;
  /** Reloaded whenever the tab is shown, so a transaction sent a moment ago is there. */
  active: boolean;
}) {
  const { entries, error, refresh } = state;
  // Filters what is loaded: amount, token, name or address of the other side, status, hash.
  const [q, setQ] = useState('');
  const [statement, setStatement] = useState(false);
  const needle = q.trim().toLowerCase();
  const statusOf = (e: HistoryEntry) => (e.status === 'PENDING' && e.unchecked ? UNCHECKED : STATUS[e.status]);
  const shown = entries?.filter((e) => !needle || [e.amount_display, e.counterparty, e.counterparty_label ?? '', VERB[e.action] ?? e.action, statusOf(e).label, e.tx_hash].join(' ').toLowerCase().includes(needle)) ?? null;
  useEffect(() => { if (active) void refresh(); }, [active, refresh]);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-start gap-2">
        <p className="flex-1 text-xs text-ink-3">
          Transactions you approved in this app{network ? ` on ${network}` : ''}, stored encrypted on this computer. Nothing is looked up from an explorer, so your address is not sent anywhere to build this list.
        </p>
        <button onClick={() => void refresh()} className="grid size-9 shrink-0 place-items-center rounded-md text-ink-2 hover:bg-raised hover:text-ink" aria-label="Refresh history" title="Refresh">
          <ArrowClockwise size={16} />
        </button>
      </div>
      {entries && entries.length > 0 && (
        <button onClick={() => setStatement(true)} className="lift-flat inline-flex min-h-10 items-center justify-center gap-2 rounded-xl border border-line bg-panel px-3 text-sm font-medium text-ink shadow-card hover:bg-raised">
          <FileText size={16} aria-hidden /> Statement
        </button>
      )}
      {statement && entries && <StatementPreview entries={entries} account={account ?? null} network={network} onClose={() => setStatement(false)} />}
      {error && <p role="status" className="text-sm text-warn">{error}</p>}
      {entries === null ? (
        <p className="text-sm text-ink-3">Loading…</p>
      ) : entries.length === 0 ? (
        <p className="rounded-xl border border-dashed border-line px-4 py-6 text-center text-sm text-ink-3">
          <ClockCounterClockwise size={20} className="mx-auto mb-2" aria-hidden />
          No transactions yet. Payments you sign appear here.
        </p>
      ) : (
        <>
        <Search value={q} onChange={setQ} label="Search payments" />
        {shown?.length === 0 && <p className="p-1 text-sm text-ink-3">Nothing matches “{q.trim()}”.</p>}
        <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-panel shadow-card">
          {(shown ?? []).map((e) => {
            const s = statusOf(e);
            return (
              <li key={e.request_id} className="nudge flex flex-col gap-1 px-4 py-3 hover:bg-raised/40">
                <div className="flex items-baseline gap-2">
                  <p className="min-w-0 flex-1 text-sm text-ink">
                    <span className="text-ink-2">{VERB[e.action] ?? e.action}</span> <span className="font-medium">{e.amount_display}</span>{' '}
                    <span className="text-ink-2">{e.action.startsWith('TRANSFER') ? 'to' : 'for'}</span>{' '}
                    <span title={e.counterparty} className={e.counterparty_label ? 'font-medium' : 'font-mono text-[13px]'}>{e.counterparty_label ?? short(e.counterparty)}</span>
                  </p>
                  <span title={s.title} className={`shrink-0 rounded-md border px-1.5 py-0.5 text-[11px] font-medium ${s.tone}`}>{s.label}</span>
                </div>
                <div className="flex items-center gap-2 text-xs text-ink-3">
                  <time dateTime={e.created_at}>{new Date(e.created_at).toLocaleString()}</time>
                  <span aria-hidden>·</span>
                  {explorer ? (
                    <a href={`${explorer}/tx/${e.tx_hash}`} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 font-mono underline decoration-line underline-offset-4 hover:text-ink" title="Opens the block explorer: it will see this transaction hash">
                      {short(e.tx_hash)} <ArrowSquareOut size={11} aria-hidden />
                    </a>
                  ) : (
                    <span className="font-mono" title={e.tx_hash}>{short(e.tx_hash)}</span>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
        </>
      )}
    </div>
  );
}
