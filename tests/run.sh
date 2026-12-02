#!/usr/bin/env bash
# Runs the full test suite from source/ and writes tests/results.json (every test, failures included).
# Needs Node 24-26. pnpm comes from corepack (Node 24), else a pnpm on PATH, else npx with the version package.json
# pins (Node 25+ ships no corepack). About 15 min on a 12-core, 16 GB laptop.
set -u
cd "$(dirname "$0")/../source"
pin=$(node -p "require('./package.json').packageManager")
if command -v corepack >/dev/null 2>&1; then PNPM=(corepack pnpm)
elif command -v pnpm >/dev/null 2>&1; then PNPM=(pnpm)
else PNPM=(npx --yes "$pin")
fi
echo "using: ${PNPM[*]} ($("${PNPM[@]}" --version))"
"${PNPM[@]}" install --frozen-lockfile || exit 1
"${PNPM[@]}" typecheck || echo "typecheck FAILED (tests still run)"
node node_modules/vitest/vitest.mjs run --reporter=default --reporter=json --outputFile=../tests/.vitest-raw.json
code=$?
node ../tests/summarize.mjs ../tests/.vitest-raw.json ../tests/results.json
rm -f ../tests/.vitest-raw.json
exit $code
