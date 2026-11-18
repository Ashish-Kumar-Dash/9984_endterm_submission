/**
 * src/verifier.ts
 *
 * On-chain-equivalent Groth16 verifier and K7 step for simulateAndVerify.
 */

import * as snarkjs from 'snarkjs';
import type { AuthProof } from './prover.ts';

// ─── types ───────────────────────────────────────────────────────────────────

export interface K7Result {
  /** Whether K7 passed (true when skipped) */
  k7Pass: boolean;
  /** True when no proof was supplied – K7 is an optional step */
  skipped: boolean;
  /** Human-readable failure reason (only set on failure) */
  reason?: string;
  /** The nullifier from the proof (only set on success / non-skip) */
  nullifier?: bigint;
  /** The commitment from the proof (only set on success / non-skip) */
  commitment?: bigint;
}

// ─── verifyProof ─────────────────────────────────────────────────────────────

/**
 * Verify a Groth16 proof against a verification key.
 * Thin wrapper around snarkjs so callers don't import snarkjs directly.
 */
export async function verifyProof(
  proof: AuthProof,
  verificationKey: object,
): Promise<boolean> {
  return snarkjs.groth16.verify(verificationKey, proof.publicSignals, proof.proof);
}

// ─── checkK7ZkAuth ───────────────────────────────────────────────────────────

/**
 * K7 step: ZK proof of policy compliance.
 *
 * Rules:
 *  1. If `proof` is undefined → K7 is skipped (k7Pass = true, skipped = true).
 *  2. The policyMax embedded in the proof must equal the caller's `policyMax`.
 *  3. The Groth16 proof must be valid.
 *  4. The nullifier must not appear in `nullifierLog` (replay protection).
 *  5. On success the nullifier is added to `nullifierLog`.
 *
 * @param proof          - ZK proof (or undefined to skip K7)
 * @param policyMax      - Expected policy maximum for this action (wei)
 * @param verificationKey - Loaded verification_key.json object
 * @param nullifierLog   - Mutable set of already-spent nullifiers (hex strings)
 */
export async function checkK7ZkAuth(
  proof: AuthProof | undefined,
  policyMax: bigint,
  verificationKey: object,
  nullifierLog: Set<string>,
): Promise<K7Result> {
  // K7 is optional
  if (proof === undefined) {
    return { k7Pass: true, skipped: true };
  }

  // Verify policyMax matches what the proof claims
  if (proof.policyMax !== policyMax) {
    return {
      k7Pass: false,
      skipped: false,
      reason: `policyMax mismatch: proof claims ${proof.policyMax}, expected ${policyMax}`,
    };
  }

  // Verify the Groth16 proof cryptographically
  let valid: boolean;
  try {
    valid = await verifyProof(proof, verificationKey);
  } catch (err) {
    return {
      k7Pass: false,
      skipped: false,
      reason: `proof verification threw: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!valid) {
    return { k7Pass: false, skipped: false, reason: 'invalid proof' };
  }

  // Nullifier replay protection
  const nullifierHex = '0x' + proof.nullifier.toString(16);
  if (nullifierLog.has(nullifierHex)) {
    return {
      k7Pass: false,
      skipped: false,
      reason: 'nullifier already spent',
      nullifier: proof.nullifier,
      commitment: proof.commitment,
    };
  }

  // Record the nullifier as spent
  nullifierLog.add(nullifierHex);

  return {
    k7Pass: true,
    skipped: false,
    nullifier: proof.nullifier,
    commitment: proof.commitment,
  };
}
