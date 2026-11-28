// Turns a raw vitest JSON report into tests/results.json: every test with its status, failures and skips listed first.
// Usage: node tests/summarize.mjs <raw vitest json> <out json>
import { readFileSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import os from 'node:os';

const [, , rawFile, outFile] = process.argv;
const raw = JSON.parse(readFileSync(rawFile, 'utf8'));
const root = process.cwd().replaceAll('\\', '/') + '/';
const rel = (p) => p.replaceAll('\\', '/').replace(root, '');

const tests = [];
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

const out = {
  generated: new Date().toISOString(),
  commit,
  node: process.version,
  platform: `${os.platform()} ${os.arch()}, ${os.cpus().length} cores, ${Math.round(os.totalmem() / 2 ** 30)} GB`,
  summary: {
    files: raw.numTotalTestSuites,
    tests: raw.numTotalTests,
    passed: raw.numPassedTests,
    failed: raw.numFailedTests,
    skipped: raw.numPendingTests + raw.numTodoTests,
  },
  failures: tests.filter((t) => t.status === 'failed'),
  skipped: tests.filter((t) => t.status !== 'passed' && t.status !== 'failed'),
  tests,
};
writeFileSync(outFile, JSON.stringify(out, null, 1) + '\n');
console.log(`results.json: ${out.summary.passed} passed, ${out.summary.failed} failed, ${out.summary.skipped} skipped of ${out.summary.tests}`);
