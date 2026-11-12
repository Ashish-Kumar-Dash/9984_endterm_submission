/**
 * Public capability disclosures for external agents.
 * 
 * Invariant (Privacy & Surface Hardening §5.15):
 * Only public network registry and allowed action types are disclosed here.
 * User private settings (spending limits, daily remaining allowances, hard caps, balances, address book)
 * are NEVER disclosed to external agents.
 */

export interface PublicCapability {
  chains: Array<{ chain_id: number; name: string }>;
  tokens: Array<{ symbol: string; native?: boolean; address?: string; chain_id?: number }>;
  actions: readonly ['TRANSFER_NATIVE', 'TRANSFER_ERC20', 'EXPLAIN'];
  confirmation_required: true;
  auto_sign_allowed: false;
  security_notice: string;
}

export function getPublicCapabilities(): PublicCapability {
  return {
    chains: [
      { chain_id: 31337, name: 'Foundry Anvil Local' },
      { chain_id: 11155111, name: 'Ethereum Sepolia Testnet' },
    ],
    tokens: [
      { symbol: 'ETH', native: true },
      { symbol: 'USDC', address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238', chain_id: 11155111 },
    ],
    // Invariant: APPROVE is strictly excluded from external agent proposable action set
    actions: ['TRANSFER_NATIVE', 'TRANSFER_ERC20', 'EXPLAIN'] as const,
    confirmation_required: true,
    auto_sign_allowed: false,
    security_notice:
      'All transactions proposed by external agents are tagged as AGENT_PROPOSED and require explicit human confirmation at the wallet interface. Auto-signing (Rule R9) is strictly prohibited for external agents.',
  };
}

