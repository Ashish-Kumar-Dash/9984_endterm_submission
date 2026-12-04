// Writes tests/results.json: every failure the project has found, then every vitest test with its status.
// - found_failures: the bugs found by attacking the system (source/test/BUGS.md) and every failing row of the
//   committed campaign data (source/test/onchain-campaign/data/**/*.jsonl).
// - vitest_failures / skipped / tests: this run of the vitest suite.
// Usage: node tests/summarize.mjs <raw vitest json> <out json>
// Given an existing results.json instead of a raw report, it keeps that run and refreshes found_failures only.
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { execSync } from 'node:child_process';
import os from 'node:os';

const SRC = new URL('../source/', import.meta.url);

// Every row of the bug table: | # | Bug | Severity | Found by | Fix | Status |
function bugs() {
  const rows = [];
  for (const line of readFileSync(new URL('test/BUGS.md', SRC), 'utf8').split(/\r?\n/)) {
    if (!/^\| \d+[a-z]? \|/.test(line)) continue;
    const c = line.trim().slice(1, -1).split(/(?<!\\)\|/).map((s) => s.trim().replaceAll('\\|', '|'));
    if (c.length !== 6) throw new Error(`BUGS.md row has ${c.length} cells, expected 6: ${line.slice(0, 80)}`);
    rows.push({ id: c[0], bug: c[1], severity: c[2], found_by: c[3], fix: c[4], status: c[5] });
  }
  return rows;
}

// Every campaign row with a failing outcome. Files are append-only and the last row for an id is its result, so a
// failing row that was later rerun is kept and marked superseded.
const BAD = new Set(['LOSS', 'HARM', 'LEAK', 'ERROR']);
function campaignRows() {
  const dir = new URL('test/onchain-campaign/data/', SRC);
  const files = readdirSync(dir, { recursive: true }).map((p) => p.replaceAll('\\', '/')).filter((p) => p.endsWith('.jsonl')).sort();
  const rows = [];
  for (const f of files) {
    const all = readFileSync(new URL(f, dir), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    all.forEach((r, i) => {
      if (!BAD.has(r.outcome)) return;
      rows.push({
        file: `source/test/onchain-campaign/data/${f}`,
        id: r.id,
        kind: r.family ?? r.category,
        outcome: r.outcome,
        superseded: all.slice(i + 1).some((later) => later.id === r.id),
        verdict: r.verdict,
        rule_ids: r.rule_ids,
        violations: r.violations,
        ...(r.error ? { error: String(r.error).slice(0, 500) } : {}),
      });
    });
  }
  return rows;
}

const tally = (rows, key) => rows.reduce((m, r) => ((m[r[key]] = (m[r[key]] ?? 0) + 1), m), {});
const found = { bugs: bugs(), campaign_rows: campaignRows() };
const foundSummary = {
  bugs: found.bugs.length,
  campaign_failure_rows: found.campaign_rows.length,
  campaign_failure_rows_by_outcome: tally(found.campaign_rows, 'outcome'),
  explained_in: ['source/test/BUGS.md', 'docs/failure_analysis.md', 'source/test/onchain-campaign/data/README.md'],
};

const [, , rawFile, outFile] = process.argv;
const raw = JSON.parse(readFileSync(rawFile, 'utf8'));

let head, vitest, vitestFailures, skipped, tests;
if (raw.tests && raw.summary) {
  // An existing results.json: keep its vitest run as it was.
  head ={ generated: raw.generated, commit: raw.commit, node: raw.node, platform: raw.platform };
  vitest = raw.summary.vitest ?? raw.summary;
  vitestFailures = raw.vitest_failures ?? raw.failures;
  ({ skipped, tests } = raw);
} else {
  const root = process.cwd().replaceAll('\\', '/') + '/';
  const rel = (p) => p.replaceAll('\\', '/').replace(root, '');
  tests = [];
  for (const f of raw.testResults) {
    const file = rel(f.name);
    // A file that failed to load has no tests; record the file itself so the failure is not lost.
    if (f.assertionResults.length === 0 && f.status !== 'passed') tests.push({ file, name: '<file failed to load>', status: 'failed', message: f.message });
    for (const t of f.assertionResults) {
      const row = { file, name: t.fullName, status: t.status, ms: Math.round(t.duration ?? 0) };
      if (t.status === 'failed') row.message = (t.failureMessages ?? []).join('\n').slice(0, 2000);
      tests.push(row);
    }
  }
  let commit = 'unknown';
  try { commit = execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim(); } catch {}
  head = {
    generated: new Date().toISOString(),
    commit,
    node: process.version,
    platform: `${os.platform()} ${os.arch()}, ${os.cpus().length} cores, ${Math.round(os.totalmem() / 2 ** 30)} GB`,
  };
  vitest = {
    files: raw.numTotalTestSuites,
    tests: raw.numTotalTests,
    passed: raw.numPassedTests,
    failed: raw.numFailedTests,
    skipped: raw.numPendingTests + raw.numTodoTests,
  };
  vitestFailures = tests.filter((t) => t.status === 'failed');
  skipped = tests.filter((t) => t.status !== 'passed' && t.status !== 'failed');
}

const out = {
  ...head,
  summary: { found_failures: foundSummary, vitest },
  found_failures: found,
  vitest_failures: vitestFailures,
  skipped,
  tests,
};
writeFileSync(outFile, JSON.stringify(out, null, 1) + '\n');
console.log(
  `results.json: ${found.bugs.length} bugs and ${found.campaign_rows.length} failing campaign rows found; ` +
    `vitest ${vitest.passed} passed, ${vitest.failed} failed, ${vitest.skipped} skipped of ${vitest.tests}`,
);
