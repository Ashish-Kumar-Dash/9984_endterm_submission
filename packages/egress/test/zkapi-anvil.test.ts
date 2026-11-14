import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  createPublicClient,
  createWalletClient,
  http,
  parseEther,
  keccak256,
  encodePacked,
  type Hex,
  type Address,
  isAddressEqual,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  createNote,
  bindNoteLeafIndex,
  ZkApiNoteStore,
  checkDepositHygiene,
} from '../src/index.ts';
import {
  buildZkApiDeposit,
  buildZkApiMutualClose,
  buildZkApiInitiateEscape,
  buildZkApiFinalizeEscape,
  ZKAPI_VAULT_ABI,
} from '../../builder/src/index.ts';

const hasAnvil = spawnSync('anvil', ['--version']).status === 0;

describe.skipIf(!hasAnvil)('zkAPI Phase 1: On-Chain Anvil Integration', () => {
  // Anvil standard deterministic test keys
  const USER_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as Hex;
  const OPERATOR_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as Hex;

  const userAccount = privateKeyToAccount(USER_KEY);
  const operatorAccount = privateKeyToAccount(OPERATOR_KEY);

  const freePort = () =>
    new Promise<number>((resolve) => {
      const s = createServer().listen(0, '127.0.0.1', () => {
        const { port } = (s.address() as any).port;
        s.close(() => resolve(port));
      });
    });

  async function onAnvil<T>(
    run: (ctx: {
      publicClient: ReturnType<typeof createPublicClient>;
      userWallet: ReturnType<typeof createWalletClient>;
      operatorWallet: ReturnType<typeof createWalletClient>;
      vaultAddress: Address;
    }) => Promise<T>
  ): Promise<T> {
    const port = 19545 + Math.floor(Math.random() * 500);
    const child = spawn(
      'anvil',
      ['--port', String(port), '--silent', '--hardfork', 'cancun'],
      { stdio: 'ignore' }
    );

    try {
      const publicClient = createPublicClient({
        transport: http(`http://127.0.0.1:${port}`),
      });

      await expect
        .poll(() => publicClient.getChainId().catch(() => 0), {
          timeout: 10_000,
          interval: 150,
        })
        .toBe(31337);

      const userWallet = createWalletClient({
        account: userAccount,
        transport: http(`http://127.0.0.1:${port}`),
      });

      const operatorWallet = createWalletClient({
        account: operatorAccount,
        transport: http(`http://127.0.0.1:${port}`),
      });

      // Deploy ZkApiVault with 5 blocks escape cooldown
      const artifactPath = join(
        __dirname,
        '../../../out/ZkApiVault.sol/ZkApiVault.json'
      );
      const artifact = JSON.parse(readFileSync(artifactPath, 'utf-8'));

      const deployHash = await operatorWallet.deployContract({
        abi: artifact.abi,
        bytecode: artifact.bytecode.object as Hex,
        args: [operatorAccount.address, 5n],
      });

      const receipt = await publicClient.waitForTransactionReceipt({
        hash: deployHash,
      });
      const vaultAddress = receipt.contractAddress!;

      return await run({
        publicClient,
        userWallet,
        operatorWallet,
        vaultAddress,
      });
    } finally {
      child.kill();
    }
  }

  it('Scenario A: Deposit into vault -> Store note locally -> Cooperative mutual close', async () => {
    await onAnvil(async ({ publicClient, userWallet, vaultAddress }) => {
      const store = new ZkApiNoteStore();

      // 1. User checks deposit hygiene
      const hygiene = checkDepositHygiene(userAccount.address, undefined);
      expect(hygiene.publicDisclosureText).toContain('PUBLIC ON-CHAIN ACTION');

      // 2. User creates a local note
      const depositAmount = parseEther('0.1');
      const note = createNote(depositAmount);
      store.addNote(note);

      // 3. User compiles deposit calldata
      const depositCall = buildZkApiDeposit({
        vaultAddress,
        commitment: note.commitment,
        amountWei: depositAmount,
      });

      // 4. User signs and broadcasts deposit transaction
      const txHash = await userWallet.sendTransaction({
        to: depositCall.to,
        value: depositCall.value,
        data: depositCall.data,
      });

      const depositReceipt = await publicClient.waitForTransactionReceipt({
        hash: txHash,
      });
      expect(depositReceipt.status).toBe('success');

      // 5. On confirmation, leafIndex is 0. Bind note in store.
      const boundNote = bindNoteLeafIndex(note, 0);
      store.updateNote(boundNote);

      expect(boundNote.nullifier).toBeDefined();
      expect(store.getUnspentNotes()).toHaveLength(1);

      // 6. Usage simulation: User spent 0.02 ETH in credits, 0.08 ETH to be refunded
      const userRefund = parseEther('0.08');
      const operatorFee = parseEther('0.02');
      const nonce = 1n;

      // Operator signs off-chain usage settlement
      const innerHash = keccak256(
        encodePacked(
          ['bytes32', 'address', 'uint256', 'uint256', 'uint256', 'address'],
          [
            boundNote.nullifier!,
            userAccount.address,
            userRefund,
            operatorFee,
            nonce,
            vaultAddress,
          ]
        )
      );

      const operatorSig = await operatorAccount.signMessage({
        message: { raw: innerHash },
      });

      // 7. User compiles mutualClose transaction
      const closeCall = buildZkApiMutualClose({
        vaultAddress,
        nullifier: boundNote.nullifier!,
        recipient: userAccount.address,
        userAmountWei: userRefund,
        operatorAmountWei: operatorFee,
        nonce,
        operatorSignature: operatorSig,
      });

      const userBalBefore = await publicClient.getBalance({
        address: userAccount.address,
      });

      const closeTxHash = await userWallet.sendTransaction({
        to: closeCall.to,
        value: closeCall.value,
        data: closeCall.data,
      });

      const closeReceipt = await publicClient.waitForTransactionReceipt({
        hash: closeTxHash,
      });
      expect(closeReceipt.status).toBe('success');

      // 8. Reconcile local note store
      store.markNoteSpent(boundNote.nullifier!);
      expect(store.getUnspentNotes()).toHaveLength(0);

      // Check on-chain nullifier status
      const isSpent = (await publicClient.readContract({
        address: vaultAddress,
        abi: ZKAPI_VAULT_ABI,
        functionName: 'isNullifierSpent',
        args: [boundNote.nullifier!],
      })) as boolean;

      expect(isSpent).toBe(true);
    });
  });

  it('Scenario B: Emergency Escape Hatch when zkAPI operator is dead/offline', async () => {
    await onAnvil(async ({ publicClient, userWallet, vaultAddress }) => {
      const store = new ZkApiNoteStore();

      // 1. User deposits 0.2 ETH
      const depositAmount = parseEther('0.2');
      const note = createNote(depositAmount);
      store.addNote(note);

      const depositCall = buildZkApiDeposit({
        vaultAddress,
        commitment: note.commitment,
        amountWei: depositAmount,
      });

      const txHash = await userWallet.sendTransaction({
        to: depositCall.to,
        value: depositCall.value,
        data: depositCall.data,
      });
      await publicClient.waitForTransactionReceipt({ hash: txHash });

      const boundNote = bindNoteLeafIndex(note, 0);
      store.updateNote(boundNote);

      // 2. SIMULATION: The zkAPI server process crashes / is permanently killed.
      // The user cannot get a signature for mutualClose.
      // Instead, user initiates unilateral escape withdrawal directly on-chain.

      const initiateCall = buildZkApiInitiateEscape({
        vaultAddress,
        nullifier: boundNote.nullifier!,
        recipient: userAccount.address,
        amountWei: depositAmount,
      });

      const initTx = await userWallet.sendTransaction({
        to: initiateCall.to,
        value: initiateCall.value,
        data: initiateCall.data,
      });
      const initReceipt = await publicClient.waitForTransactionReceipt({
        hash: initTx,
      });
      expect(initReceipt.status).toBe('success');

      // 3. Early finalize attempt before cooldown must fail
      const finalizeCall = buildZkApiFinalizeEscape({
        vaultAddress,
        nullifier: boundNote.nullifier!,
      });

      await expect(
        userWallet.sendTransaction({
          to: finalizeCall.to,
          value: finalizeCall.value,
          data: finalizeCall.data,
        })
      ).rejects.toThrow();

      // 4. Advance 10 blocks on Anvil (past the 5-block cooldown)
      await (publicClient as any).request({
        method: 'anvil_mine',
        params: ['0xa'],
      });

      // 5. Finalize escape withdrawal succeeds
      const finalizeTx = await userWallet.sendTransaction({
        to: finalizeCall.to,
        value: finalizeCall.value,
        data: finalizeCall.data,
      });
      const finalizeReceipt = await publicClient.waitForTransactionReceipt({
        hash: finalizeTx,
      });
      expect(finalizeReceipt.status).toBe('success');

      // 6. On-chain nullifier marked spent, user funds recovered
      const isSpent = (await publicClient.readContract({
        address: vaultAddress,
        abi: ZKAPI_VAULT_ABI,
        functionName: 'isNullifierSpent',
        args: [boundNote.nullifier!] as any,
      })) as boolean;

      expect(isSpent).toBe(true);

      store.markNoteSpent(boundNote.nullifier!);
      expect(store.getUnspentNotes()).toHaveLength(0);
    });
  });
});
