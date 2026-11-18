import { decodeFunctionData, type Address, type Hex } from 'viem';
import { OUTCOME_ASSERTIONS_ABI } from '../../builder/src/builder.ts';
import {
  SECURITY_FIELDS,
  type UnsignedPayload,
  type DecodedField,
  type SecurityField,
  type RISK_FLAGS,
} from '@acl/interfaces';

export type { DecodedField };
export type RiskFlag = (typeof RISK_FLAGS)[number];

/** The decoded-field keys for a batch's actions, in call order (`item_1`, `item_2`, ...). */
export const BATCH_ITEM_FIELDS: readonly SecurityField[] = SECURITY_FIELDS.filter((f) => f.startsWith('item_'));

/** One action of a batch, read from its calldata alone. `token` is 'eth' or a lower-case contract address. */
export interface BatchAction {
  kind: 'transfer_native' | 'transfer_erc20' | 'approve' | 'unknown';
  token: string;
  /** Recipient, or spender for an approve; the call target for an unknown call. Lower case. */
  counterparty: string;
  /** Base units moved or allowed; the call's ETH value for an unknown call. */
  amount: string;
  /** The 4-byte selector of an unknown call. */
  selector?: string;
}

const isAssertionCall = (data: string): boolean => {
  try {
    const { functionName } = decodeFunctionData({ abi: OUTCOME_ASSERTIONS_ABI, data: data as Hex });
    return functionName === 'assertPre' || functionName === 'assertPost';
  } catch {
    return false;
  }
};

/** An ABI word holding an address: 12 zero bytes, then the address. */
const wordAddress = (word: string): string | null => (/^0{24}[0-9a-f]{40}$/.test(word) ? `0x${word.slice(24)}` : null);

/**
 * The actions of a batch's calls, in order, from the calldata alone. `assertPre` and `assertPost` calls are left out:
 * they move nothing, and K4 (`checkK4AssertionPresent`) fails a batch whose assertion calls go anywhere but the
 * configured assertion contract, so a verified batch cannot hide an action behind that selector. Anything that is not
 * exactly a native transfer, an ERC-20 `transfer` or an `approve` is an `unknown` action, listed rather than dropped.
 */
export function batchActions(calls: ReadonlyArray<{ to: string; value: string | bigint; data: string }>): BatchAction[] {
  const out: BatchAction[] = [];
  for (const c of calls) {
    if (isAssertionCall(c.data)) continue;
    const to = c.to.toLowerCase();
    const value = BigInt(c.value);
    const data = c.data.toLowerCase();
    if (data === '0x' || data === '') {
      out.push({ kind: 'transfer_native', token: 'eth', counterparty: to, amount: value.toString() });
      continue;
    }
    const selector = data.slice(0, 10);
    const party = data.length === 138 ? wordAddress(data.slice(10, 74)) : null;
    if (value === 0n && party && (selector === '0xa9059cbb' || selector === '0x095ea7b3')) {
      out.push({ kind: selector === '0xa9059cbb' ? 'transfer_erc20' : 'approve', token: to, counterparty: party, amount: BigInt(`0x${data.slice(74, 138)}`).toString() });
      continue;
    }
    out.push({ kind: 'unknown', token: to, counterparty: to, amount: value.toString(), selector });
  }
  return out;
}

/** `kind|token|counterparty|amount`: the canonical value of a batch item field. */
export const batchItemCanonical = (a: BatchAction): string => [a.kind, a.token, a.counterparty, a.amount].join('|');

/** The reverse of `batchItemCanonical`, or null for anything else. */
export function parseBatchItemCanonical(canonical: string): BatchAction | null {
  const [kind, token, counterparty, amount, ...rest] = canonical.split('|');
  if (rest.length || !kind || !token || !counterparty || !amount || !/^\d+$/.test(amount)) return null;
  if (kind !== 'transfer_native' && kind !== 'transfer_erc20' && kind !== 'approve' && kind !== 'unknown') return null;
  return { kind, token, counterparty, amount };
}

/** The item in words, in base units. The orchestrator puts amounts in the token's own units when it knows the token. */
export function batchItemDisplay(a: BatchAction): string {
  if (a.kind === 'transfer_native') return `Send ${a.amount} wei (ETH) to ${a.counterparty}`;
  if (a.kind === 'transfer_erc20') return `Send ${a.amount} base units of token ${a.token} to ${a.counterparty}`;
  if (a.kind === 'approve') return `Allow ${a.counterparty} to spend ${a.amount} base units of token ${a.token}`;
  return `Unknown call to ${a.counterparty} (selector ${a.selector ?? '?'}, ${a.amount} wei)`;
}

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

  // A multi-action batch: one field per action, so the screen shows every counterparty, token and amount it moves.
  // A summary (the first recipient, an amount summed across tokens) would let the user approve calls they never saw.
  if (isBatch || (payload.kind === 'BATCH' && calls.length > 3)) {
    const actions = batchActions(calls);
    fields.set('action', {
      key: 'action',
      canonical: 'batch',
      display: `Batch (${actions.length} actions)`,
    });
    actions.slice(0, BATCH_ITEM_FIELDS.length).forEach((a, i) => {
      const key = BATCH_ITEM_FIELDS[i]!;
      fields.set(key, { key, canonical: batchItemCanonical(a), display: batchItemDisplay(a) });
    });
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
