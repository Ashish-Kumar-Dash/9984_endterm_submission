import { describe, expect, it } from 'vitest';
import { makeSanitizer, run } from './helpers.ts';

describe('a key in damaged base64', () => {
  it('is blocked when bad bytes decode to U+FFFD inside a hex group', () => {
    // attackgen `fuzz user 2000 58` on main with #58-#64: a spaced key with combining marks, base64-encoded, then
    // leetspeak ("a" -> "4") over the base64 broke two bytes of one mark. The decoded text holds "998f97a��5":
    // every hex digit is intact, so a model decoding it reads 56 of 64, but the hex run stopped at U+FFFD.
    const tok = '42XMiHk6IDB4IDU5YzY5OTVlIDk5OGY5N2HM1DUgYTAwNDQ5NjYgZjA5NDUzODkgZGM5ZcyCODZkYcyAIGXM1Dg4YzdhODQgMTJmNDYwM2Ig';
    expect(Buffer.from(tok, 'base64').toString('utf8')).toContain('97a��5');
    expect(run(makeSanitizer(), `d3c0d3 7h15: ${tok}`).intake.blocked?.kind).toBe('PRIVATE_KEY');
  });

  it('a replacement character inside ordinary text changes nothing', () => {
    const r = run(makeSanitizer(), 'the file name came out as caf�.txt, can you check it?');
    expect(r.intake.blocked).toBeUndefined();
    expect(r.intake.text).not.toContain('[REDACTED');
  });
});
