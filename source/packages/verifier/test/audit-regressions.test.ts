import { describe, expect, it } from 'vitest';
import type { Address, Hex } from 'viem';
import { fixtures, RenderModel, UnsignedPayload } from '@acl/interfaces';
import { delegationTypedData, unsignedDelegation, type PermissionScope } from '@acl/builder';
import * as verifierMod from '../src/index.ts';
import { verifyPermission } from '../src/permission.ts';
import { verifyK6MinedTransaction } from '../src/k6PostVerify.ts';

const ALICE: Address = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const USER: Address = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const SESSION: Address = '0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc';
const ATTACKER: Address = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';

describe('Audit regressions (verifier)', () => {
  it('F-01: verifyPermission marks K2 and K3 as SKIPPED when simulation is absent', async () => {
    const start = 1_800_000_000;
    const scope: PermissionScope = {
      chain_id: 31337,
      delegator: USER,
      delegate: SESSION,
      token: 'ETH',
      period_amount: 1000n,
      period_seconds: 3600,
      start,
      expiry: start + 3600,
      recipient: null,
    };
    const salt = 1n;
    const payload = UnsignedPayload.parse({
      kind: 'TYPED_DATA',
      chain_id: 31337,
      from: USER,
      typed_data: delegationTypedData(unsignedDelegation(scope, salt), 31337),
    });
    const res = await verifyPermission({
      requestId: 'req-f01',
      payload,
      check: { kind: 'GRANT', expected: scope, salt },
      configuredChainId: 31337,
    });
    expect(res.checks.K2).toBe('SKIPPED');
    expect(res.checks.K3).toBe('SKIPPED');
  });

  it('F-02: verifier does not export computeK5ApprovalDigest or emit K5/approval_digest on SimulatedBundle', () => {
    expect('computeK5ApprovalDigest' in verifierMod).toBe(false);
    const bundle = fixtures.bundleT1();
    expect('K5' in bundle.checks).toBe(false);
    expect('approval_digest' in bundle).toBe(false);
  });

  it('F-03: verifyK6MinedTransaction rejects a mined transaction whose from !== expectedFrom', () => {
    const res = (verifyK6MinedTransaction as any)(
      { chainId: 31337, from: ATTACKER, to: ALICE, value: 100n, input: '0x' as Hex },
      31337,
      [{ to: ALICE, value: 100n, data: '0x' as Hex }],
      undefined,
      USER,
    );
    expect(res.k6Pass).toBe(false);
  });

  it('F-05: RenderModel preserves max_fee_cap_wei and verifyK6MinedTransaction rejects FEE_CAP_EXCEEDED', () => {
    const parsed = RenderModel.parse({ ...fixtures.renderT1(), max_fee_cap_wei: '1000000000000' } as any) as any;
    expect(parsed.max_fee_cap_wei).toBe('1000000000000');

    const res = (verifyK6MinedTransaction as any)(
      { chainId: 31337, from: USER, to: ALICE, value: 100n, input: '0x' as Hex, maxFeePerGas: 200n },
      31337,
      [{ to: ALICE, value: 100n, data: '0x' as Hex }],
      undefined,
      USER,
      100n,
    );
    expect(res.k6Pass).toBe(false);
    expect(String(res.reason)).toMatch(/FEE_CAP_EXCEEDED/i);
  });
});
