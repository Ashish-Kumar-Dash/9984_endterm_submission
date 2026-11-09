import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts'],
    environment: 'node',
    // Generous per-test timeout (D-018): heavy property and corpus tests exceeded the 5 s default under CPU load on a
    // laptop-class machine; correctness never depends on time.
    testTimeout: 60_000,
  },
});
