import { defineConfig } from 'vitest/config';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      // Before '@acl/interfaces', which would otherwise turn this subpath into ".../index.ts/dev-trace".
      '@acl/interfaces/dev-trace': path.resolve(__dirname, 'packages/interfaces/src/dev-trace.ts'),
      '@acl/interfaces':path.resolve(__dirname, 'packages/interfaces/src/index.ts'),
      '@acl/policy': path.resolve(__dirname, 'packages/policy/src/index.ts'),
      '@acl/lookalike': path.resolve(__dirname, 'packages/lookalike/src/index.ts'),
      '@acl/sanitizer': path.resolve(__dirname, 'packages/sanitizer/src/index.ts'),
      '@acl/config': path.resolve(__dirname, 'packages/config/src/index.ts'),
      '@acl/harness': path.resolve(__dirname, 'packages/harness/src/index.ts'),
    },
  },
  test: {
    include: ['packages/*/test/**/*.test.ts', 'test/adversarial/**/*.test.ts', 'experiments/**/*.test.ts'],
    environment: 'node',
    // Generous per-test timeout (D-018): heavy property and corpus tests exceeded the 5 s default under CPU load on a
    // laptop-class machine; correctness never depends on time.
    testTimeout: 60_000,
    execArgv: ['--max-old-space-size=4096'],
    // One worker per 4 GB of RAM (each may grow to the 4 GB heap above), at most one per core but one. A worker per core
    // (11) on a 12-core, 16 GB laptop swapped and 2 s tests hit the 60 s timeout; one per 2 GB (7) still starved the
    // document sandbox (its 10 s parse limit fired, dos.test.ts) and the exit-kit CLI children. 3 workers pass there.
    maxWorkers: Math.max(1, Math.min(os.availableParallelism() - 1, Math.floor(os.totalmem() / 2 ** 32))),
    // `pnpm test:coverage`; the report goes to coverage/ (git-ignored).
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**/*.ts'],
      reporter: ['text-summary', 'json-summary', 'html'],
    },
  },
});
