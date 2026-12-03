// For `pnpm mutate` (stryker.config.json): the root config, but only the tests of the mutated packages, and no
// execArgv, which Stryker's vitest worker threads refuse. The score is a lower bound: other packages' tests (e.g. the
// orchestrator's) also exercise this code but are not run per mutant.
import { defineConfig } from 'vitest/config';
import base from './vitest.config.ts';

export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: ['packages/verifier/test/**/*.test.ts', 'packages/sanitizer/test/**/*.test.ts', 'packages/wallet-access-layer/test/**/*.test.ts', 'packages/builder/test/**/*.test.ts', 'packages/lookalike/test/**/*.test.ts'],
    execArgv: [],
  },
});
