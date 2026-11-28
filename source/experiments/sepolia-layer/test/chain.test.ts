import { describe, it, expect } from 'vitest';
import {
  CHAIN_ID_ANVIL,
  CHAIN_ID_SEPOLIA,
  FORBIDDEN_MAINNET_CHAIN_ID,
  ALLOWED_CHAIN_IDS,
  RPC_ENV_VARS,
  isSupportedChainId,
  getChainConfig,
  getRpcUrl,
} from '../src/chain.ts';

describe('chain configuration & validation', () => {
  describe('chain allowlist & mainnet rejection', () => {
    it('strictly forbids Ethereum Mainnet (Chain ID 1)', () => {
      expect(() => getChainConfig(FORBIDDEN_MAINNET_CHAIN_ID)).toThrow(
        /Mainnet.*forbidden/i
      );
      expect(() => getChainConfig(1)).toThrow(/Mainnet.*forbidden/i);
      expect(() => getRpcUrl(1)).toThrow(/Mainnet.*forbidden/i);
    });

    it('rejects unknown or unsupported chain IDs', () => {
      const invalidChainIds = [0, -1, 5, 10, 56, 137, 42161, 8453, 999999];
      for (const id of invalidChainIds) {
        expect(() => getChainConfig(id)).toThrow(/Unsupported chain ID/i);
        expect(() => getRpcUrl(id)).toThrow(/Unsupported chain ID/i);
        expect(isSupportedChainId(id)).toBe(false);
      }
    });

    it('confirms allowed chain IDs are strictly 31337 and 11155111', () => {
      expect(ALLOWED_CHAIN_IDS).toEqual([31337, 11155111]);
      expect(isSupportedChainId(31337)).toBe(true);
      expect(isSupportedChainId(11155111)).toBe(true);
    });
  });

  describe('Anvil local chain (31337)', () => {
    it('returns valid local configuration for 31337', () => {
      const config = getChainConfig(CHAIN_ID_ANVIL);
      expect(config.chainId).toBe(31337);
      expect(config.networkKey).toBe('anvil');
      expect(config.isLocal).toBe(true);
      expect(config.isStandIn).toBe(false);
      expect(config.rpcEnvVar).toBe(RPC_ENV_VARS.ANVIL);
    });

    it('resolves RPC URL from ANVIL_RPC_URL env var name', () => {
      const mockEnv = { ANVIL_RPC_URL: 'http://127.0.0.1:8545' };
      const url = getRpcUrl(CHAIN_ID_ANVIL, { env: mockEnv });
      expect(url).toBe('http://127.0.0.1:8545');
    });

    it('throws if ANVIL_RPC_URL env var is missing or empty', () => {
      expect(() => getRpcUrl(CHAIN_ID_ANVIL, { env: {} })).toThrow(
        /RPC URL environment variable "ANVIL_RPC_URL" is not set/
      );
      expect(() => getRpcUrl(CHAIN_ID_ANVIL, { env: { ANVIL_RPC_URL: '   ' } })).toThrow(
        /RPC URL environment variable "ANVIL_RPC_URL" is not set/
      );
    });
  });

  describe('Sepolia testnet chain (11155111)', () => {
    it('returns valid standard Sepolia configuration when stand-in is inactive', () => {
      const config = getChainConfig(CHAIN_ID_SEPOLIA, { standIn: false, env: {} });
      expect(config.chainId).toBe(11155111);
      expect(config.networkKey).toBe('sepolia');
      expect(config.isLocal).toBe(false);
      expect(config.isStandIn).toBe(false);
      expect(config.rpcEnvVar).toBe(RPC_ENV_VARS.SEPOLIA);
      expect(config.explorerUrl).toBe('https://sepolia.etherscan.io');
    });

    it('resolves RPC URL from SEPOLIA_RPC_URL env var name', () => {
      const mockEnv = { SEPOLIA_RPC_URL: 'https://rpc.sepolia.example.com' };
      const url = getRpcUrl(CHAIN_ID_SEPOLIA, { standIn: false, env: mockEnv });
      expect(url).toBe('https://rpc.sepolia.example.com');
    });

    it('throws if SEPOLIA_RPC_URL env var is missing or empty in standard mode', () => {
      expect(() => getRpcUrl(CHAIN_ID_SEPOLIA, { standIn: false, env: {} })).toThrow(
        /RPC URL environment variable "SEPOLIA_RPC_URL" is not set/
      );
    });
  });

  describe('Sepolia stand-in mode (Anvil --chain-id 11155111)', () => {
    it('activates stand-in mode when options.standIn is true', () => {
      const config = getChainConfig(CHAIN_ID_SEPOLIA, { standIn: true });
      expect(config.chainId).toBe(11155111);
      expect(config.networkKey).toBe('sepolia');
      expect(config.isLocal).toBe(true);
      expect(config.isStandIn).toBe(true);
      expect(config.rpcEnvVar).toBe(RPC_ENV_VARS.SEPOLIA_STANDIN);
      expect(config.fallbackRpcEnvVar).toBe(RPC_ENV_VARS.ANVIL);
    });

    it('activates stand-in mode via SEPOLIA_STANDIN="true" env var', () => {
      const config = getChainConfig(CHAIN_ID_SEPOLIA, {
        env: { SEPOLIA_STANDIN: 'true' },
      });
      expect(config.isStandIn).toBe(true);
      expect(config.isLocal).toBe(true);
    });

    it('activates stand-in mode via SEPOLIA_STANDIN="1" env var', () => {
      const config = getChainConfig(CHAIN_ID_SEPOLIA, {
        env: { SEPOLIA_STANDIN: '1' },
      });
      expect(config.isStandIn).toBe(true);
    });

    it('resolves RPC URL from SEPOLIA_STANDIN_RPC_URL in stand-in mode', () => {
      const mockEnv = {
        SEPOLIA_STANDIN_RPC_URL: 'http://127.0.0.1:8546',
      };
      const url = getRpcUrl(CHAIN_ID_SEPOLIA, { standIn: true, env: mockEnv });
      expect(url).toBe('http://127.0.0.1:8546');
    });

    it('falls back to ANVIL_RPC_URL in stand-in mode if SEPOLIA_STANDIN_RPC_URL is unset', () => {
      const mockEnv = {
        ANVIL_RPC_URL: 'http://127.0.0.1:8545',
      };
      const url = getRpcUrl(CHAIN_ID_SEPOLIA, { standIn: true, env: mockEnv });
      expect(url).toBe('http://127.0.0.1:8545');
    });

    it('throws if neither stand-in nor anvil RPC URL is set in stand-in mode', () => {
      expect(() => getRpcUrl(CHAIN_ID_SEPOLIA, { standIn: true, env: {} })).toThrow(
        /RPC URL environment variable "SEPOLIA_STANDIN_RPC_URL" is not set/
      );
    });
  });

  describe('no hardcoded RPC URLs', () => {
    it('ensures configurations only store env var names and no literal RPC URLs', () => {
      const anvil = getChainConfig(31337);
      const sepolia = getChainConfig(11155111, { standIn: false, env: {} });
      const standIn = getChainConfig(11155111, { standIn: true, env: {} });

      for (const cfg of [anvil, sepolia, standIn]) {
        expect(cfg.rpcEnvVar).toMatch(/^[A-Z0-9_]+$/);
        expect(cfg.rpcEnvVar).not.toMatch(/^https?:\/\//);
      }
    });
  });
});

