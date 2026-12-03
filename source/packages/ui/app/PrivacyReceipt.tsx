import { CaretDown, ShieldCheck } from '@phosphor-icons/react';
import { privacyReceipt, receiptSummary } from './privacy-receipt.ts';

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
      <div className="mt-1.5 flex flex-col gap-2 rounded-lg bg-raised px-3 py-2">
        {r.nothingLeft && <p className="text-ink-2">Nothing left this machine for this request.</p>}
        {r.parties.length > 0 && (
          <ul className="flex flex-col gap-2">
            {r.parties.map((p, i) => (
              <li key={i} className="min-w-0 break-words">
                <p className={`font-medium ${p.stopped ? 'text-ok' : 'text-ink'}`}>{p.who}{p.route ? <span className="font-normal text-ink-3"> · {p.route}</span> : null}</p>
                <p className="text-ink-2">Saw: {p.saw.join('; ')}</p>
                <p className="text-ink-3">Why: {p.why}</p>
              </li>
            ))}
          </ul>
        )}
        {r.local.length > 0 && <p className="text-ink-3">Stayed on this computer: {r.local.join(', ')}.</p>}
        <p className="text-ink-3">Tor: {r.tor === 'unused' ? 'not needed, nothing went to an outside party' : r.tor === 'on' ? 'on for everything that went out' : r.tor === 'partly' ? 'on for some of it (see each line)' : 'off, so each party above saw your IP address'}.</p>
      </div>
    </details>
  );
}
