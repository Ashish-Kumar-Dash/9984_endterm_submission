import { randomBytes } from 'node:crypto';
import {
  type Hex,
  toHex,
  keccak256,
  encodePacked,
} from 'viem';

export interface ZkApiNote {
  id: string;
  secret: Hex;
  nullifierSecret: Hex;
  amountWei: bigint;
  leafIndex: number | null;
  commitment: Hex;
  nullifier: Hex | null;
  spent: boolean;
  createdAt: number;
}

/**
 * Derives the cryptographic commitment for a note.
 * In production/mainnet this uses Poseidon(secret, nullifierSecret, amount).
 * In EVM-compatible execution, keccak256(abi.encodePacked(...)) preserves
 * collision-resistance and one-way hiding on-chain.
 */
export function deriveCommitment(
  secret: Hex,
  nullifierSecret: Hex,
  amountWei: bigint
): Hex {
  return keccak256(
    encodePacked(
      ['bytes32', 'bytes32', 'uint256'],
      [secret, nullifierSecret, amountWei]
    )
  );
}

/**
 * Derives the nullifier for an unspent note given its vault leaf index.
 * Nullifier = H(nullifierSecret, leafIndex).
 */
export function deriveNullifier(
  nullifierSecret: Hex,
  leafIndex: number
): Hex {
  return keccak256(
    encodePacked(
      ['bytes32', 'uint32'],
      [nullifierSecret, leafIndex]
    )
  );
}

export interface CreateNoteOptions {
  secret?: Hex;
  nullifierSecret?: Hex;
  now?: number;
}

/**
 * Creates a new private note held strictly on the local machine.
 * Note secrets MUST NEVER cross into model context, prompts, or external logs.
 */
export function createNote(
  amountWei: bigint,
  opts: CreateNoteOptions = {}
): ZkApiNote {
  if (amountWei <= 0n) {
    throw new Error('Note amount must be strictly greater than 0');
  }

  const secret = opts.secret ?? (toHex(randomBytes(32)) as Hex);
  const nullifierSecret = opts.nullifierSecret ?? (toHex(randomBytes(32)) as Hex);
  const commitment = deriveCommitment(secret, nullifierSecret, amountWei);

  return {
    id: commitment.slice(0, 18),
    secret,
    nullifierSecret,
    amountWei,
    leafIndex: null,
    commitment,
    nullifier: null,
    spent: false,
    createdAt: opts.now ?? Date.now(),
  };
}

/**
 * Attaches the confirmed vault leaf index to a note and derives its active nullifier.
 */
export function bindNoteLeafIndex(note: ZkApiNote, leafIndex: number): ZkApiNote {
  if (leafIndex < 0) {
    throw new Error('Invalid leaf index: must be non-negative');
  }
  const nullifier = deriveNullifier(note.nullifierSecret, leafIndex);
  return {
    ...note,
    leafIndex,
    nullifier,
  };
}

