import type { Address } from 'viem';
import {
  type UnsignedPayload,
  type DecodedField,
  type SecurityField,
  type RISK_FLAGS,
} from '@acl/interfaces';

export type { DecodedField };
export type RiskFlag = (typeof RISK_FLAGS)[number];

export interface RiskEvaluationConfig {
  configuredChainId: number;
  knownContracts: Address[];
  firstTimeCounterparty?: boolean;
  contractAddresses?: Address[]; // Addresses known to be contracts
  isBatch?: boolean;
}

const CANONICAL_PERMIT2: Address = '0x000000000022d473030f116ddee9f6b43ac78ba3';
const SET_APPROVAL_FOR_ALL_SELECTOR = '0xa22cb463';
const INCREASE_ALLOWANCE_SELECTOR = '0x39509351';
const MAX_UINT96 = (1n << 96n) - 1n;
const MAX_UINT256_THRESHOLD = (1n << 255n);

/**
 * Computes deterministic risk flags for an unsigned payload (§5.5b, §5.10).
 */
export function computeRiskFlags(
  payload: UnsignedPayload,
  config: RiskEvaluationConfig
): RiskFlag[] {
  const flags = new Set<RiskFlag>();
  const knownContractsLower = new Set(config.knownContracts.map((a) => a.toLowerCase()));
  const contractAddrsLower = new Set((config.contractAddresses || []).map((a) => a.toLowerCase()));

  // 1. Chain mismatch
  if (payload.chain_id !== config.configuredChainId) {
    flags.add('CHAIN_MISMATCH');
  }

  // A wallet permission request grants a delegation by definition; its scope is checked by verifyPermission.
  if (payload.kind === 'PERMISSION_REQUEST') {
    flags.add('DELEGATION_GRANT');
    return Array.from(flags);
  }

  if (payload.kind === 'TYPED_DATA') {
    const td = payload.typed_data;
    const domainChainId = td.domain.chainId;
    if (domainChainId !== undefined && Number(domainChainId) !== config.configuredChainId) {
      flags.add('CHAIN_MISMATCH');
    }

    const primaryType = td.primaryType;
    if (primaryType.toLowerCase().includes('permit')) {
      flags.add('PERMIT');
    }
    if (primaryType === 'Authorization') {
      flags.add('EIP7702_AUTHORIZATION');
    }
    if (primaryType === 'Delegation') {
      flags.add('DELEGATION_GRANT');
    }

    const verifyingContract = td.domain.verifyingContract as string | undefined;
    if (verifyingContract) {
      const vcLower = verifyingContract.toLowerCase();
      if (vcLower === CANONICAL_PERMIT2.toLowerCase()) {
        flags.add('PERMIT2');
      }
      if (!knownContractsLower.has(vcLower)) {
        flags.add('UNKNOWN_VERIFYING_CONTRACT');
      }
    }

    // Deadline check in message
    const msg = td.message as Record<string, unknown>;
    const deadlineVal = msg.deadline ?? msg.expiry ?? msg.validUntil;
    if (deadlineVal !== undefined) {
      const deadlineNum = Number(deadlineVal);
      const nowSec = Math.floor(Date.now() / 1000);
      if (deadlineNum > nowSec + 30 * 24 * 3600) {
        flags.add('LONG_DEADLINE');
      }
    }

    if (config.firstTimeCounterparty) {
      flags.add('FIRST_TIME_COUNTERPARTY');
    }

    return Array.from(flags);
  }

  // Transaction or Batch
  const calls = payload.calls;

  // MULTICALL_WRAPPED check: more than 3 calls when not explicitly a batch or calls do not form complete triads
  if (payload.kind === 'BATCH' && !config.isBatch && calls.length > 3) {
    flags.add('MULTICALL_WRAPPED');
  }

  for (const call of calls) {
    const toLower = call.to.toLowerCase();
    const data = call.data;
    const val = BigInt(call.value);

    // UNKNOWN_CONTRACT
    if (data !== '0x' && !knownContractsLower.has(toLower)) {
      flags.add('UNKNOWN_CONTRACT');
    }

    // NATIVE_VALUE_TO_CONTRACT
    if (val > 0n && (contractAddrsLower.has(toLower) || knownContractsLower.has(toLower))) {
      flags.add('NATIVE_VALUE_TO_CONTRACT');
    }

    // Function selector checks
    if (data.length >= 10) {
      const selector = data.slice(0, 10).toLowerCase();

      if (selector === SET_APPROVAL_FOR_ALL_SELECTOR) {
        flags.add('SET_APPROVAL_FOR_ALL');
      }

      if (selector === INCREASE_ALLOWANCE_SELECTOR) {
        flags.add('INCREASE_ALLOWANCE');
      }

      // Check approve(address,uint256) selector: 0x095ea7b3
      if (selector === '0x095ea7b3' && data.length >= 138) {
        try {
          const amountHex = `0x${data.slice(74, 138)}`;
          const amount = BigInt(amountHex);
          if (amount >= MAX_UINT96 || amount >= MAX_UINT256_THRESHOLD) {
            flags.add('UNLIMITED_APPROVAL');
          }
        } catch {
          // ignore parsing error
        }
      }
    }
  }

  if (config.firstTimeCounterparty) {
    flags.add('FIRST_TIME_COUNTERPARTY');
  }

  return Array.from(flags);
}

/**
 * Decodes security-relevant action fields for user presentation (§5.5b).
 * Guarantees every returned DecodedField has a unique key.
 */
export function decodeActionFields(
  payload: UnsignedPayload,
  _registryTokens?: Address[],
  isBatch?: boolean
): DecodedField[] {
  const fields = new Map<SecurityField, DecodedField>();

  fields.set('chain_id', {
    key: 'chain_id',
    canonical: payload.chain_id.toString(),
    display: `Chain ID: ${payload.chain_id}`,
  });

  if (payload.kind === 'PERMISSION_REQUEST') {
    // The scope fields come from verifyPermission, which decodes the request; here only what is plain on its face.
    fields.set('action', { key: 'action', canonical: 'grant_permission', display: 'Grant a spending permission' });
    fields.set('delegate', { key: 'delegate', canonical: payload.request.to.toLowerCase(), display: payload.request.to });
    return Array.from(fields.values());
  }

  if (payload.kind === 'TYPED_DATA') {
    const td = payload.typed_data;
    fields.set('action', {
      key: 'action',
      canonical: td.primaryType.toLowerCase(),
      display: td.primaryType,
    });
    if (td.domain.verifyingContract) {
      const vc = (td.domain.verifyingContract as string).toLowerCase();
      fields.set('verifying_contract', {
        key: 'verifying_contract',
        canonical: vc,
        display: vc,
      });
    }
    const msg = td.message as Record<string, any>;
    if (msg.delegate) {
      fields.set('delegate', {
        key: 'delegate',
        canonical: String(msg.delegate).toLowerCase(),
        display: String(msg.delegate),
      });
    }
    if (msg.spender) {
      fields.set('spender', {
        key: 'spender',
        canonical: String(msg.spender).toLowerCase(),
        display: String(msg.spender),
      });
    }
    if (msg.value || msg.amount) {
      const amt = String(msg.value ?? msg.amount);
      fields.set('amount', {
        key: 'amount',
        canonical: amt,
        display: amt,
      });
    }
    if (msg.deadline || msg.expiry) {
      const dl = String(msg.deadline ?? msg.expiry);
      fields.set('deadline', {
        key: 'deadline',
        canonical: dl,
        display: dl,
      });
    }
    return Array.from(fields.values());
  }

  // Native transfer or ERC20 batch
  const calls = payload.calls;
  if (calls.length === 0) {
    return Array.from(fields.values());
  }

  // If this is a multi-action batch
  if (isBatch || (payload.kind === 'BATCH' && calls.length > 3)) {
    const isTriads = calls.length >= 3 && calls.length % 3 === 0;
    const actionCalls = isTriads
      ? calls.filter((_, idx) => idx % 3 === 1)
      : calls;

    let totalNative = 0n;
    let totalErc20 = 0n;
    let firstRecipient: string | null = null;
    let firstToken: string | null = null;

    for (const call of actionCalls) {
      if (call.data === '0x') {
        totalNative += BigInt(call.value);
        if (!firstRecipient) firstRecipient = call.to.toLowerCase();
      } else if (call.data.startsWith('0xa9059cbb') && call.data.length >= 138) {
        const amt = BigInt(`0x${call.data.slice(74, 138)}`);
        totalErc20 += amt;
        if (!firstRecipient) firstRecipient = `0x${call.data.slice(34, 74)}`.toLowerCase();
        if (!firstToken) firstToken = call.to.toLowerCase();
      } else if (call.data.startsWith('0x095ea7b3') && call.data.length >= 138) {
        if (!firstRecipient) firstRecipient = `0x${call.data.slice(34, 74)}`.toLowerCase();
        if (!firstToken) firstToken = call.to.toLowerCase();
      }
    }

    fields.set('action', {
      key: 'action',
      canonical: 'batch',
      display: `Batch (${actionCalls.length} actions)`,
    });
    if (firstRecipient) {
      fields.set('recipient', {
        key: 'recipient',
        canonical: firstRecipient,
        display: firstRecipient,
      });
    }
    if (firstToken) {
      fields.set('token', {
        key: 'token',
        canonical: firstToken,
        display: firstToken,
      });
    } else if (totalNative > 0n) {
      fields.set('token', {
        key: 'token',
        canonical: 'eth',
        display: 'ETH',
      });
    }
    const displayAmount = (totalErc20 > 0n ? totalErc20 : totalNative).toString();
    if (displayAmount !== '0') {
      fields.set('amount', {
        key: 'amount',
        canonical: displayAmount,
        display: displayAmount,
      });
    }
    return Array.from(fields.values());
  }

  // If batch with assertPre/action/assertPost, find the main action call
  const actionCall = calls.length === 3 ? calls[1] : calls[0];
  if (!actionCall) {
    return Array.from(fields.values());
  }

  if (actionCall.data === '0x') {
    // Native transfer
    fields.set('action', {
      key: 'action',
      canonical: 'transfer_native',
      display: 'Native ETH Transfer',
    });
    // Which asset moves, as for an ERC-20 transfer: the screen must show every security field (G8).
    fields.set('token', {
      key: 'token',
      canonical: 'eth',
      display: 'ETH',
    });
    fields.set('recipient', {
      key: 'recipient',
      canonical: actionCall.to.toLowerCase(),
      display: actionCall.to,
    });
    fields.set('amount', {
      key: 'amount',
      canonical: actionCall.value,
      display: actionCall.value,
    });
  } else if (actionCall.data.startsWith('0xa9059cbb')) {
    // transfer(address,uint256)
    const recipient = `0x${actionCall.data.slice(34, 74)}`.toLowerCase();
    const amount = BigInt(`0x${actionCall.data.slice(74, 138)}`).toString();
    fields.set('action', {
      key: 'action',
      canonical: 'transfer_erc20',
      display: 'ERC-20 Transfer',
    });
    fields.set('token', {
      key: 'token',
      canonical: actionCall.to.toLowerCase(),
      display: actionCall.to,
    });
    fields.set('recipient', {
      key: 'recipient',
      canonical: recipient,
      display: recipient,
    });
    fields.set('amount', {
      key: 'amount',
      canonical: amount,
      display: amount,
    });
  } else if (actionCall.data.startsWith('0x095ea7b3')) {
    // approve(address,uint256)
    const spender = `0x${actionCall.data.slice(34, 74)}`.toLowerCase();
    const amount = BigInt(`0x${actionCall.data.slice(74, 138)}`).toString();
    const isRevoke = amount === '0';
    fields.set('action', {
      key: 'action',
      canonical: isRevoke ? 'revoke_approval' : 'approve',
      display: isRevoke ? 'Revoke Approval' : 'Approve Spender',
    });
    fields.set('token', {
      key: 'token',
      canonical: actionCall.to.toLowerCase(),
      display: actionCall.to,
    });
    fields.set('spender', {
      key: 'spender',
      canonical: spender,
      display: spender,
    });
    fields.set('allowance', {
      key: 'allowance',
      canonical: amount,
      display: amount,
    });
  } else {
    fields.set('action', {
      key: 'action',
      canonical: 'contract_call',
      display: 'Contract Call',
    });
    fields.set('recipient', {
      key: 'recipient',
      canonical: actionCall.to.toLowerCase(),
      display: actionCall.to,
    });
  }

  return Array.from(fields.values());
}
