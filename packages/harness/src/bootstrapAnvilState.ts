/**
 * Anvil Prague Deterministic State Bootstrapper (§11.9, I-D9, v2.1 M5).
 * Starts an isolated Anvil node on --hardfork prague, deploys canonical registry
 * contracts, OutcomeAssertions at CREATE2 address, and adversarial contracts.
 * Saves anvil_dumpState to fixtures/anvil-prague-state.json for offline testing.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPublicClient,
  createWalletClient,
  http,
  type Hex,
  type Address,
  parseEther,
  getCreate2Address,
  toHex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { localhost } from 'viem/chains';
import { ANVIL_CONFIG, DETERMINISTIC_OUTCOME_ASSERTIONS_ADDRESS } from '../../config/src/networks.ts';

const ANVIL_KEY: Hex = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const SENDER = privateKeyToAccount(ANVIL_KEY);

function shortString(s: string): Hex {
  const bytes = new TextEncoder().encode(s);
  if (bytes.length > 31) throw new Error(`${s}: too long for a short string`);
  const slot = new Uint8Array(32);
  slot.set(bytes, 0);
  slot[31] = bytes.length * 2;
  return toHex(slot);
}

function getArtifact(contractPath: string, contractName: string): { bytecode: Hex; deployedBytecode: Hex; abi: any } {
  const root = join(fileURLToPath(import.meta.url), '..', '..', '..', '..');
  const fullPath = join(root, 'out', contractPath, `${contractName}.json`);
  const content = JSON.parse(readFileSync(fullPath, 'utf-8'));
  return {
    bytecode: content.bytecode.object as Hex,
    deployedBytecode: ((content.deployedBytecode?.object && content.deployedBytecode.object !== '0x')
      ? content.deployedBytecode.object
      : content.bytecode.object) as Hex,
    abi: content.abi,
  };
}

export async function bootstrapAnvilPragueState(port = 8545): Promise<string> {
  const rpcUrl = `http://127.0.0.1:${port}`;
  const publicClient = createPublicClient({ chain: localhost, transport: http(rpcUrl) });
  const walletClient = createWalletClient({
    account: SENDER,
    chain: localhost,
    transport: http(rpcUrl),
  });

  console.log(`[Bootstrap] Connected to Anvil at ${rpcUrl}`);

  // 1. Deploy OutcomeAssertions via CREATE2 or set bytecode directly at deterministic address
  const deployedCode = getArtifact('OutcomeAssertions.sol', 'OutcomeAssertions');

  // Use anvil_setCode to guarantee the deterministic CREATE2 address has the bytecode immediately
  await publicClient.request({
    method: 'anvil_setCode' as any,
    params: [DETERMINISTIC_OUTCOME_ASSERTIONS_ADDRESS, deployedCode.deployedBytecode] as any,
  });
  console.log(`[Bootstrap] Set OutcomeAssertions at ${DETERMINISTIC_OUTCOME_ASSERTIONS_ADDRESS}`);

  // 2. Set Registry Mock Tokens (USDC, WETH, USDT, DAI, LINK, UNI)
  const mockErc20Artifact = getArtifact('MockERC20.sol', 'MockERC20');
  const TOKEN_NAMES: Record<string, string> = {
    USDC: 'USD Coin (test)',
    WETH: 'Wrapped Ether (test)',
    USDT: 'Tether USD (test)',
    DAI: 'Dai Stablecoin (test)',
    LINK: 'Chainlink (test)',
    UNI: 'Uniswap (test)',
  };

  for (const [sym, meta] of Object.entries(ANVIL_CONFIG.registryTokens)) {
    await publicClient.request({
      method: 'anvil_setCode' as any,
      params: [meta.address, mockErc20Artifact.deployedBytecode] as any,
    });
    await publicClient.request({
      method: 'anvil_setStorageAt' as any,
      params: [meta.address, toHex(0, { size: 32 }), shortString(TOKEN_NAMES[sym] ?? `${sym} (test)`)] as any,
    });
    await publicClient.request({
      method: 'anvil_setStorageAt' as any,
      params: [meta.address, toHex(1, { size: 32 }), shortString(sym)] as any,
    });
    await publicClient.request({
      method: 'anvil_setStorageAt' as any,
      params: [meta.address, toHex(2, { size: 32 }), toHex(meta.decimals, { size: 32 })] as any,
    });
    console.log(`[Bootstrap] Set ${sym} at ${meta.address}`);
  }

  // 3. Set Adversarial Tokens
  const evadeArtifact = getArtifact('AdversarialTokens.sol', 'SimulationEvadingToken');
  const evadeAddress: Address = '0x1111111111111111111111111111111111111111';
  await publicClient.request({
    method: 'anvil_setCode' as any,
    params: [evadeAddress, evadeArtifact.deployedBytecode] as any,
  });

  const lieArtifact = getArtifact('AdversarialTokens.sol', 'LyingBalanceOfToken');
  const lieAddress: Address = '0x2222222222222222222222222222222222222222';
  await publicClient.request({
    method: 'anvil_setCode' as any,
    params: [lieAddress, lieArtifact.deployedBytecode] as any,
  });

  const zeroArtifact = getArtifact('AdversarialTokens.sol', 'ZeroDecimalsToken');
  const zeroAddress: Address = '0x3333333333333333333333333333333333333333';
  await publicClient.request({
    method: 'anvil_setCode' as any,
    params: [zeroAddress, zeroArtifact.deployedBytecode] as any,
  });

  const fakeUsdcArtifact = getArtifact('AdversarialTokens.sol', 'FakeSymbolUSDC');
  const fakeUsdcAddress: Address = '0x4444444444444444444444444444444444444444';
  await publicClient.request({
    method: 'anvil_setCode' as any,
    params: [fakeUsdcAddress, fakeUsdcArtifact.deployedBytecode] as any,
  });

  const reentrantArtifact = getArtifact('AdversarialTokens.sol', 'ReentrantCallbackRecipient');
  const reentrantAddress: Address = '0x5555555555555555555555555555555555555555';
  await publicClient.request({
    method: 'anvil_setCode' as any,
    params: [reentrantAddress, reentrantArtifact.deployedBytecode] as any,
  });

  // 4. Dump state via anvil_dumpState
  const dumpedState = await publicClient.request({
    method: 'anvil_dumpState' as any,
    params: [] as any,
  });

  const outPath = join(
    fileURLToPath(import.meta.url),
    '..',
    '..',
    'fixtures',
    'anvil-prague-state.json'
  );
  writeFileSync(outPath, JSON.stringify(dumpedState, null, 2), 'utf-8');
  console.log(`[Bootstrap] Dumped state to ${outPath}`);
  return outPath;
}

// Direct execution
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  bootstrapAnvilPragueState().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

