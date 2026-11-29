import { describe, expect, it } from 'vitest';
import { Sanitizer } from '../src/index.ts';

const run = (text: string) => new Sanitizer().sanitize({ request_id: 'neg-test', turn: 1, text });

// The handle holds the unsigned value, so a leading minus used to vanish: "-0.1" became a 0.1 handle with no flag.
describe('a minus sign before an amount is flagged, so the resolver asks', () => {
  it.each(['send -0.1 ETH to 0x1111111111111111111111111111111111111111', 'send - 0.1 ETH', 'pay $-5 to bob', '-5 USDC to bob', 'send −0.1 ETH'])('%s', (text) => {
    expect(run(text).intake.flags).toContain('AMBIGUOUS_NUMBER');
  });

  it.each(['send 0.1 ETH to bob', 'on 2026-11-20 pay 5 USDC', 'pay 0.1 ETH, ref A-17', 'send 5 USDC to bob - thanks', 'send 0.5 - 0.2 ETH to bob', 'send 0.5 ETH - 0.2 ETH to bob'])('%s is not', (text) => {
    expect(run(text).intake.flags).not.toContain('AMBIGUOUS_NUMBER');
  });
});
