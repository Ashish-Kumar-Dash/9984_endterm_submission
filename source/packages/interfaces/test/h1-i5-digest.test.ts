import { describe, expect, it } from 'vitest';
import { RenderModel, SimulatedBundle, approvalDigest, canonicalJson, fixtures, ADDR, type UnsignedPayload } from '../src/index.ts';
import { bad, ok } from './h1-helpers.ts';

describe('I5 SimulatedBundle', () => {
  it('accepts the T1 batch example', () => ok(SimulatedBundle, fixtures.bundleT1()));
  it('verified must follow K1–K4; cast mismatch forces K1 FAIL', () => {
    const x = fixtures.bundleT1(); x.checks.K2 = 'FAIL';
    bad(SimulatedBundle, x, 'verified must be false');
    x.verified = false; ok(SimulatedBundle, x);
    const y = fixtures.bundleT1(); y.cast_decode_match = false;
    bad(SimulatedBundle, y, 'K1 FAIL');
  });
  it('K4 (assertion present) cannot be skipped on an atomic-capable path; batches carry their spec', () => {
    const x = fixtures.bundleT1(); x.checks.K4 = 'SKIPPED';
    bad(SimulatedBundle, x, 'K4 cannot be skipped');
    const y = fixtures.bundleT1(); y.assertion_spec = null;
    bad(SimulatedBundle, y, 'assertion spec');
  });
  it('state diff arithmetic is consistent; uint256 overflow rejected', () => {
    const x = fixtures.bundleT1(); x.state_diff[0]!.delta = '-49999999';
    bad(SimulatedBundle, x, 'delta');
    const y = fixtures.bundleT1(); if (y.payload.kind !== 'BATCH') throw new Error('fixture'); y.payload.calls[0]!.value = (2n ** 256n).toString();
    bad(SimulatedBundle, y);
  });
  it('a TX payload has exactly one call; batches require atomic_required: true', () => {
    const x = fixtures.bundleT1(); (x.payload as { kind: string }).kind = 'TX';
    bad(SimulatedBundle, x);
    const y = fixtures.bundleT1(); (y.payload as { atomic_required: boolean }).atomic_required = false;
    bad(SimulatedBundle, y);
  });
  it('render model example is valid', () => ok(RenderModel, fixtures.renderT1()));
});

describe('approval digest (§5.11)', () => {
  const p = fixtures.payloadBatch();
  const spec = fixtures.bundleT1().assertion_spec;
  const rm = fixtures.renderT1();
  const d0 = approvalDigest(p, spec, rm);
  it('canonical JSON sorts keys, rejects floats/bigint, drops undefined', () => {
    expect(canonicalJson({ b: 1, a: [true, null, 'x'], c: undefined })).toBe('{"a":[true,null,"x"],"b":1}');
    expect(() => canonicalJson({ a: 1.5 })).toThrow();
    expect(() => canonicalJson({ a: 1n })).toThrow();
  });
  it('is deterministic and insensitive to key order and address casing', () => {
    expect(approvalDigest(fixtures.payloadBatch(), spec, fixtures.renderT1())).toBe(d0);
    const q = fixtures.payloadBatch(); q.from = q.from.toLowerCase();
    expect(approvalDigest(q, spec, rm)).toBe(d0);
    const s2 = structuredClone(spec)!; (s2.postconditions[0] as { account: string }).account = ADDR.vendor.toLowerCase();
    expect(approvalDigest(p, s2, rm)).toBe(d0);
  });
  it('changes when any security-relevant part changes (TOCTOU guard)', () => {
    const variants: Array<[string, UnsignedPayload, typeof spec, typeof rm]> = [];
    const a = fixtures.payloadBatch(); a.calls[1]!.data = a.calls[1]!.data.replace('3c44', '3c45'); variants.push(['recipient in calldata', a, spec, rm]);
    const b = fixtures.payloadBatch(); b.chain_id = 1; variants.push(['chain id', b, spec, rm]);
    const c = fixtures.payloadBatch(); c.calls[1]!.value = '1'; variants.push(['value', c, spec, rm]);
    const d = fixtures.payloadBatch(); d.calls.reverse(); variants.push(['call order', d, spec, rm]);
    variants.push(['assertion removed', p, null, rm]);
    const r = fixtures.renderT1(); r.fields[3]!.display = '5.00 USDC'; variants.push(['what the user saw', p, spec, r]);
    for (const [name, pp, ss, rr] of variants) expect(approvalDigest(pp, ss, rr), name).not.toBe(d0);
  });
  it('typed data: binds chain id and signer as well as the typed-data hash', () => {
    const td: UnsignedPayload = {
      kind: 'TYPED_DATA', chain_id: 11155111, from: ADDR.user,
      typed_data: {
        domain: { name: 'Test', version: '1', chainId: 11155111, verifyingContract: ADDR.usdc },
        types: { Mail: [{ name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' }] },
        primaryType: 'Mail', message: { to: ADDR.alice, amount: '5' },
      },
    };
    const t0 = approvalDigest(td, null, rm);
    expect(approvalDigest({ ...td, from: ADDR.alice }, null, rm)).not.toBe(t0);
    const td2 = structuredClone(td); (td2.typed_data.message as { amount: string }).amount = '6';
    expect(approvalDigest(td2, null, rm)).not.toBe(t0);
  });
});
