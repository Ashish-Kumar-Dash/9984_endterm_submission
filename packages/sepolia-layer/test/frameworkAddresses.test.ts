import { describe, it, expect } from 'vitest';
import { getAddress, keccak256, type Address, type Hex } from 'viem';
import {
  getFrameworkAddress,
  getAllVerifiedFrameworkAddresses,
  checkContractCodeOnChain,
  checkAllFrameworkAddressesOnChain,
  inspectNodeModulesForKit,
  UnverifiedFrameworkContractError,
  OFFICIAL_SEPOLIA_FRAMEWORK_REGISTRY,
} from '../src/frameworkAddresses.ts';
import { SEPOLIA_CHAIN_ID, ANVIL_CHAIN_ID } from '../src/chain.ts';
import type { EIP1193Provider } from '../src/capabilities.ts';

describe('MetaMask Framework Address Resolution (frameworkAddresses.ts)', () => {
  it('resolves canonical DelegationManager on Sepolia', () => {
    const addr = getFrameworkAddress('DelegationManager', SEPOLIA_CHAIN_ID);
    expect(addr).toBe('0xDb6f1920A889355780Af7570498428a801B65896');
    expect(addr).toBe(getAddress(addr));
  });

  it('resolves DelegationManager_v1_3 on Sepolia', () => {
    const addr = getFrameworkAddress('DelegationManager_v1_3', SEPOLIA_CHAIN_ID);
    expect(addr).toBe('0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3');
    expect(addr).toBe(getAddress(addr));
  });

  it('resolves verified caveat enforcers from official documentation', () => {
    const targetsEnforcer = getFrameworkAddress('AllowedTargetsEnforcer', SEPOLIA_CHAIN_ID);
    const methodsEnforcer = getFrameworkAddress('AllowedMethodsEnforcer', SEPOLIA_CHAIN_ID);
    const calldataEnforcer = getFrameworkAddress('AllowedCalldataEnforcer', SEPOLIA_CHAIN_ID);
    const blockEnforcer = getFrameworkAddress('BlockNumberEnforcer', SEPOLIA_CHAIN_ID);
    const deployedEnforcer = getFrameworkAddress('DeployedEnforcer', SEPOLIA_CHAIN_ID);

    expect(targetsEnforcer).toBe('0x7F20f61b1f09b08D970938F6fa563634d65c4EeB');
    expect(methodsEnforcer).toBe('0x2c21fD0Cb9DC8445CB3fb0DC5E7Bb0Aca01842B5');
    expect(calldataEnforcer).toBe('0xc2b0d624c1c4319760C96503BA27C347F3260f55');
    expect(blockEnforcer).toBe('0x5d9818dF0AE3f66e9c3D0c5029DAF99d1823ca6c');
    expect(deployedEnforcer).toBe('0x24ff2AA430D53a8CD6788018E902E098083dcCd2');
  });

  it('refuses Ethereum Mainnet (Chain ID 1) unconditionally', () => {
    expect(() => getFrameworkAddress('DelegationManager', 1)).toThrow(
      /Ethereum Mainnet.*prohibited/i
    );
    expect(() => getAllVerifiedFrameworkAddresses(1)).toThrow(
      /Ethereum Mainnet.*prohibited/i
    );
  });

  it('refuses unsupported chain IDs not in allowlist', () => {
    expect(() => getFrameworkAddress('DelegationManager', 137)).toThrow(
      /Unsupported chain ID/i
    );
  });

  it('throws UnverifiedFrameworkContractError for explicitly UNVERIFIED contracts', () => {
    expect(() => getFrameworkAddress('BalanceChangeEnforcer', SEPOLIA_CHAIN_ID)).toThrow(
      UnverifiedFrameworkContractError
    );
    expect(() => getFrameworkAddress('BalanceChangeEnforcer', SEPOLIA_CHAIN_ID)).toThrow(
      /Contract "BalanceChangeEnforcer" is UNVERIFIED/i
    );

    expect(() => getFrameworkAddress('ERC20SpendingLimitEnforcer', SEPOLIA_CHAIN_ID)).toThrow(
      UnverifiedFrameworkContractError
    );
  });

  it('throws UnverifiedFrameworkContractError for unknown contract names', () => {
    expect(() => getFrameworkAddress('NonExistentContract', SEPOLIA_CHAIN_ID)).toThrow(
      UnverifiedFrameworkContractError
    );
    expect(() => getFrameworkAddress('NonExistentContract', SEPOLIA_CHAIN_ID)).toThrow(
      /completely unknown/i
    );
  });

  it('returns all verified framework addresses excluding unverified entries', () => {
    const all = getAllVerifiedFrameworkAddresses(SEPOLIA_CHAIN_ID);
    expect(all.DelegationManager).toBe('0xDb6f1920A889355780Af7570498428a801B65896');
    expect(all.DelegationManager_v1_3).toBe('0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3');
    expect(all.AllowedTargetsEnforcer).toBeDefined();

    // Must not include UNVERIFIED contracts
    expect('BalanceChangeEnforcer' in all).toBe(false);
    expect('ERC20SpendingLimitEnforcer' in all).toBe(false);

    // All returned addresses must be EIP-55 checksummed
    for (const [name, addr] of Object.entries(all)) {
      expect(addr, `Address for ${name} must be checksummed`).toBe(getAddress(addr));
    }
  });

  it('inspectNodeModulesForKit gracefully returns null when package not present', () => {
    const kit = inspectNodeModulesForKit();
    // Does not throw, returns null if not installed or record if present
    expect(kit === null || typeof kit === 'object').toBe(true);
  });
});

describe('On-Chain eth_getCode Verification Helper (mocked provider)', () => {
  it('reports hasCode: true and correct keccak256 hash when contract has code', async () => {
    const dummyBytecode = '0x6080604052348015600f57600080fd5b50';
    const expectedHash = keccak256(dummyBytecode as Hex);

    const mockProvider: EIP1193Provider = {
      request: async ({ method, params }) => {
        if (method === 'eth_getCode') {
          return dummyBytecode;
        }
        throw new Error(`Unexpected method: ${method}`);
      },
    };

    const targetAddr = getAddress('0xDb6f1920A889355780Af7570498428a801B65896');
    const res = await checkContractCodeOnChain('DelegationManager', targetAddr, mockProvider);

    expect(res.contract).toBe('DelegationManager');
    expect(res.address).toBe(targetAddr);
    expect(res.hasCode).toBe(true);
    expect(res.codeLength).toBe((dummyBytecode.length - 2) / 2);
    expect(res.codeHash).toBe(expectedHash);
  });

  it('reports hasCode: false when contract has empty code (0x)', async () => {
    const mockProvider: EIP1193Provider = {
      request: async ({ method }) => {
        if (method === 'eth_getCode') {
          return '0x';
        }
        return null;
      },
    };

    const targetAddr = getAddress('0x7F20f61b1f09b08D970938F6fa563634d65c4EeB');
    const res = await checkContractCodeOnChain('AllowedTargetsEnforcer', targetAddr, mockProvider);

    expect(res.hasCode).toBe(false);
    expect(res.codeLength).toBe(0);
    expect(res.codeHash).toBe(
      '0x0000000000000000000000000000000000000000000000000000000000000000'
    );
  });

  it('propagates provider errors during on-chain code check', async () => {
    const mockProvider: EIP1193Provider = {
      request: async () => {
        throw new Error('Connection refused / rate limit exceeded');
      },
    };

    const targetAddr = getAddress('0xDb6f1920A889355780Af7570498428a801B65896');
    await expect(
      checkContractCodeOnChain('DelegationManager', targetAddr, mockProvider)
    ).rejects.toThrow(/Connection refused/i);
  });

  it('checks all framework addresses using checkAllFrameworkAddressesOnChain', async () => {
    const dummyBytecode = '0x6080604052';
    const mockProvider: EIP1193Provider = {
      request: async () => dummyBytecode,
    };

    const testSubset = {
      DelegationManager: getAddress('0xDb6f1920A889355780Af7570498428a801B65896'),
      AllowedTargetsEnforcer: getAddress('0x7F20f61b1f09b08D970938F6fa563634d65c4EeB'),
    };

    const results = await checkAllFrameworkAddressesOnChain(mockProvider, testSubset);
    expect(Object.keys(results)).toHaveLength(2);
    expect(results.DelegationManager?.hasCode).toBe(true);
    expect(results.AllowedTargetsEnforcer?.hasCode).toBe(true);
  });
});
