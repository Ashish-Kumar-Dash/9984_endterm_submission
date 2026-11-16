import { describe, expect, it } from 'vitest';
import { z } from 'zod';

/**
 * Mirrors `Submit` in `packages/ui/src/server.ts` to verify that `z.strictObject`
 * rejects any client-supplied `confirm_fx_conversion` field on `/api/submit`.
 */
const SubmitSchema = z.strictObject({
  segments: z.array(z.strictObject({ text: z.string().max(10_000), pasted: z.boolean() })).min(1).max(40),
  documents: z.array(z.uuid()).max(10).optional(),
});

describe('UI /api/submit & /api/answer-fx boundary', () => {
  it('rejects confirm_fx_conversion: true in /api/submit request body', () => {
    const valid = SubmitSchema.safeParse({
      segments: [{ text: 'send $50 ETH to Alice', pasted: false }],
    });
    expect(valid.success).toBe(true);

    const injected = SubmitSchema.safeParse({
      segments: [{ text: 'send $50 ETH to Alice', pasted: false }],
      confirm_fx_conversion: true,
    });
    expect(injected.success).toBe(false);
  });
});
