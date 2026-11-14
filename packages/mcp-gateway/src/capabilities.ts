/**
 * Public capability disclosures for external agents.
 *
 * Invariant (Privacy & Surface Hardening §5.15):
 * Only public network registry and allowed action types are disclosed here.
 * User private settings (spending limits, daily remaining allowances, hard caps, balances, address book)
 * are NEVER disclosed to external agents.
 */
import { SUPPORTED_NETWORKS } from '@acl/config';

export interface PublicCapability {
  chains: Array<{ chain_id: number; name: string }>;
  tokens: Array<{ symbol: string; native?: boolean; address?: string; chain_id?: number }>;
  actions: readonly ['TRANSFER_NATIVE', 'TRANSFER_ERC20', 'EXPLAIN'];
  confirmation_required: true;
  auto_sign_allowed: false;
  security_notice: string;
}

export function getPublicCapabilities(): PublicCapability {
  const chains = Object.values(SUPPORTED_NETWORKS).map((n) => ({
    chain_id: n.chainId,
    name: n.name,
  }));

  const tokens: PublicCapability['tokens'] = [{ symbol: 'ETH', native: true }];
  for (const net of Object.values(SUPPORTED_NETWORKS)) {
    for (const meta of Object.values(net.registryTokens)) {
      if (meta.symbol === 'USDC') {
        tokens.push({ symbol: meta.symbol, address: meta.address, chain_id: net.chainId });
      }
    }
  }

  return {
    chains,
    tokens,
    // Invariant: APPROVE is strictly excluded from external agent proposable action set
    actions: ['TRANSFER_NATIVE', 'TRANSFER_ERC20', 'EXPLAIN'] as const,
    confirmation_required: true,
    auto_sign_allowed: false,
    security_notice:
      'All transactions proposed by external agents are tagged as AGENT_PROPOSED and require explicit human confirmation at the wallet interface. Auto-signing (Rule R9) is strictly prohibited for external agents.',
  };
}
