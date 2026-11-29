import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPublicClient,
  createWalletClient,
  http,
  concat,
  keccak256,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  CANONICAL_CREATE2_FACTORY,
  OUTCOME_ASSERTIONS_FALLBACK_ARTIFACT_PATH,
  OUTCOME_ASSERTIONS_SALT,
  getOutcomeAssertionsArtifact,
  predictOutcomeAssertionsAddress,
} from '../src/config.ts';
import {
  loadDeployments,
  loadDeploymentsFromFile,
  type DeploymentManifest,
} from '../src/deployments.ts';
import { SEPOLIA_CHAIN_ID, ANVIL_CHAIN_ID } from '../src/chain.ts';
import type { EIP1193Provider } from '../src/capabilities.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TEMPLATE_PATH = path.resolve(__dirname, '../deployments/sepolia.template.json');

// Standard well-known Anvil account #0 private key
const ANVIL_KEY_0: Hex =
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

const hasAnvil = spawnSync('anvil', ['--version']).status === 0;

describe('OutcomeAssertions Artifact & Address Prediction', () => {
  it('loads compiled OutcomeAssertions artifact read-only from config', () => {
    const artifact = getOutcomeAssertionsArtifact();
    expect(artifact).not.toBeNull();
    expect(artifact?.bytecode?.object).toBeDefined();
    expect(artifact?.deployedBytecode?.object).toBeDefined();
    expect(artifact?.bytecode.object.startsWith('0x')).toBe(true);
    expect(artifact?.deployedBytecode.object.startsWith('0x')).toBe(true);
  });

  // The address depends on the exact creation bytecode, and a local `forge build` differs from the committed artifact
  // (solc version and the metadata hash: foundry.toml pins no solc_version), so the pinned address is checked against
  // the committed artifact only. Any build in use is checked against the CREATE2 formula itself (EIP-1014), computed
  // here by hand rather than with the helper under test.
  it('the committed artifact predicts the pinned address (DeployOutcomeAssertions.s.sol)', () => {
    const committed = JSON.parse(readFileSync(OUTCOME_ASSERTIONS_FALLBACK_ARTIFACT_PATH, 'utf-8')) as { bytecode: { object: Hex } };
    expect(predictOutcomeAssertionsAddress(committed.bytecode.object).toLowerCase()).toBe('0x6d91041fc0418b997f16938dd899432c7f3321fc');
  });

  it('predicts by the EIP-1014 formula for whichever build is in use', () => {
    const artifact = getOutcomeAssertionsArtifact();
    expect(artifact).not.toBeNull();
    const bytecode = artifact!.bytecode.object;
    const predicted = predictOutcomeAssertionsAddress(bytecode);
    expect(predicted).toMatch(/^0x[0-9a-fA-F]{40}$/);
    const formula = `0x${keccak256(concat(['0xff', CANONICAL_CREATE2_FACTORY, OUTCOME_ASSERTIONS_SALT, keccak256(bytecode)])).slice(-40)}`;
    expect(predicted.toLowerCase()).toBe(formula);
  });
});

describe('Deployment Loader (deployments.ts)', () => {
  it('refuses deployment template containing null values', async () => {
    await expect(
      loadDeploymentsFromFile(TEMPLATE_PATH, SEPOLIA_CHAIN_ID)
    ).rejects.toThrow(/Deployment data contains null entries/i);
  });

  it('refuses missing or null raw input', async () => {
    await expect(loadDeployments(null, SEPOLIA_CHAIN_ID)).rejects.toThrow(
      /Deployment data must be a non-null object/i
    );
    await expect(loadDeployments(undefined, SEPOLIA_CHAIN_ID)).rejects.toThrow(
      /Deployment data must be a non-null object/i
    );
  });

  it('refuses chain ID 1 (Ethereum Mainnet) unconditionally', async () => {
    await expect(
      loadDeployments(
        {
          chainId: 1,
          contracts: {
            OutcomeAssertions: {
              address: '0x6d91041Fc0418b997F16938Dd899432C7f3321Fc',
            },
          },
        },
        1
      )
    ).rejects.toThrow(/Ethereum Mainnet.*prohibited/i);
  });

  it('refuses unknown chain IDs not in allowlist', async () => {
    await expect(
      loadDeployments(
        {
          chainId: 137,
          contracts: {
            OutcomeAssertions: {
              address: '0x6d91041Fc0418b997F16938Dd899432C7f3321Fc',
            },
          },
        },
        137
      )
    ).rejects.toThrow(/Unsupported chain ID/i);
  });

  it('refuses chainId mismatch between data and expectedChainId', async () => {
    await expect(
      loadDeployments(
        {
          chainId: ANVIL_CHAIN_ID,
          contracts: {
            OutcomeAssertions: {
              address: '0x6d91041Fc0418b997F16938Dd899432C7f3321Fc',
            },
          },
        },
        SEPOLIA_CHAIN_ID
      )
    ).rejects.toThrow(/Chain ID mismatch: expected 11155111, got 31337/i);
  });

  it('refuses malformed contract addresses', async () => {
    await expect(
      loadDeployments(
        {
          chainId: SEPOLIA_CHAIN_ID,
          contracts: {
            OutcomeAssertions: {
              address: '0xInvalidAddress',
            },
          },
        },
        SEPOLIA_CHAIN_ID
      )
    ).rejects.toThrow();
  });

  it('refuses contract address with no code when provider is supplied', async () => {
    const mockProvider: EIP1193Provider = {
      request: async ({ method }) => {
        if (method === 'eth_getCode') {
          return '0x'; // Empty bytecode
        }
        return null;
      },
    };

    await expect(
      loadDeployments(
        {
          chainId: SEPOLIA_CHAIN_ID,
          contracts: {
            OutcomeAssertions: {
              address: '0x6d91041Fc0418b997F16938Dd899432C7f3321Fc',
            },
          },
        },
        SEPOLIA_CHAIN_ID,
        { provider: mockProvider }
      )
    ).rejects.toThrow(/has no deployed bytecode/i);
  });

  it('refuses contract when deployed bytecode hash mismatches recorded codeHash', async () => {
    const mockProvider: EIP1193Provider = {
      request: async ({ method }) => {
        if (method === 'eth_getCode') {
          return '0x123456';
        }
        return null;
      },
    };

    await expect(
      loadDeployments(
        {
          chainId: SEPOLIA_CHAIN_ID,
          contracts: {
            OutcomeAssertions: {
              address: '0x6d91041Fc0418b997F16938Dd899432C7f3321Fc',
              codeHash:
                '0x0000000000000000000000000000000000000000000000000000000000000000',
            },
          },
        },
        SEPOLIA_CHAIN_ID,
        { provider: mockProvider }
      )
    ).rejects.toThrow(/code hash mismatch/i);
  });

  it('accepts valid deployment manifest with code verification', async () => {
    const dummyCode = '0x6080604052348015600f57600080fd5b50';
    const computedHash = keccak256(dummyCode);

    const mockProvider: EIP1193Provider = {
      request: async ({ method }) => {
        if (method === 'eth_getCode') {
          return dummyCode;
        }
        return null;
      },
    };

    const manifest = await loadDeployments(
      {
        chainId: SEPOLIA_CHAIN_ID,
        contracts: {
          OutcomeAssertions: {
            address: '0x6d91041Fc0418b997F16938Dd899432C7f3321Fc',
            codeHash: computedHash,
            verified: true,
          },
        },
      },
      SEPOLIA_CHAIN_ID,
      { provider: mockProvider }
    );

    expect(manifest.chainId).toBe(SEPOLIA_CHAIN_ID);
    expect(manifest.contracts.OutcomeAssertions?.address).toBe(
      '0x6d91041Fc0418b997F16938Dd899432C7f3321Fc'
    );
  });
});

describe.skipIf(!hasAnvil)('CREATE2 Deployment on Local Anvil (--chain-id 11155111)', () => {
  let anvilPort: number;
  let anvilProc: ChildProcess;
  let rpcUrl: string;

  const getFreePort = (): Promise<number> =>
    new Promise((resolve) => {
      const server = createServer().listen(0, '127.0.0.1', () => {
        const port = (server.address() as AddressInfo).port;
        server.close(() => resolve(port));
      });
    });

  beforeAll(async () => {
    anvilPort = await getFreePort();
    rpcUrl = `http://127.0.0.1:${anvilPort}`;

    anvilProc = spawn(
      'anvil',
      ['--port', String(anvilPort), '--chain-id', '11155111', '--silent'],
      { stdio: 'ignore' }
    );

    // Wait until Anvil RPC is responding
    const client = createPublicClient({ transport: http(rpcUrl) });
    let connected = false;
    for (let i = 0; i < 50; i++) {
      try {
        const id = await client.getChainId();
        if (id === 11155111) {
          connected = true;
          break;
        }
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    if (!connected) {
      throw new Error(`Failed to connect to local Anvil on port ${anvilPort}`);
    }
  }, 15000);

  afterAll(() => {
    if (anvilProc) {
      anvilProc.kill('SIGTERM');
    }
  });

  it('deploys OutcomeAssertions via CREATE2 factory, verifies predicted address and code hash', async () => {
    const artifact = getOutcomeAssertionsArtifact();
    expect(artifact).not.toBeNull();

    const predictedAddress = predictOutcomeAssertionsAddress(
      artifact!.bytecode.object
    );

    const publicClient = createPublicClient({ transport: http(rpcUrl) });
    const walletClient = createWalletClient({
      account: privateKeyToAccount(ANVIL_KEY_0),
      transport: http(rpcUrl),
    });

    // 1. Initial code at predicted address must be empty before deployment
    const codeBefore = await publicClient.getBytecode({ address: predictedAddress });
    expect(codeBefore === undefined || codeBefore === '0x').toBe(true);

    // 2. Broadcast CREATE2 deployment call to Singleton Factory
    const initCode = artifact!.bytecode.object;
    const deployCalldata = concat([OUTCOME_ASSERTIONS_SALT, initCode]);

    const txHash = await walletClient.sendTransaction({
      chain: null,
      to: CANONICAL_CREATE2_FACTORY,
      data: deployCalldata,
    });

    const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
    expect(receipt.status).toBe('success');

    // 3. Verify deployed code exists at predicted address
    const codeAfter = await publicClient.getBytecode({ address: predictedAddress });
    expect(codeAfter).toBeDefined();
    expect(codeAfter!.length).toBeGreaterThan(2);

    // 4. Verify deployed code hash matches compiled deployedBytecode hash
    const deployedCodeHash = keccak256(codeAfter!);
    const expectedDeployedCodeHash = keccak256(artifact!.deployedBytecode.object);
    expect(deployedCodeHash).toBe(expectedDeployedCodeHash);

    // 5. Test loadDeployments against the live deployed contract
    const manifest: DeploymentManifest = await loadDeployments(
      {
        chainId: 11155111,
        contracts: {
          OutcomeAssertions: {
            address: predictedAddress,
            txHash: receipt.transactionHash,
            codeHash: deployedCodeHash,
            verified: true,
          },
        },
      },
      11155111,
      {
        provider: {
          request: async (args: { method: string; params?: unknown[] }) =>
            publicClient.request(args as any),
        },
      }
    );

    expect(manifest.contracts.OutcomeAssertions?.address).toBe(predictedAddress);
  });
});
