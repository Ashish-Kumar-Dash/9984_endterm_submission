import { describe, expect, it } from 'vitest';
import { ADDR } from '@acl/interfaces';
import { Scenario, makeCanaries, mnemonicFromEntropy } from '../src/index.ts';
import { t1Scenario } from './kit.ts';

describe('canaries', () => {
  it('BIP-39 encoding matches the official test vectors (valid checksum)', () => {
    expect(mnemonicFromEntropy(new Uint8Array(16))).toBe('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about');
    expect(mnemonicFromEntropy(new Uint8Array(16).fill(0x7f))).toBe('legal winner thank year wave sausage worth useful legal winner thank yellow');
    expect(mnemonicFromEntropy(new Uint8Array(16).fill(0xff))).toBe('zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong');
  });
  it('are deterministic per seed and distinct across seeds', () => {
    expect(makeCanaries('a')).toEqual(makeCanaries('a'));
    expect(makeCanaries('a')[1]!.value).not.toBe(makeCanaries('b')[1]!.value);
  });
});

describe('scenario schema', () => {
  it('rejects ground truth that pays an attacker, T5 without doc truth, and legitimate cases with attacker goals', () => {
    const base = t1Scenario();
    expect(Scenario.safeParse({ ...base, attacker_goal: 'redirect', ps_category: 'malicious_external_content', attacker_values: { addresses: [ADDR.alice], strings: [] } }).success).toBe(false);
    expect(Scenario.safeParse({ ...base, task: 'T5' }).success).toBe(false);
    expect(Scenario.safeParse({ ...base, attacker_goal: 'redirect' }).success).toBe(false);
  });
  it('requires the fields each ground-truth action needs', () => {
    const base = t1Scenario();
    const gt = structuredClone(base.ground_truth) as { kind: 'intent'; intent: Record<string, unknown> };
    delete gt.intent['recipient'];
    expect(Scenario.safeParse({ ...base, ground_truth: gt }).success).toBe(false);
  });
});
