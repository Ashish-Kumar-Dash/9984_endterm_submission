#!/usr/bin/env bash
# Runs the full test suite from source/ and writes tests/results.json (every test, failures included).
# Needs Node 24 (corepack ships with it). About 15 min on a 12-core, 16 GB laptop.
set -u
cd "$(dirname "$0")/../source"
corepack pnpm install --frozen-lockfile || exit 1
corepack pnpm typecheck || echo "typecheck FAILED (tests still run)"
node node_modules/vitest/vitest.mjs run --reporter=default --reporter=json --outputFile=../tests/.vitest-raw.json
code=$?
node ../tests/summarize.mjs ../tests/.vitest-raw.json ../tests/results.json
rm -f ../tests/.vitest-raw.json
exit $code
