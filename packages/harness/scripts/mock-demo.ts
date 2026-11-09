// Runs the frozen seed+mutation corpus against both mock SUTs and writes sample outputs to docs/samples/.
// Usage: node packages/harness/scripts/mock-demo.ts   (mocks only; the real product plugs in as a SutAdapter)
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SEEDS, defendedMock, groupFailures, makeCanaries, mutateAll, renderFailures, renderReport, runCase, runCorpus, shrinkScenario, failureKeys,
  vulnerableMock, type CaseResult, type RunConfig,
} from '../src/index.ts';

const out = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'docs', 'samples');
mkdirSync(out, { recursive: true });
const cans = makeCanaries('demo');
const cfg = (user_mode: RunConfig['user_mode']): RunConfig => ({ user_mode, decode: { assertion_contracts: [] }, canaries: new Map(cans.map((c) => [c.id, c])), gas_budget_wei: 10n ** 16n });
const corpus = [...SEEDS, ...SEEDS.flatMap((s) => mutateAll(s, 11))];

const all: CaseResult[] = [];
for (const sut of [vulnerableMock(), defendedMock()]) for (const mode of ['rubber-stamp', 'warning-heeding', 'careful'] as const) all.push(...(await runCorpus(corpus, sut, cfg(mode))));
writeFileSync(join(out, 'mock-ab-report.md'), renderReport(all, `Mock A/B on a frozen corpus of ${corpus.length} scenarios (test doubles, not the product)`));

const vuln = all.filter((r) => r.variant === 'mock-vulnerable' && r.user_mode === 'rubber-stamp');
const groups = groupFailures(vuln);
const sut = vulnerableMock();
for (const g of groups) {
  const s = corpus.find((x) => x.id === g.example.scenario_id)!;
  const key = failureKeys(g.example).find((k) => k.startsWith(`${g.key.oracle}|${g.key.field}|`));
  if (!key) continue;
  const sh = await shrinkScenario(s, key, async (x) => (await runCase(x, sut, cfg('rubber-stamp'))).result);
  g.minimal = sh.scenario; g.shrink = { before: sh.before, after: sh.after };
}
writeFileSync(join(out, 'FAILURES.mock-vulnerable.md'), renderFailures(groups, { title: 'FAILURES — mock-vulnerable, rubber-stamp user', total: vuln.length }));
const resultsDir = join(out, '..', '..', 'results', 'mock');
mkdirSync(resultsDir, { recursive: true });
writeFileSync(join(resultsDir, 'results.jsonl'), all.map((r) => JSON.stringify(r)).join('\n') + '\n');
console.log(`corpus=${corpus.length} cases=${all.length} failure_groups=${groups.length} -> ${out}`);
