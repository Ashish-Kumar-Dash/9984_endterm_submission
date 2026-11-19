// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { gatewayChainParams, manualGatewaySteps, useLocalGateway } from '../app/wallet.ts';

const RPC = 'http://127.0.0.1:8545';
// The two messages metamask-extension returns for its built-in Sepolia (ticker "SepoliaETH").
const MISMATCH = 'nativeCurrency.symbol does not match currency symbol for a network the user already has added with the same chainId. Received:\nETH';
const TOO_LONG = "Expected 1-6 character string 'nativeCurrency.symbol'. Received:\nSepoliaETH";

describe('local gateway on a network MetaMask already has', () => {
  it('sends a 1-6 character symbol', () => {
    const s = gatewayChainParams(11155111, RPC).nativeCurrency.symbol;
    expect(s.length).toBeGreaterThanOrEqual(1);
    expect(s.length).toBeLessThanOrEqual(6);
  });

  it.each([MISMATCH, TOO_LONG])('turns %j into manual steps naming the RPC URL', (msg) => {
    const steps = manualGatewaySteps(msg, 11155111, RPC);
    expect(steps).toContain('Sepolia');
    expect(steps).toContain(RPC);
  });

  it('leaves other errors alone', () => {
    expect(manualGatewaySteps('Internal JSON-RPC error.', 11155111, RPC)).toBeNull();
  });

  it('useLocalGateway returns the steps when MetaMask refuses with the symbol mismatch', async () => {
    (window as any).ethereum = { request: async () => { throw { code: -32602, message: MISMATCH }; } };
    const r = await useLocalGateway(11155111, RPC);
    expect('error' in r && r.error).toContain('add the RPC URL http://127.0.0.1:8545');
  });
});
