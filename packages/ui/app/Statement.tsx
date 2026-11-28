import { DownloadSimple, FileCsv, Printer, X } from '@phosphor-icons/react';
import { motion } from 'motion/react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { HistoryEntry, HistoryStatus } from './api.ts';
import { statementCsv, statementPdf } from './statement-files.ts';

/**
 * An account statement from the History list, like a bank's: a period (one month or all), a summary, then every
 * transaction grouped by month and day. Previewed here, then saved as a PDF or a CSV (statement-files.ts), or printed. Built only from what History already holds on this computer; nothing is looked up.
 */

export const STATUS_LABEL: Record<HistoryStatus, string> = { CONFIRMED: 'Confirmed', UNVERIFIED: 'Mined, not checked', PENDING: 'Pending', FAILED: 'Failed' };
const VERB: Record<string, string> = { TRANSFER_NATIVE: 'Sent', TRANSFER_ERC20: 'Sent', APPROVE: 'Approved', REVOKE_APPROVAL: 'Revoked' };

export interface StatementInput {
  entries: readonly HistoryEntry[];
  account: string | null;
  network: string | null;
  /** 'all' or a month as YYYY-MM (local time). */
  period: string;
  now: Date;
}

const monthKey = (iso: string) => {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};
const monthLabel = (key: string) => {
  const [y, m] = key.split('-').map(Number);
  return new Date(y!, m! - 1, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
};
const dayLabel = (iso: string) => new Date(iso).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
export const timeLabel = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const short = (a: string) => `${a.slice(0, 8)}…${a.slice(-6)}`;

/** Months that have entries, newest first. */
export const monthsOf = (entries: readonly HistoryEntry[]): string[] => [...new Set(entries.map((e) => monthKey(e.created_at)))].sort().reverse();

export function describeEntry(e: HistoryEntry): string {
  const verb = VERB[e.action] ?? e.action;
  const who = e.counterparty_label ?? short(e.counterparty);
  return `${verb} ${e.amount_display} ${e.action.startsWith('TRANSFER') ? 'to' : 'for'} ${who}`.replace(/\s+/g, ' ').trim();
}

/** Outgoing amounts per token for sent payments that landed, from "25 USDC"-style amounts. */
export function totalsSent(entries: readonly HistoryEntry[]): Array<[string, number]> {
  const sums = new Map<string, number>();
  for (const e of entries) {
    if (!e.action.startsWith('TRANSFER') || e.status === 'FAILED' || e.status === 'PENDING') continue;
    const m = /^([\d.,]+)\s+(\S+)$/.exec(e.amount_display.trim());
    if (!m) continue;
    const n = Number(m[1]!.replace(/,/g, ''));
    if (Number.isFinite(n)) sums.set(m[2]!, (sums.get(m[2]!) ?? 0) + n);
  }
  return [...sums.entries()];
}

export interface StatementData {
  title: string;
  periodLabel: string;
  account: string | null;
  network: string | null;
  generated: string;
  count: number;
  byStatus: Array<[string, number]>;
  totals: Array<[string, number]>;
  months: Array<{ label: string; days: Array<{ label: string; rows: HistoryEntry[] }> }>;
}

export function buildStatement({ entries, account, network, period, now }: StatementInput): StatementData {
  const chosen = entries.filter((e) => period === 'all' || monthKey(e.created_at) === period).slice().sort((a, b) => a.created_at.localeCompare(b.created_at));
  const months: StatementData['months'] = [];
  for (const e of chosen) {
    const mLabel = monthLabel(monthKey(e.created_at));
    let m = months.at(-1);
    if (!m || m.label !== mLabel) months.push((m = { label: mLabel, days: [] }));
    const dLabel = dayLabel(e.created_at);
    let d = m.days.at(-1);
    if (!d || d.label !== dLabel) m.days.push((d = { label: dLabel, rows: [] }));
    d.rows.push(e);
  }
  const byStatus = (Object.keys(STATUS_LABEL) as HistoryStatus[]).map((s) => [STATUS_LABEL[s], chosen.filter((e) => e.status === s).length] as [string, number]).filter(([, n]) => n > 0);
  return {
    title: 'Account statement',
    periodLabel: period === 'all' ? 'All transactions' : monthLabel(period),
    account,
    network,
    generated: now.toLocaleString(),
    count: chosen.length,
    byStatus,
    totals: totalsSent(chosen),
    months,
  };
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const fmt = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 8 });
const STATUS_COLOUR: Record<string, string> = { Confirmed: '#137548', 'Mined, not checked': '#8c5600', Pending: '#45473a', Failed: '#bf2533' };

/** The statement as one self-contained HTML document. Every value is escaped: contact names are user text. */
export function statementHtml(d: StatementData): string {
  const rows = d.months.map((m) => `
  <h2>${esc(m.label)}</h2>
  ${m.days.map((day) => `
  <h3>${esc(day.label)}</h3>
  <table>
    ${day.rows.map((e) => `<tr>
      <td class="t">${esc(timeLabel(e.created_at))}</td>
      <td>${esc(describeEntry(e))}<div class="h">${esc(e.tx_hash)}</div></td>
      <td class="s" style="color:${STATUS_COLOUR[STATUS_LABEL[e.status]] ?? '#45473a'}">${esc(STATUS_LABEL[e.status])}</td>
    </tr>`).join('')}
  </table>`).join('')}`).join('');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(d.title)} - ${esc(d.periodLabel)}</title>
<style>
  body { font: 14px/1.5 system-ui, -apple-system, Segoe UI, sans-serif; color: #0d2419; background: #fffff0; margin: 0; }
  main { max-width: 760px; margin: 32px auto; padding: 32px 40px; background: #fff; border: 1px solid #e4e2c9; border-radius: 12px; }
  header { display: flex; justify-content: space-between; gap: 24px; border-bottom: 2px solid #0d2419; padding-bottom: 16px; }
  h1 { font-size: 24px; margin: 0; letter-spacing: -0.02em; }
  .meta { color: #5f6055; font-size: 12px; }
  .mono, .h { font-family: ui-monospace, Consolas, monospace; }
  .sum { display: flex; flex-wrap: wrap; gap: 24px; margin: 20px 0; padding: 14px 16px; background: #f3f2df; border-radius: 8px; }
  .sum b { display: block; font-size: 18px; }
  h2 { font-size: 16px; margin: 28px 0 4px; padding-bottom: 4px; border-bottom: 1px solid #e4e2c9; }
  h3 { font-size: 12px; color: #5f6055; margin: 14px 0 4px; text-transform: uppercase; letter-spacing: 0.08em; }
  table { width: 100%; border-collapse: collapse; }
  td { padding: 6px 0; vertical-align: top; border-bottom: 1px dashed #e4e2c9; }
  td.t { width: 64px; color: #5f6055; }
  td.s { width: 140px; text-align: right; font-weight: 600; font-size: 12px; }
  .h { color: #5f6055; font-size: 11px; word-break: break-all; }
  footer { margin-top: 28px; color: #5f6055; font-size: 11px; }
  @media print { body { background: #fff; } main { border: 0; margin: 0; padding: 0; } }
</style></head>
<body><main>
  <header>
    <div><h1>${esc(d.title)}</h1><div class="meta">${esc(d.periodLabel)}</div></div>
    <div class="meta" style="text-align:right">
      ${d.account ? `<div class="mono">${esc(d.account)}</div>` : ''}
      ${d.network ? `<div>${esc(d.network)}</div>` : ''}
      <div>Generated ${esc(d.generated)}</div>
    </div>
  </header>
  <div class="sum">
    <div><span class="meta">Transactions</span><b>${d.count}</b></div>
    ${d.byStatus.map(([k, n]) => `<div><span class="meta">${esc(k)}</span><b style="color:${STATUS_COLOUR[k] ?? '#0d2419'}">${n}</b></div>`).join('')}
    ${d.totals.map(([sym, n]) => `<div><span class="meta">Sent in ${esc(sym)}</span><b class="mono">${esc(fmt(n))}</b></div>`).join('')}
  </div>
  ${d.count ? rows : '<p class="meta">No transactions in this period.</p>'}
  <footer>From this app's encrypted history on this computer. Amounts are as shown on the confirmation screen; network fees are not included.</footer>
</main></body></html>
`;
}

const TONE: Record<HistoryStatus, string> = { CONFIRMED: 'text-ok', UNVERIFIED: 'text-warn', PENDING: 'text-ink-2', FAILED: 'text-bad' };

/** The preview dialog: pick a period, read the statement, then download it or print it. */
export function StatementPreview({ entries, account, network, onClose }: { entries: readonly HistoryEntry[]; account: string | null; network: string | null; onClose: () => void }) {
  const titleId = useId();
  const closeRef = useRef<HTMLButtonElement>(null);
  const months = useMemo(() => monthsOf(entries), [entries]);
  const [period, setPeriod] = useState<string>(months[0] ?? 'all');
  const data = useMemo(() => buildStatement({ entries, account, network, period, now: new Date() }), [entries, account, network, period]);
  const closeFn = useRef(onClose);
  closeFn.current = onClose;
  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') closeFn.current(); };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, []);

  const fileName = `statement-${period === 'all' ? 'all' : period}${account ? `-${account.slice(0, 8)}` : ''}`;
  const save = (blob: Blob, name: string) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  };
  const downloadPdf = () => save(new Blob([statementPdf(data) as BlobPart], { type: 'application/pdf' }), `${fileName}.pdf`);
  const downloadCsv = () => save(new Blob([statementCsv(data)], { type: 'text/csv;charset=utf-8' }), `${fileName}.csv`);
  // Prints the same document from a hidden frame, so "Save as PDF" in the print dialog gives a PDF statement.
  const print = () => {
    const frame = document.createElement('iframe');
    frame.style.cssText = 'position:fixed;width:0;height:0;border:0;opacity:0';
    frame.srcdoc = statementHtml(data);
    frame.onload = () => { frame.contentWindow?.print(); setTimeout(() => frame.remove(), 60_000); };
    document.body.appendChild(frame);
  };

  return (
    <div className="fixed inset-0 z-50 grid place-items-center [perspective:1600px] sm:p-6" role="presentation">
      <div className="absolute inset-0 bg-black/55 backdrop-blur-[3px]" onClick={onClose} aria-hidden />
      <motion.div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        initial={{ opacity: 0, rotateX: 14, y: 28, scale: 0.97 }}
        animate={{ opacity: 1, rotateX: 0, y: 0, scale: 1 }}
        transition={{ type: 'spring', stiffness: 190, damping: 24 }}
        className="relative flex h-[100dvh] w-full max-w-[860px] flex-col overflow-hidden bg-bg shadow-2xl sm:h-[min(880px,calc(100dvh-48px))] sm:rounded-2xl sm:ring-1 sm:ring-line"
      >
        <div className="flex shrink-0 flex-wrap items-center gap-3 border-b border-line bg-panel px-4 py-3 sm:px-6">
          <h2 id={titleId} className="text-base font-semibold">Statement preview</h2>
          <label className="ml-auto flex items-center gap-2 text-xs text-ink-2">
            Period
            <select value={period} onChange={(e) => setPeriod(e.target.value)} className="min-h-9 rounded-lg border border-line bg-panel px-2 text-sm text-ink">
              {months.map((m) => <option key={m} value={m}>{monthLabel(m)}</option>)}
              <option value="all">All transactions</option>
            </select>
          </label>
          <button ref={closeRef} onClick={onClose} className="grid size-10 place-items-center rounded-lg text-ink-2 hover:bg-raised hover:text-ink" aria-label="Close the statement">
            <X size={18} />
          </button>
        </div>

        <div className="scroll-thin min-h-0 flex-1 overflow-y-auto p-3 sm:p-6">
          <article className="mx-auto max-w-[720px] rounded-xl border border-line bg-panel p-5 shadow-card sm:p-8">
            <header className="flex flex-wrap justify-between gap-4 border-b-2 border-ink pb-4">
              <div>
                <h3 className="text-2xl font-semibold tracking-[-0.02em]">{data.title}</h3>
                <p className="text-xs text-ink-3">{data.periodLabel}</p>
              </div>
              <div className="text-right text-xs text-ink-3">
                {account && <p className="font-mono break-all text-ink-2">{account}</p>}
                {network && <p>{network}</p>}
                <p>Generated {data.generated}</p>
              </div>
            </header>
            <dl className="my-5 flex flex-wrap gap-x-8 gap-y-3 rounded-lg bg-raised px-4 py-3">
              <div><dt className="text-xs text-ink-3">Transactions</dt><dd className="text-lg font-semibold">{data.count}</dd></div>
              {data.byStatus.map(([k, n]) => (
                <div key={k}><dt className="text-xs text-ink-3">{k}</dt><dd className={`text-lg font-semibold ${k === 'Confirmed' ? 'text-ok' : k === 'Failed' ? 'text-bad' : k === 'Pending' ? 'text-ink-2' : 'text-warn'}`}>{n}</dd></div>
              ))}
              {data.totals.map(([sym, n]) => (
                <div key={sym}><dt className="text-xs text-ink-3">Sent in {sym}</dt><dd className="font-mono text-lg font-semibold">{fmt(n)}</dd></div>
              ))}
            </dl>
            {data.count === 0 && <p className="text-sm text-ink-3">No transactions in this period.</p>}
            {data.months.map((m) => (
              <section key={m.label} className="mt-6">
                <h4 className="border-b border-line pb-1 text-base font-semibold">{m.label}</h4>
                {m.days.map((day) => (
                  <div key={day.label} className="mt-3">
                    <p className="font-mono text-[11px] tracking-[0.1em] text-ink-3 uppercase">{day.label}</p>
                    <ul className="mt-1 divide-y divide-dashed divide-line">
                      {day.rows.map((e) => (
                        <li key={e.request_id} className="grid grid-cols-[56px_minmax(0,1fr)_auto] gap-3 py-2 text-sm">
                          <span className="text-ink-3 tabular-nums">{timeLabel(e.created_at)}</span>
                          <span className="min-w-0">
                            <span className="block text-ink">{describeEntry(e)}</span>
                            <span className="block truncate font-mono text-[11px] text-ink-3" title={e.tx_hash}>{e.tx_hash}</span>
                          </span>
                          <span className={`text-xs font-semibold ${TONE[e.status]}`}>{STATUS_LABEL[e.status]}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </section>
            ))}
            <p className="mt-8 text-[11px] text-ink-3">From this app's encrypted history on this computer. Amounts are as shown on the confirmation screen; network fees are not included.</p>
          </article>
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-line bg-panel px-4 py-3 sm:px-6">
          <p className="mr-auto hidden text-xs text-ink-3 sm:block">{fileName}.pdf</p>
          <button onClick={print} disabled={data.count === 0} className="inline-flex min-h-11 items-center gap-2 rounded-xl px-3 text-sm text-ink-2 hover:bg-raised hover:text-ink disabled:opacity-40" title="Print the statement">
            <Printer size={16} aria-hidden /> Print
          </button>
          <button onClick={downloadCsv} disabled={data.count === 0} className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-line px-4 text-sm text-ink hover:bg-raised disabled:opacity-40" title="For Excel, Sheets or Numbers">
            <FileCsv size={16} aria-hidden /> CSV
          </button>
          <button onClick={downloadPdf} disabled={data.count === 0} className="lift-flat inline-flex min-h-11 items-center gap-2 rounded-xl bg-accent px-5 text-sm font-medium text-on-accent shadow-card hover:opacity-90 disabled:opacity-40">
            <DownloadSimple size={16} weight="bold" aria-hidden /> Download PDF
          </button>
        </div>
      </motion.div>
    </div>
  );
}
