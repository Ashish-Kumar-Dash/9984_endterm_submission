/**
 * src/commitment.ts
 *
 * Pure Poseidon commitment helpers built on circomlibjs.
 * No circuit artifacts required – these run in-process.
 */

// circomlibjs ships a CJS build; we import the default export.
import circomlibjs from 'circomlibjs';

// ─── types ──────────────────────────────────────────────────────────────────

type PoseidonFn = (inputs: (bigint | number)[]) => Uint8Array;

interface PoseidonLib {
  poseidon: PoseidonFn;
  F: {
    toObject: (buf: Uint8Array) => bigint;
  };
}

// ─── singleton ──────────────────────────────────────────────────────────────

let _poseidon: PoseidonLib | null = null;

export async function buildPoseidon(): Promise<PoseidonLib> {
  if (_poseidon !== null) return _poseidon;
  _poseidon = (await circomlibjs.buildPoseidon()) as PoseidonLib;
  return _poseidon;
}

// ─── core hash ──────────────────────────────────────────────────────────────

/**
 * Hash `inputs` with Poseidon and return the field element as a bigint.
 * Lazily initialises the WASM singleton on first call.
 */
export async function poseidonHash(inputs: bigint[]): Promise<bigint> {
  const p = await buildPoseidon();
  const buf = p.poseidon(inputs);
  return p.F.toObject(buf);
}

// ─── commitment / nullifier ──────────────────────────────────────────────────

export interface Witness {
  secret: bigint;
  recipient: bigint; // address as field element (use addressToField)
  amount: bigint;    // wei
  nonce: bigint;
}

export interface CommitmentResult {
  commitment: bigint;
  nullifier: bigint;
}

/**
 * Compute commitment = Poseidon(secret, recipient, amount, nonce)
 * and  nullifier    = Poseidon(secret, nonce)
 *
 * Matches the circuit constraints exactly.
 */
export async function generateCommitment(witness: Witness): Promise<CommitmentResult> {
  const [commitment, nullifier] = await Promise.all([
    poseidonHash([witness.secret, witness.recipient, witness.amount, witness.nonce]),
    poseidonHash([witness.secret, witness.nonce]),
  ]);
  return { commitment, nullifier };
}

// ─── address → field ────────────────────────────────────────────────────────

/**
 * Convert an Ethereum address (0x-prefixed or bare hex) to a bigint field element.
 * EVM addresses are 20 bytes, well within the BN254 scalar field.
 */
export function addressToField(address: string): bigint {
  const bare = address.startsWith('0x') || address.startsWith('0X')
    ? address.slice(2)
    : address;
  return BigInt('0x' + bare);
}

// ─── random helpers ─────────────────────────────────────────────────────────

/** Generate a cryptographically random 31-byte secret as a bigint. */
export function generateRandomSecret(): bigint {
  const buf = new Uint8Array(31); // 31 bytes < BN254 field order
  crypto.getRandomValues(buf);
  return bytesToBigInt(buf);
}

/** Generate a cryptographically random 31-byte nonce as a bigint. */
export function generateRandomNonce(): bigint {
  const buf = new Uint8Array(31);
  crypto.getRandomValues(buf);
  return bytesToBigInt(buf);
}

// ─── internal util ──────────────────────────────────────────────────────────

function bytesToBigInt(bytes: Uint8Array): bigint {
  let result = 0n;
  for (const byte of bytes) {
    result = (result << 8n) | BigInt(byte);
  }
  return result;
}
