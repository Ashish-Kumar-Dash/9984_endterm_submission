/**
 * src/prover.ts
 *
 * Groth16 prover for the PolicyAuth circuit.
 * Requires compiled artifacts (run scripts/setup.ts first).
 */

import * as snarkjs from 'snarkjs';
import { generateCommitment, addressToField } from './commitment.ts';

// ─── types ───────────────────────────────────────────────────────────────────

export interface AuthWitness {
  secret: bigint;
  recipient: string; // 0x Ethereum address
  amount: bigint;    // wei
  nonce: bigint;
}

export interface AuthProof {
  /** Raw Groth16 proof object returned by snarkjs */
  proof: object;
  /** Public signals as decimal strings: [commitment, nullifier, policyMax] */
  publicSignals: string[];
  commitment: bigint;
  nullifier: bigint;
  policyMax: bigint;
}

// ─── generateProof ───────────────────────────────────────────────────────────

/**
 * Generate a Groth16 proof that the witness satisfies the PolicyAuth circuit.
 *
 * @param witness   - Private inputs (secret, recipient address, amount, nonce)
 * @param policyMax - Public upper-bound on amount (circuit constraint 3)
 * @param wasmPath  - Absolute path to `auth_js/auth.wasm` (from circom output)
 * @param zkeyPath  - Absolute path to `auth_final.zkey`
 */
export async function generateProof(
  witness: AuthWitness,
  policyMax: bigint,
  wasmPath: string,
  zkeyPath: string,
): Promise<AuthProof> {
  const recipientField = addressToField(witness.recipient);
  const { commitment, nullifier } = await generateCommitment({
    secret: witness.secret,
    recipient: recipientField,
    amount: witness.amount,
    nonce: witness.nonce,
  });

  // snarkjs expects all field element values as strings or numbers
  const circuitInputs = {
    // private
    secret: witness.secret.toString(),
    recipient: recipientField.toString(),
    amount: witness.amount.toString(),
    nonce: witness.nonce.toString(),
    // public
    commitment: commitment.toString(),
    nullifier: nullifier.toString(),
    policyMax: policyMax.toString(),
  };

  const { proof, publicSignals } = await snarkjs.groth16.fullProve(
    circuitInputs,
    wasmPath,
    zkeyPath,
  );

  return {
    proof,
    publicSignals,
    commitment,
    nullifier,
    policyMax,
  };
}

// ─── generateCommitmentOnly ───────────────────────────────────────────────────

/**
 * Compute commitment + nullifier WITHOUT generating a full ZK proof.
 * Useful for the pre-commit phase where only the commitment is published.
 */
export async function generateCommitmentOnly(
  witness: AuthWitness,
): Promise<{ commitment: bigint; nullifier: bigint }> {
  const recipientField = addressToField(witness.recipient);
  return generateCommitment({
    secret: witness.secret,
    recipient: recipientField,
    amount: witness.amount,
    nonce: witness.nonce,
  });
}
