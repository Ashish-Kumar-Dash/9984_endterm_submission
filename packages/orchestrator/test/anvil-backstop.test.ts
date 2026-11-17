/**
 * The on-chain backstop, reproducible on a local Anvil: the test user becomes a smart account
 * (scripts/anvil-smart-account.ts, a real EIP-7702 authorisation), the real builder wraps a transfer in
 * [assertPre, action, assertPost], and the Anvil test signer sends it as one transaction.
 *
 * Needs `anvil` on PATH and `forge build` output in out/; skipped otherwise.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ANVIL_CONFIG } from '@acl/config';
import { ADDR, UnsignedPayload } from '@acl/interfaces';
import { compileAndBuildAction } from '@acl/builder';
import { Sanitizer } from '@acl/sanitizer';
import { createPublicClient, createWalletClient, getAddress, http, keccak256, parseEther, type Address, type Hex } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { anvil } from 'viem/chains';
import type { Eip1193 } from '@acl/signer';
import { AnvilTestSigner } from '../../signer/src/anvil-test-signer.ts';
import { createReal, tokenRegistryFromNetwork } from '../src/index.ts';

const root = join(import.meta.dirname, '..', '..', '..');
const ready = spawnSync('anvil', ['--version']).status === 0 && existsSync(join(root, 'out', 'TestBatchExecutor.sol', 'TestBatchExecutor.json'));
const USER = getAddress(ADDR.user);
const ALICE = getAddress(ADDR.alice);
const AMOUNT = parseEther('0.05');

async function onAnvil(run: (rpc: Eip1193, url: string) => Promise<void>) {
  const port = await new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
  const url = `http://127.0.0.1:${port}`;
  const child = spawn('anvil', ['--port', String(port), '--silent', '--hardfork', 'prague'], { stdio: 'ignore' });
  try {
    const client = createPublicClient({ transport: http(url) });
    await expect.poll(() => client.getChainId().catch(() => 0), { timeout: 30_000, interval: 200 }).toBe(31337);
    await run(client as unknown as Eip1193, url);
  } finally {
    child.kill();
  }
}

/** The batch the app builds for "send 0.05 ETH to Alice" from a smart account, with its code hash pinned. */
async function batchFor(url: string): Promise<UnsignedPayload & { kind: 'BATCH' }> {
  const code = await createPublicClient({ transport: http(url) }).getCode({ address: USER });
  const built = compileAndBuildAction({
    action: 'TRANSFER_NATIVE', user: USER, tokenAddress: '0x0000000000000000000000000000000000000000', recipientOrSpender: ALICE,
    amountBaseUnits: AMOUNT, ethGasBudgetWei: parseEther('0.01'), expectedUserCodeHash: keccak256(code ?? '0x'),
    assertionContractAddress: getAddress(ANVIL_CONFIG.outcomeAssertionsAddress), registryTokens: [], knownSpenders: [], atomicSupported: true,
  });
  return UnsignedPayload.parse({ kind: 'BATCH', chain_id: 31337, from: USER, atomic_required: true, calls: built.calls.map((c) => ({ to: c.to, value: c.value.toString(), data: c.data })) }) as UnsignedPayload & { kind: 'BATCH' };
}

const makeSmartAccount = (url: string) => {
  const r = spawnSync(process.execPath, [join(root, 'packages', 'ui', 'scripts', 'anvil-smart-account.ts'), url], { encoding: 'utf8' });
  expect(r.status, r.stderr).toBe(0);
};

const request = (batch: UnsignedPayload) => ({ request_id: 'req-1', payload: batch, approval_digest: `0x${'00'.repeat(32)}` as Hex });

describe.skipIf(!ready)('on-chain backstop on a real Anvil', () => {
  it('a smart account sends [assertPre, transfer, assertPost] as one transaction, and K6 accepts it', async () => {
    await onAnvil(async (rpc, url) => {
      makeSmartAccount(url);
      const client = createPublicClient({ transport: http(url) });
      const before = await client.getBalance({ address: ALICE });
      const batch = await batchFor(url);
      const outcome = await new AnvilTestSigner(rpc).sign(request(batch));
      expect(outcome).toMatchObject({ status: 'SUBMITTED', kind: 'CALLS' });
      const hash = (outcome as { tx_hash: Hex }).tx_hash;
      expect((await client.waitForTransactionReceipt({ hash })).status).toBe('success');
      expect((await client.getBalance({ address: ALICE })) - before).toBe(AMOUNT);

      const postVerify = createReal({
        sanitizer: new Sanitizer({ addressBook: [], knownAddresses: [USER] }),
        resolverEnv: { addressBook: [], userAddresses: [USER], userAddress: USER, pastCounterparties: [], tokenRegistry: tokenRegistryFromNetwork(ANVIL_CONFIG) },
        configuredChain: ANVIL_CONFIG.networkId,
        knownContracts: [],
        getTransaction: async (h) => {
          const t = await client.getTransaction({ hash: h });
          return { chainId: t.chainId ?? -1, to: t.to, value: t.value, input: t.input };
        },
      }).postVerify;
      expect(await postVerify(batch, hash)).toBe(true);
    });
  });

  it('the chain reverts a batch whose transfer differs from its assertions, even with every off-chain check skipped', async () => {
    await onAnvil(async (_rpc, url) => {
      makeSmartAccount(url);
      const client = createPublicClient({ transport: http(url) });
      const before = await client.getBalance({ address: ALICE });
      const batch = await batchFor(url);
      // One more wei than the assertions were compiled for: what a tampered builder or payload would send.
      const tampered = batch.calls.map((c, i) => (i === 1 ? { ...c, value: (AMOUNT + 1n).toString() } : c));
      const { encodeAbiParameters, encodeFunctionData, parseAbi, parseAbiParameters } = await import('viem');
      const data = encodeFunctionData({
        abi: parseAbi(['function execute(bytes32 mode, bytes executionCalldata)']), functionName: 'execute',
        args: [`0x01${'00'.repeat(31)}`, encodeAbiParameters(parseAbiParameters('(address target, uint256 value, bytes callData)[]'), [tampered.map((c) => ({ target: c.to as Address, value: BigInt(c.value), callData: c.data as Hex }))])],
      });
      // Sent straight to the chain with a fixed gas limit: no estimate, no simulation, no access-layer check.
      const wallet = createWalletClient({ account: mnemonicToAccount('test test test test test test test test test test test junk'), chain: anvil, transport: http(url) });
      const hash = await wallet.sendTransaction({ to: USER, data, gas: 1_000_000n });
      expect((await client.waitForTransactionReceipt({ hash })).status).toBe('reverted');
      expect(await client.getBalance({ address: ALICE })).toBe(before);
    });
  });

  it('never sends a batch from a plain account', async () => {
    await onAnvil(async (rpc, url) => {
      const batch = await batchFor(url);
      await expect(new AnvilTestSigner(rpc).sign(request(batch))).rejects.toThrow('UNSUPPORTED_KIND');
    });
  });
});
