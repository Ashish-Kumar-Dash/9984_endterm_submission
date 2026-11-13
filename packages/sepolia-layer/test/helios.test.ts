import { describe, it, expect } from 'vitest';
import {
  loadHeliosConfigFromEnv,
  validateHeliosConfig,
  buildHeliosCliArgs,
  PINNED_HELIOS_VERSION,
  HELIOS_SEPOLIA_SUPPORT_STATUS,
  HeliosConfigValidationError,
  type HeliosConfig,
} from '../src/helios.js';
import { SEPOLIA_CHAIN_ID } from '../src/chain.js';

describe('Helios Configuration & Validation (helios.ts)', () => {
  const VALID_CHECKPOINT =
    '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

  const createValidConfig = (): HeliosConfig => ({
    network: 'sepolia',
    chainId: SEPOLIA_CHAIN_ID,
    consensusRpcUrl: 'https://ethereum-sepolia-beacon-api.publicnode.com',
    executionRpcUrl: 'https://ethereum-sepolia-rpc.publicnode.com',
    checkpoint: VALID_CHECKPOINT,
    internalRpcPort: 8546,
    pinnedVersion: PINNED_HELIOS_VERSION,
    supportStatus: HELIOS_SEPOLIA_SUPPORT_STATUS,
  });

  it('records pinned version and UNVERIFIED support status', () => {
    const config = createValidConfig();
    expect(config.pinnedVersion).toBe('0.7.0');
    expect(config.supportStatus).toBe('UNVERIFIED');
  });

  it('validates a correct Helios Sepolia configuration', () => {
    const config = createValidConfig();
    expect(() => validateHeliosConfig(config)).not.toThrow();
  });

  it('refuses missing or empty weak-subjectivity checkpoint', () => {
    const config1 = { ...createValidConfig(), checkpoint: '' };
    expect(() => validateHeliosConfig(config1)).toThrow(HeliosConfigValidationError);
    expect(() => validateHeliosConfig(config1)).toThrow(/Missing weak-subjectivity checkpoint/i);

    const config2 = { ...createValidConfig(), checkpoint: '   ' };
    expect(() => validateHeliosConfig(config2)).toThrow(HeliosConfigValidationError);
    expect(() => validateHeliosConfig(config2)).toThrow(/Missing weak-subjectivity checkpoint/i);
  });

  it('refuses invalid checkpoint format (must be 32-byte hex string)', () => {
    const config1 = { ...createValidConfig(), checkpoint: '0xinvalid' };
    expect(() => validateHeliosConfig(config1)).toThrow(HeliosConfigValidationError);
    expect(() => validateHeliosConfig(config1)).toThrow(/Invalid checkpoint format/i);

    const config2 = { ...createValidConfig(), checkpoint: '0x1234' };
    expect(() => validateHeliosConfig(config2)).toThrow(/Invalid checkpoint format/i);
  });

  it('refuses missing consensus RPC endpoint', () => {
    const config = { ...createValidConfig(), consensusRpcUrl: '' };
    expect(() => validateHeliosConfig(config)).toThrow(HeliosConfigValidationError);
    expect(() => validateHeliosConfig(config)).toThrow(/Missing consensus RPC endpoint/i);
  });

  it('refuses missing execution RPC endpoint', () => {
    const config = { ...createValidConfig(), executionRpcUrl: '' };
    expect(() => validateHeliosConfig(config)).toThrow(HeliosConfigValidationError);
    expect(() => validateHeliosConfig(config)).toThrow(/Missing execution RPC endpoint/i);
  });

  it('refuses Ethereum Mainnet (Chain ID 1) unconditionally', () => {
    const config = { ...createValidConfig(), chainId: 1 };
    expect(() => validateHeliosConfig(config)).toThrow(
      /Ethereum Mainnet.*prohibited/i
    );
  });

  it('refuses unsupported chain IDs not in allowlist', () => {
    const config = { ...createValidConfig(), chainId: 137 };
    expect(() => validateHeliosConfig(config)).toThrow(
      /Unsupported chain ID/i
    );
  });

  it('loads config from custom environment dictionary', () => {
    const mockEnv = {
      SEPOLIA_CONSENSUS_RPC_URL: 'https://custom-beacon.example.com',
      SEPOLIA_RPC_URL: 'https://custom-execution.example.com',
      SEPOLIA_CHECKPOINT: VALID_CHECKPOINT,
      HELIOS_INTERNAL_PORT: '9546',
    };

    const loaded = loadHeliosConfigFromEnv(mockEnv);
    expect(loaded.consensusRpcUrl).toBe('https://custom-beacon.example.com');
    expect(loaded.executionRpcUrl).toBe('https://custom-execution.example.com');
    expect(loaded.checkpoint).toBe(VALID_CHECKPOINT);
    expect(loaded.internalRpcPort).toBe(9546);
    expect(loaded.pinnedVersion).toBe(PINNED_HELIOS_VERSION);
    expect(loaded.supportStatus).toBe('UNVERIFIED');
  });

  it('builds CLI arguments matching config for helios binary', () => {
    const config = createValidConfig();
    const args = buildHeliosCliArgs(config);

    expect(args).toContain('--network');
    expect(args).toContain('sepolia');
    expect(args).toContain('--consensus-rpc');
    expect(args).toContain(config.consensusRpcUrl);
    expect(args).toContain('--execution-rpc');
    expect(args).toContain(config.executionRpcUrl);
    expect(args).toContain('--checkpoint');
    expect(args).toContain(config.checkpoint);
    expect(args).toContain('--rpc-port');
    expect(args).toContain('8546');
    expect(args).toContain('--rpc-bind-ip');
    expect(args).toContain('127.0.0.1');
  });
});
