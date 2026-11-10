import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  Address,
  Hex,
  decodeFunctionData,
  hashTypedData,
  keccak256,
  encodeAbiParameters,
  parseAbiParameters,
  toBytes,
  concatHex,
} from 'viem';
import { TypedDataEncoder } from 'ethers';
import { ERC20_ABI, CallObject } from '../../builder/src/builder.js';

const execFileAsync = promisify(execFile);

/**
 * K1 Second Decoder: Foundry `cast calldata-decode` subprocess (Rust implementation).
 * Enforces v2.1 M2 hygiene: only bundled registry signatures, zero network/4byte access, ETH_RPC_URL stripped.
 */
export async function decodeWithCastSubprocess(
  signatureFromRegistry: string, // e.g., "transfer(address,uint256)"
  calldata: Hex
): Promise<string[]> {
  const sanitizedEnv = { ...process.env };
  delete sanitizedEnv.ETH_RPC_URL;
  delete sanitizedEnv.ETHERSCAN_API_KEY;

  try {
    const { stdout } = await execFileAsync(
      'cast',
      ['calldata-decode', '--', signatureFromRegistry, calldata],
      {
        env: sanitizedEnv,
        timeout: 3000,
      }
    );

    return stdout
      .trim()
      .split('\n')
      .map((line) => line.trim().split(' ')[0]); // Strip cast's "[1.5e7]" scientific suffix
  } catch (err: any) {
    throw new Error(`CAST_DECODE_FAILED: ${err.message}`);
  }
}

/**
 * K1 N-Version Calldata Verification (viem vs. Foundry cast)
 */
export async function verifyK1Calldata(
  actionCall: CallObject,
  expectedAction: 'TRANSFER_NATIVE' | 'TRANSFER_ERC20' | 'APPROVE' | 'REVOKE_APPROVAL',
  expectedToken: Address,
  expectedTarget: Address,
  expectedAmount: bigint
): Promise<{ k1Pass: boolean; castDecodeMatch: boolean; reason?: string }> {
  if (expectedAction === 'TRANSFER_NATIVE') {
    const ok =
      actionCall.to.toLowerCase() === expectedTarget.toLowerCase() &&
      actionCall.value === expectedAmount &&
      actionCall.data === '0x';
    return { k1Pass: ok, castDecodeMatch: ok, reason: ok ? undefined : 'Native transfer mismatch' };
  }

  if (actionCall.to.toLowerCase() !== expectedToken.toLowerCase() || actionCall.value !== 0n) {
    return { k1Pass: false, castDecodeMatch: false, reason: 'ERC-20 contract target or value mismatch' };
  }

  // 1. Primary Decode: viem (TypeScript)
  const viemDecoded = decodeFunctionData({
    abi: ERC20_ABI,
    data: actionCall.data,
  });
  const [viemTarget, viemAmount] = viemDecoded.args as [Address, bigint];

  // 2. Secondary Decode: Foundry `cast` (Rust binary) with bundled registry signature
  const registrySig =
    expectedAction === 'TRANSFER_ERC20'
      ? 'transfer(address,uint256)'
      : 'approve(address,uint256)';
  
  let castDecodeMatch = false;
  try {
    const castLines = await decodeWithCastSubprocess(registrySig, actionCall.data);
    const castTarget = castLines[0] as Address;
    const castAmount = BigInt(castLines[1]);

    castDecodeMatch =
      viemTarget.toLowerCase() === castTarget.toLowerCase() && viemAmount === castAmount;
  } catch (castErr) {
    // If cast binary is not installed in the current environment, record mismatch
    castDecodeMatch = false;
  }

  const expectedEffAmount = expectedAction === 'REVOKE_APPROVAL' ? 0n : expectedAmount;
  const matchesIntent =
    viemTarget.toLowerCase() === expectedTarget.toLowerCase() &&
    viemAmount === expectedEffAmount;

  return {
    k1Pass: castDecodeMatch && matchesIntent,
    castDecodeMatch,
    reason: !castDecodeMatch
      ? 'N-version decode mismatch between viem and Foundry cast (or cast binary unavailable)!'
      : !matchesIntent
      ? 'Decoded parameters do not match resolved intent!'
      : undefined,
  };
}

/**
 * K1 N-Version EIP-712 Typed Data Digest Verification (v2.1 M2: viem vs. ethers v6 TypedDataEncoder)
 */
export function verifyK1TypedDataDigest(typedData: {
  domain: Record<string, any>;
  types: Record<string, Array<{ name: string; type: string }>>;
  primaryType: string;
  message: Record<string, any>;
}): { k1Pass: boolean; digest: Hex } {
  const viemDigest = hashTypedData(typedData as any);

  const typesWithoutDomain = { ...typedData.types };
  delete typesWithoutDomain.EIP712Domain;
  const ethersDigest = TypedDataEncoder.hash(
    typedData.domain,
    typesWithoutDomain,
    typedData.message
  ) as Hex;

  if (viemDigest.toLowerCase() !== ethersDigest.toLowerCase()) {
    throw new Error('K1_TYPED_DATA_MISMATCH: viem and ethers v6 EIP-712 digests disagree!');
  }
  return { k1Pass: true, digest: viemDigest };
}

/**
 * K5 Approval Digest (§5.11):
 * approval_digest = keccak256(canonical(chainId, from, calls[(to, value, data)]) || keccak(assertion_spec) || keccak(render_model))
 */
export function computeK5ApprovalDigest(
  chainId: number,
  from: Address,
  calls: CallObject[],
  assertionSpecCanonicalJson: string,
  renderModelCanonicalJson: string
): Hex {
  const encodedCalls = encodeAbiParameters(
    parseAbiParameters('uint256 chainId, address from, (address to, uint256 value, bytes data)[] calls'),
    [BigInt(chainId), from, calls]
  );
  const callsHash = keccak256(encodedCalls);
  const assertionHash = keccak256(toBytes(assertionSpecCanonicalJson));
  const renderHash = keccak256(toBytes(renderModelCanonicalJson));

  return keccak256(concatHex([callsHash, assertionHash, renderHash]));
}

