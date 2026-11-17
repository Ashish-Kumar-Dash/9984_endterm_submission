/**
 * Canonical JSON and the approval digest (§5.11), implemented once and shared by [9] K5, [10] handoff (TOCTOU guard),
 * [S] signer process and the harness, so every party computes byte-identical digests (D-010).
 *
 * approval_digest = keccak256( TAG ‖ core ‖ keccak(canonical(assertion_spec)) ‖ keccak(canonical(render_model)) )
 *   core = canonical(chainId, from, calls[(to, value, data)])   for TX / BATCH
 *   core = canonical(chainId, from, typedDataHash)              for TYPED_DATA (the hash replaces the call list)
 *   TAG  = "EF-AL/approval/v1" (domain separation; not in §5.11's sketch)
 * An absent assertion spec hashes as 32 zero bytes.
 */
import { concat, hashTypedData, keccak256, toBytes, type Hex } from 'viem';
import type { AssertionSpec, UnsignedPayload } from './i5.ts';
import type { RenderModel } from './render.ts';

const ZERO32 = new Uint8Array(32);
export const DIGEST_TAG = 'EF-AL/approval/v1';

/** RFC 8785-style canonical JSON: sorted object keys, no whitespace, only safe integers, no undefined. */
export function canonicalJson(v: unknown): string {
  if (v === null) return 'null';
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new Error(`canonicalJson: only safe integers allowed, got ${v}`);
    return String(v);
  }
  if (typeof v === 'bigint') throw new Error('canonicalJson: encode bigint as a decimal string');
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`;
  }
  throw new Error(`canonicalJson: unsupported type ${typeof v}`);
}

const lowerHex = (s: string) => s.toLowerCase();
const ADDR = /^0x[0-9a-fA-F]{40}$/;
/** Lowercase every string that is exactly an address, so EIP-55 casing never changes a digest. */
function normaliseAddresses(v: unknown): unknown {
  if (typeof v === 'string') return ADDR.test(v) ? v.toLowerCase() : v;
  if (Array.isArray(v)) return v.map(normaliseAddresses);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, normaliseAddresses(x)]));
  return v;
}

function coreBytes(p: UnsignedPayload): Uint8Array {
  if (p.kind === 'TYPED_DATA') {
    const typedDataHash = hashTypedData(p.typed_data as Parameters<typeof hashTypedData>[0]);
    return new TextEncoder().encode(canonicalJson({ chainId: p.chain_id, from: lowerHex(p.from), typedDataHash }));
  }
  if (p.kind === 'PERMISSION_REQUEST') {
    const permissionRequest = normaliseAddresses(p.request);
    return new TextEncoder().encode(canonicalJson({ chainId: p.chain_id, from: lowerHex(p.from), permissionRequest, recipient: p.recipient === null ? null : lowerHex(p.recipient) }));
  }
  const core = {
    chainId: p.chain_id,
    from: lowerHex(p.from),
    calls: p.calls.map((c) => ({ to: lowerHex(c.to), value: c.value, data: lowerHex(c.data) })),
  };
  return new TextEncoder().encode(canonicalJson(core));
}

export function approvalDigest(payload: UnsignedPayload, assertionSpec: AssertionSpec | null, renderModel: RenderModel): Hex {
  const spec = assertionSpec === null ? ZERO32 : toBytes(keccak256(new TextEncoder().encode(canonicalJson(normaliseAddresses(assertionSpec)))));
  const rm = toBytes(keccak256(new TextEncoder().encode(canonicalJson(renderModel))));
  return keccak256(concat([new TextEncoder().encode(DIGEST_TAG), coreBytes(payload), spec, rm]));
}
