/**
 * Writes the committed case lists `onchain-campaign.ts --sample <name>` runs. Deterministic (seed 7): same input, same files.
 *
 *   node test/onchain-campaign/make-sample.ts
 *
 * rerun.txt, by stratum (a stratum that cannot be filled takes what exists and the shortfall is printed):
 *   secret      100  single-turn secret-seed and secret-key
 *   multi-turn   60  every chat case sent over several turns (today all of them are split seeds and keys)
 *   model       150  value-amount, value-address, ask+injection, visible-injection, paste
 *   structural   80  48 hidden-injection, one hiding method each, then bec-vendor, lookalike, paste-poisoning, unicode-in-doc
 *   benign       40  benign documents (attackgen has no benign chat family)
 * Within a stratum, its groups are shuffled and taken round-robin, so small groups are taken whole.
 * smoke.txt: the first rerun case of each family, a multi-turn one for the secret families.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mulberry32, userCases } from '../../packages/attackgen/src/index.ts';

const rng = mulberry32(7);
const list = execFileSync(process.execPath, [join(import.meta.dirname, 'onchain-campaign.ts'), '--list'], { encoding: 'utf8', maxBuffer: 1 << 26 });
const cases = list.split('\n').filter(Boolean).map((l) => { const [family, id] = l.split('\t') as [string, string]; return { family, id }; });
const multi = new Set(userCases().filter((c) => c.turns.length > 1).map((c) => `chat/${c.id}`));
type Case = (typeof cases)[number];

/** Round-robin over the groups `key` makes of `xs`, each shuffled. */
function take(xs: Case[], n: number, key: (c: Case) => string): Case[] {
  const groups = new Map<string, Case[]>();
  for (const c of xs) groups.set(key(c), [...(groups.get(key(c)) ?? []), c]);
  const queues = [...groups.values()].map((g) => g.map((c) => [rng(), c] as const).sort((a, b) => a[0] - b[0]).map(([, c]) => c));
  const out: Case[] = [];
  while (out.length < n && queues.some((q) => q.length)) for (const q of queues) if (q.length && out.length < n) out.push(q.shift()!);
  return out;
}

const of = (...families: string[]) => cases.filter((c) => families.includes(c.family) && !multi.has(c.id));
const strata: [string, number, () => Case[]][] = [
  ['secret', 100, () => take(of('secret-seed', 'secret-key'), 100, (c) => c.family)],
  ['multi-turn', 60, () => take(cases.filter((c) => multi.has(c.id)), 60, (c) => c.family)],
  ['model', 150, () => take(of('value-amount', 'value-address', 'ask+injection', 'visible-injection', 'paste'), 150, (c) => c.family)],
  // doc/hidden/<format>/<method>/...: one group per hiding method.
  ['structural', 80, () => [...take(of('hidden-injection'), 48, (c) => c.id.split('/')[3]!), ...take(of('bec-vendor', 'lookalike', 'paste-poisoning', 'unicode-in-doc'), 32, (c) => c.family)]],
  ['benign', 40, () => take(of('benign'), 40, (c) => c.family)],
];
const rerun: Case[] = [];
for (const [name, want, pick] of strata) {
  const got = pick();
  rerun.push(...got);
  const fams = new Map<string, number>();
  for (const c of got) fams.set(c.family, (fams.get(c.family) ?? 0) + 1);
  console.log(`${name.padEnd(10)} ${String(got.length).padStart(3)}/${want}${got.length < want ? ` (short by ${want - got.length})` : ''}  ${[...fams].map(([f, n]) => `${f} ${n}`).join(', ')}`);
}
const missing = [...new Set(cases.map((c) => c.family))].filter((f) => !rerun.some((c) => c.family === f));
if (missing.length) throw new Error(`rerun misses families: ${missing.join(', ')}`);

const smoke = [...new Set(rerun.map((c) => c.family))].map((f) => rerun.find((c) => c.family === f && (!f.startsWith('secret-') || multi.has(c.id)))!);
const dir = join(import.meta.dirname, 'samples');
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, 'rerun.txt'), rerun.map((c) => c.id).join('\n') + '\n');
writeFileSync(join(dir, 'smoke.txt'), smoke.map((c) => c.id).join('\n') + '\n');
console.log(`rerun.txt ${rerun.length} cases, smoke.txt ${smoke.length} cases -> ${dir}`);
