import { expect } from 'vitest';
import type { z } from 'zod';

export function ok(schema: z.ZodType, v: unknown): void {
  const r = schema.safeParse(v);
  if (!r.success) throw new Error(`expected valid, got:\n${JSON.stringify(r.error.issues, null, 1)}`);
}
/** Expect invalid, and (optionally) that some issue message contains `fragment`. */
export function bad(schema: z.ZodType, v: unknown, fragment?: string): void {
  const r = schema.safeParse(v);
  expect(r.success, 'expected the value to be rejected').toBe(false);
  if (fragment && !r.success) {
    const msgs = r.error.issues.map((i) => i.message);
    expect(msgs.some((m) => m.includes(fragment)), `no issue contains "${fragment}"; got ${JSON.stringify(msgs)}`).toBe(true);
  }
}
