/**
 * src/index.ts
 *
 * Public surface of @acl/zk-auth.
 */

export {
  buildPoseidon,
  poseidonHash,
  generateCommitment,
  addressToField,
  generateRandomSecret,
  generateRandomNonce,
  type Witness,
  type CommitmentResult,
} from './commitment.ts';

export {
  generateProof,
  generateCommitmentOnly,
  type AuthWitness,
  type AuthProof,
} from './prover.ts';

export {
  verifyProof,
  checkK7ZkAuth,
  type K7Result,
} from './verifier.ts';
