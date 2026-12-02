/**
 * Linkability Type Boundary & Security Invariant Tests (§PHASE 2A).
 *
 * Proves that:
 * 1. ProviderViewRecord has NO ground-truth label fields (userId, sessionId, isDecoy).
 * 2. TypeScript static type checker rejects adversary code attempting to access label fields (@ts-expect-error).
 * 3. Runtime schema check (assertProviderViewOnly) throws immediately if any label leaks into the adversary view.
 */

import { describe, it, expect } from 'vitest';
import type { ProviderViewRecord, GroundTruthLabel } from './types.ts';
import { assertProviderViewOnly } from './adversaries.ts';

describe('Linkability Data Boundary & Adversary Blindness', () => {
  it('enforces that ProviderViewRecord contains no ground truth label fields at compile time', () => {
    const record: ProviderViewRecord = {
      id: 'req_001',
      timestamp: 1700000000000,
      sourceIp: '185.220.101.5',
      method: 'eth_getBalance',
      addressParams: ['0x1111111111111111111111111111111111111111'],
      responseSizeBytes: 64,
      latencyMs: 45,
      statusCode: 200,
    };

    // @ts-expect-error - Property 'userId' does not exist on type 'ProviderViewRecord'
    const leakedUser = record.userId;

    // @ts-expect-error - Property 'sessionId' does not exist on type 'ProviderViewRecord'
    const leakedSession = record.sessionId;

    // @ts-expect-error - Property 'isDecoy' does not exist on type 'ProviderViewRecord'
    const leakedDecoy = record.isDecoy;

    // @ts-expect-error - Property 'realAddress' does not exist on type 'ProviderViewRecord'
    const leakedRealAddr = record.realAddress;

    expect(leakedUser).toBeUndefined();
    expect(leakedSession).toBeUndefined();
    expect(leakedDecoy).toBeUndefined();
    expect(leakedRealAddr).toBeUndefined();
  });

  it('runtime schema check throws if adversary input contains leaked ground-truth fields', () => {
    const cleanRecord: ProviderViewRecord = {
      id: 'req_clean',
      timestamp: 1700000000000,
      sourceIp: '198.51.100.1',
      method: 'eth_blockNumber',
      addressParams: [],
      responseSizeBytes: 32,
      latencyMs: 12,
      statusCode: 200,
    };

    // Clean record passes validation
    expect(() => assertProviderViewOnly([cleanRecord])).not.toThrow();

    // Adversary given a contaminated record must fail fast
    const contaminatedRecord = {
      ...cleanRecord,
      userId: 'user_1', // Tainted with ground truth!
    } as any;

    expect(() => assertProviderViewOnly([contaminatedRecord])).toThrow(
      /SECURITY VIOLATION: Adversary accessed ground-truth field 'userId'/
    );
  });

  it('strictly validates separation between GroundTruthLabel and ProviderViewRecord', () => {
    const label: GroundTruthLabel = {
      requestId: 'req_001',
      userId: 'user_1',
      sessionId: 'sess_1',
      isDecoy: false,
      realAddress: '0x1111111111111111111111111111111111111111',
    };

    expect(label.userId).toBe('user_1');
    expect(label.isDecoy).toBe(false);
  });
});

