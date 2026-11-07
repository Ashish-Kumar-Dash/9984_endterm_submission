/**
 * Approval digest (architecture §5.11, verifier check K5). One shared function: the state machine binds it at
 * AWAITING_CONFIRM, checks it again at the wallet handoff (TOCTOU guard), and BC2's signer process re-checks it for
 * session redemptions.
 *
 *   approval_digest = keccak256( keccak(canonical(chainId, from, calls[(to, value, data)])) ‖ keccak(assertion_spec) ‖ keccak(render_model) )
 *
 * For EIP-712 requests the typed-data hash replaces the call list.
 *
 * Owner: BC1 (K5). Drafted by H2 so the state machine can run; BC1 to review.
 * TODO(decision): §5.11 writes `canonical(...)` unhashed and does not define it. Here:
 *   - canonical(...) is the ABI encoding of (uint256 chainId, address from, (address to, uint256 value, bytes data)[] calls),
 *     or of (uint256 chainId, address from, bytes32 typedDataHash) for typed data, so any language can reproduce it.
 *     The two cannot collide: the call form is at least 128 bytes, the typed-data form exactly 96.
 *   - it is hashed first, so the outer preimage is always 3 × 32 bytes (easy to rebuild in the signer process or
 *     Solidity). This is the same formula as `computeK5ApprovalDigest` in PR #1, so the two give equal digests.
 * Test vector: fixtures/digest-t1.json.
 */
import { concat, encodeAbiParameters, keccak256, parseAbiParameters, stringToBytes, type Address, type Hex } from 'viem';

export interface Call {
  to: Address;
  value: bigint;
  data: Hex;
}

/** The unsigned payload handed to the wallet or the signer process. Gas and nonce are excluded (MetaMask may change them; K6). */
export type Payload =
  | { kind: 'calls'; chainId: number; from: Address; calls: Call[] }
  | { kind: 'typed_data'; chainId: number; from: Address; typedDataHash: Hex };

const CALLS = parseAbiParameters('uint256 chainId, address from, (address to, uint256 value, bytes data)[] calls');
const TYPED = parseAbiParameters('uint256 chainId, address from, bytes32 typedDataHash');

export function canonicalPayload(p: Payload): Hex {
  return p.kind === 'calls'
    ? encodeAbiParameters(CALLS, [BigInt(p.chainId), p.from, p.calls])
    : encodeAbiParameters(TYPED, [BigInt(p.chainId), p.from, p.typedDataHash]);
}

/**
 * Deterministic JSON for hashing the assertion spec and the render model: object keys sorted (UTF-16 order, as in
 * RFC 8785), undefined object fields dropped, bigint written as a decimal string. Anything that JSON cannot carry
 * faithfully (NaN, Infinity, undefined in an array, Date, Map, functions, class instances) throws instead of being
 * silently changed.
 * TODO(decision): bigint and its decimal string hash the same ("5" vs 5n). Both display the same, so the render
 * model the user saw is still bound.
 */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new TypeError(`canonicalJson: non-finite number ${v}`);
    return JSON.stringify(v);
  }
  if (typeof v === 'bigint') return JSON.stringify(v.toString());
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (typeof v === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(v))) {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`;
  }
  throw new TypeError(`canonicalJson: unsupported value (${typeof v})`);
}

const jsonHash = (v: unknown): Hex => keccak256(stringToBytes(canonicalJson(v)));

export function approvalDigest(payload: Payload, assertionSpec: unknown, renderModel: unknown): Hex {
  return keccak256(concat([keccak256(canonicalPayload(payload)), jsonHash(assertionSpec), jsonHash(renderModel)]));
}
