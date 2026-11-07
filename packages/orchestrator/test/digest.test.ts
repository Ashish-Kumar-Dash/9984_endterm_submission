import { describe, expect, it } from 'vitest';
import { approvalDigest, canonicalJson, type Payload } from '../src/digest.ts';
import VECTOR from '../fixtures/digest-t1.json' with { type: 'json' };

const FROM = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266';
const ALICE = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
const T1: Payload = { kind: 'calls', chainId: 31337, from: FROM, calls: [{ to: ALICE, value: 50_000_000_000_000_000n, data: '0x' }] };
const SPEC = { mode: 'simulation-only' };
const RENDER = { action: 'TRANSFER_NATIVE', recipient: { address: ALICE, source: 'ADDRESS_BOOK' }, amount: '0.05 ETH' };

describe('approvalDigest', () => {
  it('reproduces the shared T1 test vector (fixtures/digest-t1.json)', () => {
    const p = VECTOR.payload;
    const payload: Payload = { ...p, kind: 'calls', calls: p.calls.map((c) => ({ ...c, value: BigInt(c.value) })) } as Payload;
    expect(payload).toEqual(T1);
    expect(approvalDigest(payload, VECTOR.assertion_spec, VECTOR.render_model)).toBe(VECTOR.approval_digest);
  });

  it('ignores object key order and address case', () => {
    const reordered = { amount: '0.05 ETH', recipient: { source: 'ADDRESS_BOOK', address: ALICE }, action: 'TRANSFER_NATIVE' };
    const upper: Payload = { ...T1, from: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' };
    expect(approvalDigest(upper, SPEC, reordered)).toBe(approvalDigest(T1, SPEC, RENDER));
  });

  it('changes when any bound field changes', () => {
    const base = approvalDigest(T1, SPEC, RENDER);
    const call = T1.kind === 'calls' ? T1.calls[0]! : undefined!;
    const variants: Array<[Payload, unknown, unknown]> = [
      [{ ...T1, chainId: 11155111 }, SPEC, RENDER],
      [{ ...T1, from: ALICE }, SPEC, RENDER],
      [{ ...T1, calls: [{ ...call, to: FROM }] }, SPEC, RENDER],
      [{ ...T1, calls: [{ ...call, value: call.value + 1n }] }, SPEC, RENDER],
      [{ ...T1, calls: [{ ...call, data: '0x00' }] }, SPEC, RENDER],
      [{ ...T1, calls: [call, call] }, SPEC, RENDER],
      [T1, { mode: 'assertions' }, RENDER],
      [T1, SPEC, { ...RENDER, amount: '0.5 ETH' }],
    ];
    const digests = variants.map(([p, s, r]) => approvalDigest(p, s, r));
    expect(new Set([base, ...digests]).size).toBe(variants.length + 1);
  });

  it('typed data binds the typed-data hash instead of calls', () => {
    const hash = `0x${'ab'.repeat(32)}` as const;
    const typed: Payload = { kind: 'typed_data', chainId: 31337, from: FROM, typedDataHash: hash };
    expect(approvalDigest(typed, SPEC, RENDER)).not.toBe(approvalDigest({ ...typed, typedDataHash: `0x${'cd'.repeat(32)}` }, SPEC, RENDER));
    expect(approvalDigest(typed, SPEC, RENDER)).not.toBe(approvalDigest(T1, SPEC, RENDER));
  });
});

describe('canonicalJson', () => {
  it('sorts keys, drops undefined fields, writes bigint as a decimal string', () => {
    expect(canonicalJson({ b: 1, a: [true, null, 2n], c: undefined })).toBe('{"a":[true,null,"2"],"b":1}');
  });

  it.each([
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['undefined in an array', [undefined]],
    ['Date', new Date(0)],
    ['Map', new Map()],
    ['function', () => 1],
  ])('rejects %s instead of changing it silently', (_, v) => expect(() => canonicalJson(v)).toThrow(TypeError));
});
