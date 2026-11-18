/**
 * test/zk-auth.test.ts
 *
 * Unit tests for @acl/zk-auth.
 *
 * Tests that require compiled circuit artifacts (WASM / zkey) are either
 * skipped or mocked so that `npx vitest run` passes without running setup.ts.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ─── Mock snarkjs BEFORE any module that imports it ──────────────────────────
vi.mock('snarkjs', () => ({
  groth16: {
    fullProve: vi.fn(),
    verify: vi.fn(),
  },
}));

// ─── Mock circomlibjs so the Poseidon tests are deterministic and fast ────────
// Real circomlibjs initialises a 2 MB WASM binary; we replace it with a
// simple deterministic function that lets us test the JS plumbing.
vi.mock('circomlibjs', () => {
  const mockPoseidon = (inputs: bigint[]) => {
    // Deterministic fake hash: XOR of inputs shifted by position
    let result = 0n;
    for (let i = 0; i < inputs.length; i++) {
      result ^= (BigInt(inputs[i]!) << BigInt(i * 8)) & ((1n << 128n) - 1n);
    }
    // Return a Uint8Array of 32 bytes (big-endian)
    const buf = new Uint8Array(32);
    let r = result;
    for (let i = 31; i >= 0; i--) {
      buf[i] = Number(r & 0xffn);
      r >>= 8n;
    }
    return buf;
  };

  const F = {
    toObject: (buf: Uint8Array): bigint => {
      let result = 0n;
      for (const b of buf) result = (result << 8n) | BigInt(b);
      return result;
    },
  };

  const poseidon = Object.assign(mockPoseidon, { F });

  return {
    default: {
      buildPoseidon: async () => ({ poseidon, F }),
    },
  };
});

// ─── Now import the modules under test ───────────────────────────────────────
import {
  generateCommitment,
  addressToField,
  generateRandomSecret,
  generateRandomNonce,
  poseidonHash,
} from '../src/commitment.ts';
import { checkK7ZkAuth, verifyProof } from '../src/verifier.ts';
import type { AuthProof } from '../src/prover.ts';
import * as snarkjs from 'snarkjs';

// ─── helpers ─────────────────────────────────────────────────────────────────

function makeProof(overrides: Partial<AuthProof> = {}): AuthProof {
  return {
    proof: { pi_a: [], pi_b: [], pi_c: [], protocol: 'groth16', curve: 'bn128' },
    publicSignals: ['1', '2', '100'],
    commitment: 1n,
    nullifier: 2n,
    policyMax: 100n,
    ...overrides,
  };
}

// ─── addressToField ───────────────────────────────────────────────────────────

describe('addressToField', () => {
  it('converts a 0x-prefixed address to a bigint', () => {
    const addr = '0xDeaDbeefdEAdbeefdEadbEEFdeadbeEFdEaDbeeF';
    const field = addressToField(addr);
    expect(typeof field).toBe('bigint');
    expect(field).toBe(BigInt('0xDeaDbeefdEAdbeefdEadbEEFdeadbeEFdEaDbeeF'));
  });

  it('handles bare hex without 0x prefix', () => {
    const bare = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
    const field = addressToField(bare);
    expect(field).toBe(BigInt('0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef'));
  });

  it('zero address maps to 0n', () => {
    expect(addressToField('0x0000000000000000000000000000000000000000')).toBe(0n);
  });
});

// ─── generateRandomSecret / generateRandomNonce ───────────────────────────────

describe('generateRandomSecret', () => {
  it('returns a bigint > 0', () => {
    const s = generateRandomSecret();
    expect(typeof s).toBe('bigint');
    expect(s).toBeGreaterThan(0n);
  });

  it('two consecutive calls produce different values (with overwhelming probability)', () => {
    const a = generateRandomSecret();
    const b = generateRandomSecret();
    expect(a).not.toBe(b);
  });
});

describe('generateRandomNonce', () => {
  it('returns a bigint > 0', () => {
    const n = generateRandomNonce();
    expect(typeof n).toBe('bigint');
    expect(n).toBeGreaterThan(0n);
  });

  it('two consecutive calls produce different values', () => {
    const a = generateRandomNonce();
    const b = generateRandomNonce();
    expect(a).not.toBe(b);
  });
});

// ─── generateCommitment ───────────────────────────────────────────────────────

describe('generateCommitment', () => {
  const witness = {
    secret: 0xdeadbeefn,
    recipient: addressToField('0xAbCdEf0123456789AbCdEf0123456789AbCdEf01'),
    amount: 1_000_000_000_000_000_000n, // 1 ETH in wei
    nonce: 42n,
  };

  it('returns commitment and nullifier as bigints', async () => {
    const { commitment, nullifier } = await generateCommitment(witness);
    expect(typeof commitment).toBe('bigint');
    expect(typeof nullifier).toBe('bigint');
  });

  it('is deterministic for identical inputs', async () => {
    const a = await generateCommitment(witness);
    const b = await generateCommitment(witness);
    expect(a.commitment).toBe(b.commitment);
    expect(a.nullifier).toBe(b.nullifier);
  });

  it('commitment differs from nullifier', async () => {
    const { commitment, nullifier } = await generateCommitment(witness);
    expect(commitment).not.toBe(nullifier);
  });

  it('changing secret changes both commitment and nullifier', async () => {
    const a = await generateCommitment(witness);
    const b = await generateCommitment({ ...witness, secret: witness.secret + 1n });
    expect(a.commitment).not.toBe(b.commitment);
    expect(a.nullifier).not.toBe(b.nullifier);
  });

  it('changing amount changes commitment but not nullifier', async () => {
    const a = await generateCommitment(witness);
    const b = await generateCommitment({ ...witness, amount: witness.amount + 1n });
    expect(a.commitment).not.toBe(b.commitment);
    expect(a.nullifier).toBe(b.nullifier);
  });
});

// ─── poseidonHash ─────────────────────────────────────────────────────────────

describe('poseidonHash', () => {
  it('returns a bigint', async () => {
    const h = await poseidonHash([1n, 2n, 3n]);
    expect(typeof h).toBe('bigint');
  });

  it('is deterministic', async () => {
    const a = await poseidonHash([10n, 20n]);
    const b = await poseidonHash([10n, 20n]);
    expect(a).toBe(b);
  });
});

// ─── checkK7ZkAuth – skipped when no proof ────────────────────────────────────

describe('checkK7ZkAuth – no proof', () => {
  it('returns k7Pass=true and skipped=true when proof is undefined', async () => {
    const log = new Set<string>();
    const result = await checkK7ZkAuth(undefined, 100n, {}, log);
    expect(result).toEqual({ k7Pass: true, skipped: true });
    expect(log.size).toBe(0);
  });
});

// ─── checkK7ZkAuth – policyMax mismatch ──────────────────────────────────────

describe('checkK7ZkAuth – policyMax mismatch', () => {
  it('returns k7Pass=false when proof.policyMax != expected', async () => {
    const log = new Set<string>();
    const proof = makeProof({ policyMax: 50n });
    const result = await checkK7ZkAuth(proof, 100n, {}, log);
    expect(result.k7Pass).toBe(false);
    expect(result.skipped).toBe(false);
    expect(result.reason).toMatch(/policyMax mismatch/i);
  });
});

// ─── checkK7ZkAuth – invalid proof ───────────────────────────────────────────

describe('checkK7ZkAuth – invalid proof', () => {
  beforeEach(() => {
    vi.mocked(snarkjs.groth16.verify).mockResolvedValue(false);
  });

  it('returns k7Pass=false and reason="invalid proof"', async () => {
    const log = new Set<string>();
    const proof = makeProof();
    const result = await checkK7ZkAuth(proof, 100n, {}, log);
    expect(result.k7Pass).toBe(false);
    expect(result.skipped).toBe(false);
    expect(result.reason).toBe('invalid proof');
    expect(log.size).toBe(0);
  });
});

// ─── checkK7ZkAuth – valid proof, happy path ──────────────────────────────────

describe('checkK7ZkAuth – valid proof', () => {
  beforeEach(() => {
    vi.mocked(snarkjs.groth16.verify).mockResolvedValue(true);
  });

  it('returns k7Pass=true and records nullifier', async () => {
    const log = new Set<string>();
    const proof = makeProof({ nullifier: 999n, commitment: 888n });
    const result = await checkK7ZkAuth(proof, 100n, {}, log);
    expect(result.k7Pass).toBe(true);
    expect(result.skipped).toBe(false);
    expect(result.nullifier).toBe(999n);
    expect(result.commitment).toBe(888n);
    expect(log.has('0x' + (999n).toString(16))).toBe(true);
  });
});

// ─── checkK7ZkAuth – nullifier replay ────────────────────────────────────────

describe('checkK7ZkAuth – nullifier replay', () => {
  beforeEach(() => {
    vi.mocked(snarkjs.groth16.verify).mockResolvedValue(true);
  });

  it('rejects a nullifier that was already spent', async () => {
    const log = new Set<string>();
    const proof = makeProof({ nullifier: 777n });

    // First use: should pass
    const first = await checkK7ZkAuth(proof, 100n, {}, log);
    expect(first.k7Pass).toBe(true);

    // Second use with the same nullifier: should fail
    const second = await checkK7ZkAuth(proof, 100n, {}, log);
    expect(second.k7Pass).toBe(false);
    expect(second.skipped).toBe(false);
    expect(second.reason).toBe('nullifier already spent');
  });
});

// ─── verifyProof – delegates to snarkjs ──────────────────────────────────────

describe('verifyProof', () => {
  it('calls snarkjs.groth16.verify and returns its result', async () => {
    vi.mocked(snarkjs.groth16.verify).mockResolvedValue(true);
    const proof = makeProof();
    const result = await verifyProof(proof, { mock: 'vkey' });
    expect(result).toBe(true);
    expect(snarkjs.groth16.verify).toHaveBeenCalledWith(
      { mock: 'vkey' },
      proof.publicSignals,
      proof.proof,
    );
  });

  it('returns false when snarkjs returns false', async () => {
    vi.mocked(snarkjs.groth16.verify).mockResolvedValue(false);
    const proof = makeProof();
    expect(await verifyProof(proof, {})).toBe(false);
  });
});
