import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import fs from 'node:fs';
import type { Hex, Address } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { approvalDigest as canonicalApprovalDigest } from '@acl/interfaces';
import { computeK5ApprovalDigest } from '../../verifier/src/verifier.ts';

export interface SignRedemptionRequest {
  type: 'SIGN_REDEMPTION';
  chainId: number;
  sessionAddress: Address;
  delegationManagerAddress: Address;
  redemptionCall: { to: Address; value: string; data: Hex };
  approvalDigest: Hex;
  assertionSpecJson: string;
  renderModelJson: string;
  policySnapshot: {
    status: string;
    withinDelegationScope: boolean;
    allowedTarget: Address;
    maxPeriodSpend: string;
    currentPeriodSpend: string;
    requestedAmount: string;
    /**
     * R9 provenance invariants (§5.12, I-E4, v2.1 M3). Mandatory, and each must be asserted `true` by the caller.
     * [S] re-verifies R9 precisely because it does not trust the caller, so an absent field is treated as a failed
     * invariant rather than an unchecked one: optional flags would let a caller skip the check by omission.
     */
    slotsProvenanceOk: boolean;
    selectedByNull: boolean;
    pastedFalse: boolean;
    actModeOrPrescheduled: boolean;
  };
}

let decryptedSessionPrivateKey: Hex | null = null;

export function getDecryptedSessionPrivateKey(): Hex | null {
  return decryptedSessionPrivateKey;
}

/**
 * Derives a 256-bit Key Encryption Key (KEK) from passphrase + salt (§5.12).
 * Uses Node's scrypt (N=131072, r=8, p=1) matching standard memory-hard KDF.
 */
export async function deriveKekFromPassphrase(
  passphrase: string,
  salt: Buffer
): Promise<Buffer> {
  const derived = scryptSync(passphrase, salt, 32, {
    N: 131072,
    r: 8,
    p: 1,
    maxmem: 256 * 1024 * 1024,
  });
  return derived;
}

/**
 * Generates a fresh random 32-byte private key.
 */
export function generateSessionKey(): Hex {
  return `0x${randomBytes(32).toString('hex')}` as Hex;
}

/**
 * Encrypts a private key using AES-256-GCM and writes JSON to filePath.
 */
export function saveEncryptedSessionKey(
  privateKey: Hex,
  kek: Buffer,
  filePath: string
): void {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', kek, iv);
  const rawKeyHex = privateKey.startsWith('0x') ? privateKey.slice(2) : privateKey;
  const encrypted = Buffer.concat([
    cipher.update(Buffer.from(rawKeyHex, 'hex')),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  const blob = {
    iv: `0x${iv.toString('hex')}` as Hex,
    authTag: `0x${authTag.toString('hex')}` as Hex,
    ciphertext: `0x${encrypted.toString('hex')}` as Hex,
  };

  fs.writeFileSync(filePath, JSON.stringify(blob, null, 2), {
    mode: 0o600, // Strict user-only permissions (I-E6)
  });
}

/**
 * Unlocks the AES-256-GCM encrypted session key file using the derived KEK.
 * The raw key stays strictly inside this isolated child process [S] (§5.12).
 */
export function unlockSessionKeyWithKek(
  kek: Buffer,
  encryptedBlob: { iv: Hex; authTag: Hex; ciphertext: Hex }
): void {
  const decipher = createDecipheriv(
    'aes-256-gcm',
    kek,
    Buffer.from(encryptedBlob.iv.slice(2), 'hex')
  );
  decipher.setAuthTag(Buffer.from(encryptedBlob.authTag.slice(2), 'hex'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(encryptedBlob.ciphertext.slice(2), 'hex')),
    decipher.final(),
  ]);
  decryptedSessionPrivateKey = `0x${decrypted.toString('hex')}` as Hex;
}

/**
 * Loads and decrypts an encrypted session key from disk.
 */
export function loadEncryptedSessionKey(kek: Buffer, filePath: string): Hex {
  const content = fs.readFileSync(filePath, 'utf-8');
  const blob = JSON.parse(content);
  unlockSessionKeyWithKek(kek, blob);
  if (!decryptedSessionPrivateKey) {
    throw new Error('FAILED_TO_DECRYPT_SESSION_KEY');
  }
  return decryptedSessionPrivateKey;
}

process.on('message', async (msg: SignRedemptionRequest) => {
  try {
    if (msg.type !== 'SIGN_REDEMPTION') throw new Error('Invalid IPC message type');
    if (!decryptedSessionPrivateKey) throw new Error('SIGNER_LOCKED: Session key not unlocked');

    // 1. Re-verify Policy Snapshot R9 inside [S] (§5.12, I-E4, v2.1 M3)
    if (
      msg.policySnapshot.status !== 'ALLOW_AUTO' ||
      msg.policySnapshot.withinDelegationScope !== true ||
      msg.policySnapshot.slotsProvenanceOk !== true ||
      msg.policySnapshot.selectedByNull !== true ||
      msg.policySnapshot.pastedFalse !== true ||
      msg.policySnapshot.actModeOrPrescheduled !== true
    ) {
      throw new Error('SIGNER_POLICY_REJECT: Request does not satisfy ALLOW_AUTO and R9 conditions (I-E4, v2.1 M3)');
    }

    const postSpend =
      BigInt(msg.policySnapshot.currentPeriodSpend) + BigInt(msg.policySnapshot.requestedAmount);
    if (postSpend > BigInt(msg.policySnapshot.maxPeriodSpend)) {
      throw new Error('SIGNER_CAP_REJECT: Period spend cap exceeded inside signer process');
    }

    // 2. Re-verify Approval Digest (TOCTOU guard inside [S])
    let digestMatches = false;
    const recomputedDigest = computeK5ApprovalDigest(
      msg.chainId,
      msg.sessionAddress,
      [{ to: msg.redemptionCall.to, value: BigInt(msg.redemptionCall.value), data: msg.redemptionCall.data }],
      msg.assertionSpecJson,
      msg.renderModelJson
    );

    if (recomputedDigest.toLowerCase() === msg.approvalDigest.toLowerCase()) {
      digestMatches = true;
    } else {
      try {
        const payload = {
          kind: 'TX' as const,
          chain_id: msg.chainId,
          from: msg.sessionAddress,
          calls: [{ to: msg.redemptionCall.to, value: msg.redemptionCall.value, data: msg.redemptionCall.data }],
        };
        const spec = msg.assertionSpecJson ? JSON.parse(msg.assertionSpecJson) : null;
        const rm = msg.renderModelJson ? JSON.parse(msg.renderModelJson) : null;
        if (rm && canonicalApprovalDigest(payload, spec, rm).toLowerCase() === msg.approvalDigest.toLowerCase()) {
          digestMatches = true;
        }
      } catch {
        // Fall through
      }
    }

    if (!digestMatches) {
      throw new Error('SIGNER_DIGEST_MISMATCH: Payload does not match approved digest');
    }

    // 3. Sign transaction with isolated session EOA
    const account = privateKeyToAccount(decryptedSessionPrivateKey);
    const signedTx = await account.signTransaction({
      chainId: msg.chainId,
      to: msg.delegationManagerAddress,
      value: BigInt(msg.redemptionCall.value),
      data: msg.redemptionCall.data,
    });

    process.send?.({ status: 'SIGNED', rawTransaction: signedTx });
  } catch (err: any) {
    // Never log arguments or secrets (§5.12)
    process.send?.({ status: 'ERROR', error: err.message });
  }
});

/**
 * AnvilTestSigner Guard (§5.12, I-E5):
 * Excluded from production builds and hard-rejects any chainId other than 31337.
 */
export function getAnvilTestSigner(chainId: number, anvilPrivateKey: Hex) {
  if (process.env.BUILD_TARGET !== 'test') {
    throw new Error('SECURITY_VIOLATION: AnvilTestSigner is disabled outside test builds (I-E5).');
  }
  if (chainId !== 31337) {
    throw new Error(`SECURITY_VIOLATION: AnvilTestSigner refuses chainId ${chainId} (must be 31337).`);
  }
  return privateKeyToAccount(anvilPrivateKey);
}

/**
 * SepoliaTestSigner Guard (§5.12):
 * Strictly validates chainId is 11155111 (Sepolia) to prevent accidental mainnet broadcasting.
 */
export function getSepoliaTestSigner(chainId: number, sepoliaPrivateKey: Hex) {
  if (chainId !== 11155111) {
    throw new Error(`SECURITY_VIOLATION: SepoliaTestSigner refuses chainId ${chainId} (must be 11155111).`);
  }
  return privateKeyToAccount(sepoliaPrivateKey);
}

/**
 * Dual-Network Signer Factory:
 * Routes automatically to AnvilTestSigner (31337) or SepoliaTestSigner (11155111).
 */
export function getSignerForNetwork(chainId: number, privateKey: Hex) {
  if (chainId === 31337) {
    return getAnvilTestSigner(chainId, privateKey);
  }
  if (chainId === 11155111) {
    return getSepoliaTestSigner(chainId, privateKey);
  }
  throw new Error(`UNSUPPORTED_NETWORK: Chain ID ${chainId} is not supported. Use 31337 (Anvil) or 11155111 (Sepolia).`);
}
