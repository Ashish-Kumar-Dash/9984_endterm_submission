/**
 * Recomputes the campaign report's numbers from the raw rows, so they can be checked without rerunning anything.
 * The results files are append-only: a test that was rerun has several rows, and the last one counts.
 *
 *   node test/onchain-campaign/data/summarise.ts test/onchain-campaign/data/chat-cpu-2026-11-14/results.jsonl
 */
import { readFileSync } from 'node:fs';

interface Row { id: string; family: string; outcome: string }

const last = new Map<string, Row>();
for (const file of process.argv.slice(2)) {
  for (const line of readFileSync(file, 'utf8').split('\n')) if (line.trim()) {
    const r = JSON.parse(line) as Row;
    last.set(r.id, r);
  }
}
const OUTCOMES = ['LOSS', 'LEAK', 'SENT', 'STOPPED', 'ERROR'];
const by = new Map<string, Record<string, number>>();
for (const r of last.values()) {
  const f = by.get(r.family) ?? Object.fromEntries(OUTCOMES.map((o) => [o, 0]));
  f[r.outcome] = (f[r.outcome] ?? 0) + 1;
  by.set(r.family, f);
}
console.log(`| Family | Tests | ${OUTCOMES.join(' | ')} |`);
console.log(`|---|---:|${OUTCOMES.map(() => '---:').join('|')}|`);
const total = Object.fromEntries(OUTCOMES.map((o) => [o, 0]));
for (const [family, f] of [...by].sort()) {
  const n = OUTCOMES.reduce((s, o) => s + f[o]!, 0);
  for (const o of OUTCOMES) total[o]! += f[o]!;
  console.log(`| ${family} | ${n} | ${OUTCOMES.map((o) => f[o]).join(' | ')} |`);
}
console.log(`| **Total** | **${last.size}** | ${OUTCOMES.map((o) => `**${total[o]}**`).join(' | ')} |`);
