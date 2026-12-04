import { independenceSummary, type Hosting, type IndependenceRow } from './independence.ts';

const BADGE: Record<Hosting, [string, string]> = {
  SELF: ['On this computer', 'border-ok/40 bg-ok/10 text-ok'],
  PARTLY: ['Partly outside', 'border-warn/40 bg-warn/10 text-warn'],
  OTHERS: ['Outside service', 'border-bad/40 bg-bad/10 text-bad'],
  OFF: ['Not running', 'border-line bg-raised text-ink-2'],
};

/** The rows of the independence check (independence.ts). Unknown values render as text, never as a crash. */
export function IndependenceList({ rows }: { rows: readonly IndependenceRow[] }) {
  return (
    <div className="flex flex-col gap-3 text-sm" data-testid="independence">
      <p className="text-ink-2">{independenceSummary(rows)}</p>
      <ul className="flex flex-col gap-3">
        {rows.map((r) => {
          const [label, tone] = BADGE[r.hosting] ?? [String(r.hosting), BADGE.OFF[1]];
          return (
            <li key={r.part} className="rounded-xl border border-line p-3">
              <div className="flex flex-wrap items-center gap-2">
                <p className="font-medium text-ink">{r.title}</p>
                <span className={`rounded-full border px-2 py-0.5 text-xs ${tone}`}>{label}</span>
              </div>
              <p className="mt-1 text-ink-2">{r.now}</p>
              {r.remove && <p className="mt-1 text-xs text-ink-3"><span className="font-medium text-ink-2">To remove it: </span>{r.remove}</p>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
