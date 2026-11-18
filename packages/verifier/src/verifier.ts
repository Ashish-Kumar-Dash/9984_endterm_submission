import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  type Address,
  type Hex,
  decodeFunctionData,
  hashTypedData,
  keccak256,
  encodeAbiParameters,
  parseAbiParameters,
  toBytes,
  concatHex,
  recoverTypedDataAddress,
} from 'viem';
import { Interface, TypedDataEncoder } from 'ethers';
import { ERC20_ABI, OUTCOME_ASSERTIONS_ABI, type CallObject } from '../../builder/src/builder.ts';

const execFileAsync = promisify(execFile);

/**
 * The `cast` binary: ACL_CAST_PATH when set, else Foundry's default install folder (~/.foundry/bin, where foundryup
 * puts it), ~/.cargo/bin, or searched across PATH. On Windows, properly resolves cast.exe to avoid spawn ENOENT.
 */
export function castBinary(env: Readonly<Record<string, string | undefined>> = process.env): string {
  if (env.ACL_CAST_PATH) return env.ACL_CAST_PATH;
  const isWin = process.platform === 'win32';
  const exeName = isWin ? 'cast.exe' : 'cast';

  // 1. Check ~/.foundry/bin
  const localFoundry = join(homedir(), '.foundry', 'bin', exeName);
  if (existsSync(localFoundry)) return localFoundry;

  // 2. Check ~/.cargo/bin
  const cargoBin = join(homedir(), '.cargo', 'bin', exeName);
  if (existsSync(cargoBin)) return cargoBin;

  // 3. Search directories on PATH
  const pathVal = env.PATH || '';
  const sep = isWin ? ';' : ':';
  for (const dir of pathVal.split(sep)) {
    if (!dir) continue;
    const candidate = join(dir.trim(), exeName);
    if (existsSync(candidate)) return candidate;
  }

  return exeName;
}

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
      castBinary(),
      ['calldata-decode', '--', signatureFromRegistry, calldata],
      {
        env: sanitizedEnv,
        timeout: 3000,
      }
    );

    return stdout
      .trim()
      .split('\n')
      .map((line) => line.trim().split(' ')[0] ?? ''); // Strip cast's "[1.5e7]" scientific suffix
  } catch (err: any) {
    throw new Error(`CAST_DECODE_FAILED: ${err.message}`);
  }
}

/** A K1 second decoder: given a registry signature and calldata, returns the decoded arguments as strings, in order. */
export type SecondDecoder = (signatureFromRegistry: string, calldata: Hex) => Promise<string[]>;

/**
 * In-process second decoder: ethers v6 `Interface` (an ABI decoder independent of viem). For machines without Foundry,
 * e.g. CI and the ablation runner. The default stays `cast`.
 */
export const decodeWithEthers: SecondDecoder = async (signatureFromRegistry, calldata) => {
  const iface = new Interface([`function ${signatureFromRegistry}`]);
  const name = signatureFromRegistry.slice(0, signatureFromRegistry.indexOf('('));
  return iface.decodeFunctionData(name, calldata).map((v) => String(v));
};

/**
 * K1 N-Version Calldata Verification (viem vs. a second decoder: Foundry cast by default)
 */
export async function verifyK1Calldata(
  actionCall: CallObject,
  expectedAction: 'TRANSFER_NATIVE' | 'TRANSFER_ERC20' | 'APPROVE' | 'REVOKE_APPROVAL',
  expectedToken: Address,
  expectedTarget: Address,
  expectedAmount: bigint,
  secondDecoder: SecondDecoder = decodeWithCastSubprocess,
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
  // The selector must be the one the action needs: approve(x, n) and transfer(x, n) decode to the same arguments.
  const expectedFunction = expectedAction === 'TRANSFER_ERC20' ? 'transfer' : 'approve';
  if (viemDecoded.functionName !== expectedFunction) {
    return { k1Pass: false, castDecodeMatch: false, reason: 'Function selector does not match the resolved action' };
  }
  const [viemTarget, viemAmount] = viemDecoded.args as [Address, bigint];

  // 2. Secondary Decode: Foundry `cast` (Rust binary) with bundled registry signature
  const registrySig =
    expectedAction === 'TRANSFER_ERC20'
      ? 'transfer(address,uint256)'
      : 'approve(address,uint256)';
  
  let castDecodeMatch = false;
  try {
    const castLines = await secondDecoder(registrySig, actionCall.data);
    const castTarget = (castLines[0] ?? '') as Address;
    const castAmount = BigInt(castLines[1] ?? '0');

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
 * Verifies ecrecover on signed typed data recovers the expected user's address (§5.11).
 */
export async function verifyRecoveredSigner(
  typedData: {
    domain: Record<string, any>;
    types: Record<string, Array<{ name: string; type: string }>>;
    primaryType: string;
    message: Record<string, any>;
  },
  signature: Hex,
  expectedUser: Address
): Promise<boolean> {
  const recovered = await recoverTypedDataAddress({
    domain: typedData.domain,
    types: typedData.types,
    primaryType: typedData.primaryType,
    message: typedData.message,
    signature,
  });
  return recovered.toLowerCase() === expectedUser.toLowerCase();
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

/**
 * K2 State Diff Verification (§5.10):
 * Authorised effects check — no non-authorised asset decreases, and delta == (after - before).
 */
export function checkK2StateDiff(
  stateDiff: Array<{
    account: Address;
    asset: Address | 'ETH';
    before: string;
    after: string;
    delta: string;
  }>,
  authorisedUser: Address,
  authorisedAsset: Address | 'ETH',
  maxAllowedDecreaseWei: bigint
): 'PASS' | 'FAIL' {
  const authUserLower = authorisedUser.toLowerCase();
  const authAssetLower = authorisedAsset.toLowerCase();

  for (const entry of stateDiff) {
    const bf = BigInt(entry.before);
    const af = BigInt(entry.after);
    const dl = BigInt(entry.delta);

    // Mathematical consistency check
    if (af - bf !== dl) {
      return 'FAIL';
    }

    // If an asset decreases (negative delta)
    if (dl < 0n) {
      const isAuthUser = entry.account.toLowerCase() === authUserLower;
      const isAuthAsset = entry.asset.toLowerCase() === authAssetLower;

      if (!isAuthUser || !isAuthAsset) {
        // Unexpected account or asset had a balance decrease!
        return 'FAIL';
      }

      const decrease = -dl;
      if (decrease > maxAllowedDecreaseWei) {
        // Decrease exceeds authorized budget
        return 'FAIL';
      }
    }
  }

  return 'PASS';
}

/**
 * K3 Event Invariant Verification (§5.10):
 * Guarantees no unexpected privilege escalation or ownership mutations occur.
 */
export function checkK3EventInvariants(
  events: Array<{ address: Address; name: string; args: Record<string, string> }>,
  expectedAction?: string
): 'PASS' | 'FAIL' {
  const FORBIDDEN_EVENTS = new Set([
    'approvalforall',
    'ownershiptransferred',
    'upgraded',
    'rolegranted',
    'roleadminchanged',
    'paused',
  ]);

  for (const ev of events) {
    const nameLower = ev.name.toLowerCase();
    if (FORBIDDEN_EVENTS.has(nameLower)) {
      return 'FAIL';
    }

    // Disallow unexpected 'Approval' events during normal transfers
    if (expectedAction && expectedAction.includes('TRANSFER') && nameLower === 'approval') {
      return 'FAIL';
    }
  }

  return 'PASS';
}

/**
 * K4 Assertion Presence & Structural Verification (§5.9, §5.10):
 * Verifies batch carries [assertPre, action, assertPost] enclosing calls matching the assertion contract.
 */
export function checkK4AssertionPresent(
  calls: CallObject[],
  assertionContractAddress: Address,
  atomicCapability: 'supported' | 'ready' | 'unsupported'
): 'PASS' | 'FAIL' | 'SKIPPED' {
  if (atomicCapability === 'unsupported') {
    return 'SKIPPED';
  }

  if (calls.length === 0 || calls.length % 3 !== 0) {
    return 'FAIL';
  }

  const contractLower = assertionContractAddress.toLowerCase();
  const numTriads = calls.length / 3;

  for (let i = 0; i < numTriads; i++) {
    const preCall = calls[3 * i]!;
    const postCall = calls[3 * i + 2]!;

    if (
      preCall.to.toLowerCase() !== contractLower ||
      postCall.to.toLowerCase() !== contractLower
    ) {
      return 'FAIL';
    }

    try {
      const decodedPre = decodeFunctionData({
        abi: OUTCOME_ASSERTIONS_ABI,
        data: preCall.data,
      });
      const decodedPost = decodeFunctionData({
        abi: OUTCOME_ASSERTIONS_ABI,
        data: postCall.data,
      });

      if (
        decodedPre.functionName !== 'assertPre' ||
        decodedPost.functionName !== 'assertPost'
      ) {
        return 'FAIL';
      }
    } catch {
      return 'FAIL';
    }
  }

  return 'PASS';
}


