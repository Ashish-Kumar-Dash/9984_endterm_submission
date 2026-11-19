// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { gatewayChainParams } from '../app/wallet.ts';

describe('gatewayChainParams', () => {
  it("matches MetaMask's built-in Sepolia symbol, so adding the gateway RPC is not rejected", () => {
    expect(gatewayChainParams(11155111, 'http://127.0.0.1:8545').nativeCurrency.symbol).toBe('SepoliaETH');
  });
  it('uses ETH elsewhere (Anvil)', () => {
    expect(gatewayChainParams(31337, 'http://127.0.0.1:8545').nativeCurrency.symbol).toBe('ETH');
  });
});
