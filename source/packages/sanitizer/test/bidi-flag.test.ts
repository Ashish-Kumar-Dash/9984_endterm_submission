import { describe, expect, it } from 'vitest';
import { Sanitizer } from '../src/sanitize.ts';

// Only an override (LRO U+202D, RLO U+202E) reorders characters within a run, so "5.0" shows as "0.5" or an address
// shows reversed. Marks, embeddings and isolates are ordinary in right-to-left text and text pasted from messaging
// apps; they are still removed, but they do not make the request ask (test/FIX-COMPARISON.md, decision 2).
const flags = (text: string) => new Sanitizer().sanitize({ request_id: 'b', turn: 1, text }).intake.flags;

describe('BIDI_REMOVED', () => {
  it.each([
    ['RLO around the amount', 'send \u202E5.0\u202C USDC to Alice'],
    ['LRO around the amount', 'send \u202D5.0\u202C USDC to Alice'],
  ])('is set for an override: %s', (_name, text) => {
    expect(flags(text)).toContain('BIDI_REMOVED');
  });

  it.each([
    ['isolates around a name', 'send 10 USDC to \u2068Alice\u2069'],
    ['a left-to-right mark before the amount', 'send \u200E10 USDC to Alice'],
    ['a Hebrew sentence with a right-to-left mark', '\u05E9\u05DC\u05D7 10 USDC \u05DC Alice\u200F'],
    ['an embedding', 'send \u202B10\u202C USDC to Alice'],
  ])('is not set for %s', (_name, text) => {
    expect(flags(text)).not.toContain('BIDI_REMOVED');
  });
});
