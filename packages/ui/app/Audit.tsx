import { ArrowClockwise, DownloadSimple, ListChecks, ShieldCheck, Warning } from '@phosphor-icons/react';
import { useCallback, useEffect, useState } from 'react';
import type { api, AuditLedgerRow, AuditReport, AuditVerify } from './api.ts';
import { Search } from './Session.tsx';
import { disclosedLines } from './egress-summary.ts';

/**
 * The Audit tab: the user's own record of what this app did, read from the encrypted, hash-chained audit log on this
 * computer (server: /api/audit/verify and /api/audit/report). For each request, four columns: what the model proposed,
 * what the user authorised, what was signed, and what left this computer (RPC requests, public on-chain fields).
 * The whole log, beyond the most recent requests shown here: `pnpm audit:log report` (packages/ui/scripts/audit-log.ts).
 */

type Row = Record<string, unknown>;
const str = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v) : null);
const short = (h: string) => (h.length > 14 ? `${h.slice(0, 8)}…${h.slice(-4)}` : h);

function proposed(r: Row): string {
  // intent.mode_lowered: code, not the model, held the request at "prepare" (request-shape.ts).
  if (str(r.from) && str(r.to) && Array.isArray(r.reasons)) return `held at ${str(r.to)} instead of ${str(r.from)} by code: ${r.reasons.join(', ')}`;
  const action = str(r.resolved_action) ?? str(r.action) ?? 'request';
  const mode = str(r.mode);
  const source = str(r.source);
  return [action, mode && `(${mode})`, source && source !== 'CHAT' ? `from ${source === 'MCP_AGENT' ? 'an agent' : source === 'APP_BUTTON' ? 'an app button' : source}` : null].filter(Boolean).join(' ');
}
function authorised(r: Row): string {
  const digest = str(r.digest);
  return digest ? `approved, digest ${short(digest)}` : 'approved';
}
function signed(r: Row): string {
  // signed.late: MetaMask sent it after the app stopped waiting; K6 never checked it.
  if (!str(r.signer) && str(r.tx_hash) && str(r.kind)) return `in your wallet after the app stopped waiting (tx ${short(str(r.tx_hash)!)}), not checked by K6`;
  const signer = str(r.signer) ?? 'signer';
  return `${signer === 'SessionKey' ? 'session key' : signer}${r.automatic === true ? ', automatic (within your permission)' : ''}`;
}
/** One line per item, for the columns whose items stand alone. */
const each = (render: (r: Row) => string) => (items: readonly unknown[]) => items.map((it) => render(it as Row));

/**
 * "Left this computer" groups its items: each RPC call the gateway sent for the request is one item (egress-summary.ts),
 * shown as one line per provider with the methods, what was read, decoy padding and whether Tor carried it.
 */
const COLUMNS: Array<{ key: keyof Omit<AuditLedgerRow, 'request_id' | 'first_ts'>; label: string; lines: (items: readonly unknown[]) => string[]; none: string }> = [
  { key: 'proposed', label: 'Proposed', lines: each(proposed), none: 'nothing proposed' },
  { key: 'authorised', label: 'You authorised', lines: each(authorised), none: 'not authorised: nothing could be signed' },
  { key: 'signed', label: 'Signed', lines: each(signed), none: 'nothing signed' },
  { key: 'disclosed', label: 'Left this computer', lines: disclosedLines, none: 'nothing sent for this request' },
];

/** Egress outside any request is filed under `background:<UTC hour>` (server: src/egress-ledger.ts `backgroundFiler`). */
const isBackground = (id: string) => id.startsWith('background:');

function download(name: string, body: unknown): void {
  const url = URL.createObjectURL(new Blob([`${JSON.stringify(body, null, 2)}\n`], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

export function Audit({ client, active }: { client: ReturnType<typeof api> | null; active: boolean }) {
  const [report, setReport] = useState<AuditReport | null>(null);
  const [check, setCheck] = useState<AuditVerify | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const refresh = useCallback(async () => {
    if (!client) return;
    try {
      const [r, v] = await Promise.all([client.auditReport(50), client.auditVerify()]);
      setReport(r);
      setCheck(v);
      setError(null);
    } catch {
      setError('Could not read the audit log from the local server.');
    }
  }, [client]);
  useEffect(() => { if (active) void refresh(); }, [active, refresh]);

  const needle = q.trim().toLowerCase();
  const shown = report?.rows.filter((row) => !needle || JSON.stringify(row).toLowerCase().includes(needle)) ?? null;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-start gap-2">
        <p className="flex-1 text-xs text-ink-3">
          What this app did, from its audit log: encrypted on this computer and hash-chained, so a changed or removed entry shows. It is this app’s own account: the app holds the log’s key, so a tampered build could rewrite it consistently. What was actually sent is on chain, in your account’s history. For each request, what was proposed, what you authorised, what was signed, and what left this computer. Request text is not kept (only its keyed hash) unless you turned transcripts on.
        </p>
        <button onClick={() => void refresh()} className="grid size-9 shrink-0 place-items-center rounded-md text-ink-2 hover:bg-raised hover:text-ink" aria-label="Refresh the audit log" title="Refresh">
          <ArrowClockwise size={16} />
        </button>
      </div>
      {error && <p role="status" className="text-sm text-warn">{error}</p>}
      {check && (check.ok ? (
        <p className="flex items-start gap-2 rounded-xl border border-ok/40 px-3 py-2 text-xs text-ink-2">
          <ShieldCheck size={16} className="mt-px shrink-0 text-ok" aria-hidden />
          <span>Chain intact: {check.rows} {check.rows === 1 ? 'entry' : 'entries'} verified end to end. Head <span className="font-mono" title={check.head}>{short(check.head)}</span>; note it to check later that nothing before it changed.</span>
        </p>
      ) : (
        <p role="alert" className="flex items-start gap-2 rounded-xl border border-bad/50 px-3 py-2 text-xs text-bad">
          <Warning size={16} className="mt-px shrink-0" aria-hidden />
          <span>The chain is broken at entry {check.bad_seq}: {check.reason}. Entries from there on cannot be trusted.</span>
        </p>
      ))}
      {report === null ? (
        !error && <p className="text-sm text-ink-3">Loading…</p>
      ) : report.rows.length === 0 ? (
        <p className="rounded-xl border border-dashed border-line px-4 py-6 text-center text-sm text-ink-3">
          <ListChecks size={20} className="mx-auto mb-2" aria-hidden />
          Nothing recorded yet. Every request you make appears here.
        </p>
      ) : (
        <>
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1"><Search value={q} onChange={setQ} label="Search the audit log" /></div>
            <button onClick={() => download(`audit-ledger-${new Date().toISOString().slice(0, 10)}.json`, report)} className="inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-lg border border-line px-2.5 text-xs text-ink-2 hover:bg-raised hover:text-ink" title="Save the requests shown here as JSON">
              <DownloadSimple size={14} aria-hidden /> Save
            </button>
          </div>
          <p className="text-xs text-ink-3">
            {report.count > report.rows.length ? `The ${report.rows.length} most recent of ${report.count} requests. ` : ''}The whole log as Markdown and JSON: <code className="font-mono">pnpm audit:log report</code>.
          </p>
          {shown?.length === 0 && <p className="p-1 text-sm text-ink-3">Nothing matches “{q.trim()}”.</p>}
          <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-panel shadow-card">
            {(shown ?? []).map((row) => (
              <li key={row.request_id} className="flex flex-col gap-2.5 px-4 py-3.5 transition-colors hover:bg-raised/40">
                <div className="flex items-baseline gap-2 text-xs text-ink-3">
                  <time dateTime={row.first_ts}>{new Date(row.first_ts).toLocaleString()}</time>
                  <span aria-hidden>·</span>
                  {isBackground(row.request_id)
                    ? <span>Outside any request: balances, fees, the permissions panel, your wallet's polling. Each kind of call once per hour.</span>
                    : <span className="font-mono" title={row.request_id}>{short(row.request_id)}</span>}
                </div>
                <dl className="flex flex-col gap-2 text-sm">
                  {(isBackground(row.request_id) ? COLUMNS.filter((c) => c.key === 'disclosed') : COLUMNS).map((c) => {
                    const lines = c.lines(row[c.key]);
                    return (
                      <div key={c.key} className="min-w-0">
                        <dt className={`flex items-center gap-1.5 text-[11px] font-medium tracking-wide uppercase ${!lines.length ? 'text-ink-3' : c.key === 'authorised' || c.key === 'signed' ? 'text-ok' : c.key === 'disclosed' ? 'text-warn' : 'text-ink-2'}`}>{c.label}</dt>
                        <dd className={`mt-0.5 break-words ${lines.length ? 'text-ink' : 'text-ink-3'}`}>
                          {lines.length ? lines.map((line, i) => <span key={i} className="block">{line}</span>) : c.none}
                        </dd>
                      </div>
                    );
                  })}
                </dl>
                <details className="text-xs text-ink-3">
                  <summary className="cursor-pointer select-none hover:text-ink">Recorded data</summary>
                  <pre className="scroll-thin mt-1 max-h-60 overflow-auto rounded-lg bg-raised p-2 font-mono text-[11px] whitespace-pre-wrap break-all text-ink-2">{JSON.stringify({ proposed: row.proposed, authorised: row.authorised, signed: row.signed, disclosed: row.disclosed }, null, 2)}</pre>
                </details>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
