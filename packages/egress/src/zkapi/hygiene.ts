import { isAddressEqual, type Address } from 'viem';

export interface DepositHygieneCheck {
  safe: boolean;
  isMainWalletFunding: boolean;
  warning?: string;
  publicDisclosureText: string;
}

/**
 * Validates deposit hygiene before funding zkAPI credit vault (§5.14, Non-negotiable invariant 5).
 * Warns the user when trying to fund from the primary wallet, and emphasizes that the
 * deposit transaction is fully public on Ethereum.
 */
export function checkDepositHygiene(
  fromAddress: string,
  mainWalletAddress?: string
): DepositHygieneCheck {
  const publicDisclosureText =
    'PUBLIC ON-CHAIN ACTION: The vault deposit is an immutable on-chain Ethereum transaction. ' +
    'The funding address, deposit amount, and commitment leaf are visible to all chain observers.';

  if (!mainWalletAddress) {
    return {
      safe: true,
      isMainWalletFunding: false,
      publicDisclosureText,
    };
  }

  const isMain = isAddressEqual(fromAddress as Address, mainWalletAddress as Address);

  if (isMain) {
    return {
      safe: false,
      isMainWalletFunding: true,
      warning:
        'DEPOSIT_HYGIENE_WARNING: You are funding zkAPI credits from your primary wallet. ' +
        'While zkAPI decouples individual API calls, the initial deposit remains publicly linked ' +
        'to your wallet address on Ethereum. For strict financial privacy, use a dedicated, ' +
        'unlinked test account to fund the vault.',
      publicDisclosureText,
    };
  }

  return {
    safe: true,
    isMainWalletFunding: false,
    publicDisclosureText,
  };
}

