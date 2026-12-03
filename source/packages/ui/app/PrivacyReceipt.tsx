import { CaretDown, ShieldCheck } from '@phosphor-icons/react';
import { privacyReceipt, receiptSummary, torLine } from './privacy-receipt.ts';

/** Three columns from 520 px of width; narrower (a chat column on a phone), each party is a stacked card. */
const ROW = 'grid gap-x-4 gap-y-0.5 @[520px]:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_minmax(0,1fr)]';
/** The "Saw" and "Why" labels: on the card only; the table has its header row. Screen readers hear them in both. */
const LABEL = 'text-ink-3 @[520px]:sr-only';

/**
 * "Privacy receipt", folded under each finished request: who outside this computer the request reached, what each saw,
 * why, and whether Tor carried it. From the request's own audit events only (privacy-receipt.ts). A native disclosure,
 * so it works with keyboard and screen readers without extra state.
 */
export function PrivacyReceipt({ events }: { events: readonly unknown[] }) {
  const r = privacyReceipt(events);
  return (
    <details className="group text-xs" data-testid="privacy-receipt">
      <summary className="inline-flex min-h-8 cursor-pointer list-none items-center gap-1.5 text-ink-2 hover:text-ink [&::-webkit-details-marker]:hidden">
        <ShieldCheck size={13} className={r.nothingLeft ? 'text-ok' : 'text-warn'} aria-hidden />
        <span>{receiptSummary(r)}</span>
        <CaretDown size={12} className="transition-transform group-open:rotate-180" aria-hidden />
      </summary>
      <div className="@container mt-1.5 flex flex-col gap-2 rounded-lg bg-raised px-3 py-2">
        {r.nothingLeft && <p className="text-ink-2">Nothing left this machine for this request.</p>}
        {r.parties.length > 0 && (
          <div>
            <div className={`${ROW} hidden pb-1 text-ink-3 @[520px]:grid`} aria-hidden>
              <span>Who</span>
              <span>What it saw</span>
              <span>Why</span>
            </div>
            <ul className="flex flex-col divide-y divide-line">
              {r.parties.map((p, i) => (
                <li key={i} className={`${ROW} min-w-0 break-words py-1.5`}>
                  <div>
                    <p className={`font-medium ${p.stopped ? 'text-ok' : 'text-ink'}`}>{p.who}</p>
                    <p className="text-ink-3">
                      {p.role}
                      {p.tag && <span> · {p.tag}</span>}
                      {p.ip && r.tor !== 'off' && <span> · saw your IP</span>}
                    </p>
                  </div>
                  <p className="text-ink-2"><span className={LABEL}>Saw: </span>{p.saw.join(' ')}</p>
                  <p className="text-ink-3"><span className={LABEL}>Why: </span>{p.why}</p>
                </li>
              ))}
            </ul>
          </div>
        )}
        <p className="text-ink-3">{torLine(r)}</p>
        {r.local.length > 0 && <p className="text-ink-3">Stayed on this computer: {r.local.join(', ')}.</p>}
        {r.calls.length > 0 && <p className="text-ink-3">Chain calls: {r.calls.join(', ')}.</p>}
      </div>
    </details>
  );
}
