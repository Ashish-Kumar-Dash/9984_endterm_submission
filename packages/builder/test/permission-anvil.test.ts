/**
 * Session permissions against the real Delegation Framework v1.3.0 bytecode on a local Anvil (copied from Sepolia):
 * grant (the user signs the typed data), use (the session key redeems), and revoke (the user disables it). Every caveat
 * is exercised by a call that must succeed and one that must revert.
 *
 * Needs `anvil` on PATH; skipped otherwise.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ADDR } from '@acl/interfaces';
import { createPublicClient, createWalletClient, getAddress, http, parseAbi, parseEther, publicActions, type Address, type Hex } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { anvil } from 'viem/chains';
import {
  DELEGATION_FRAMEWORK, DELEGATION_MANAGER_V13_ABI, buildDisableCall, buildRedeemCall, delegationHash, delegationTypedData, transferExecution,
  unsignedDelegation, type Delegation, type PermissionScope,
} from '../src/permission.ts';
import { installDelegationFramework, makeMetaMaskSmartAccount } from '../scripts/anvil-framework.ts';

const root = join(import.meta.dirname, '..', '..', '..');
const ready = spawnSync('anvil', ['--version']).status === 0;
const MNEMONIC = 'test test test test test test test test test test test junk';
const user = mnemonicToAccount(MNEMONIC, { addressIndex: 0 });
const session = mnemonicToAccount(MNEMONIC, { addressIndex: 5 });
const MERCHANT = getAddress(ADDR.alice);
const OTHER = getAddress('0x90F79bf6EB2c4f870365E785982E1f101E93b906');
/** ANVIL_CONFIG.registryTokens.USDC, written by packages/ui/scripts/anvil-setup.ts. */
const USDC = getAddress('0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0');
const DM = DELEGATION_FRAMEWORK.contracts.DelegationManager;
const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function transfer(address,uint256) returns (bool)']);
const DAY = 86_400;

async function onAnvil(run: (url: string) => Promise<void>) {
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
    const setup = spawnSync(process.execPath, [join(root, 'packages', 'ui', 'scripts', 'anvil-setup.ts'), url], { encoding: 'utf8' });
    expect(setup.status, setup.stderr).toBe(0);
    await installDelegationFramework(url);
    expect(await makeMetaMaskSmartAccount(url, user)).toBe('delegated');
    await run(url);
  } finally {
    child.kill();
  }
}

function clients(url: string) {
  const pub = createPublicClient({ chain: anvil, transport: http(url) });
  const asSession = createWalletClient({ account: session, chain: anvil, transport: http(url) }).extend(publicActions);
  const asUser = createWalletClient({ account: user, chain: anvil, transport: http(url) }).extend(publicActions);
  return { pub, asSession, asUser };
}

async function now(url: string): Promise<number> {
  return Number((await createPublicClient({ transport: http(url) }).getBlock()).timestamp);
}

async function grant(scope: PermissionScope, salt = 1n): Promise<Delegation> {
  const d = unsignedDelegation(scope, salt);
  const signature = await user.signTypedData(delegationTypedData(d, scope.chain_id) as Parameters<typeof user.signTypedData>[0]);
  return { ...d, signature };
}

/** Sends a redemption from the session key; resolves to the receipt status, or 'reverted' if it would not run. */
async function redeem(url: string, d: Delegation, to: Address, amount: bigint, token: PermissionScope['token']): Promise<'success' | 'reverted'> {
  const { asSession } = clients(url);
  const call = buildRedeemCall(d, transferExecution({ token }, to, amount));
  try {
    const hash = await asSession.sendTransaction({ to: call.to, data: call.data, value: 0n });
    return (await asSession.waitForTransactionReceipt({ hash })).status;
  } catch {
    return 'reverted';
  }
}

const advance = async (url: string, seconds: number) => {
  const { pub } = clients(url);
  await pub.request({ method: 'evm_increaseTime' as never, params: [seconds] as never });
  await pub.request({ method: 'evm_mine' as never, params: [] as never });
};
const usdc = (url: string, a: Address) => clients(url).pub.readContract({ address: USDC, abi: ERC20, functionName: 'balanceOf', args: [a] });

describe.skipIf(!ready)('session permissions on the real Delegation Framework (Anvil)', () => {
  it('an ERC-20 spending limit: inside the period limit pays, over it reverts, the next period pays again, expiry stops it', async () => {
    await onAnvil(async (url) => {
      const start = await now(url);
      const scope: PermissionScope = { chain_id: 31337, delegator: user.address, delegate: session.address, token: USDC, period_amount: 20_000_000n, period_seconds: DAY, start, expiry: start + 3 * DAY, recipient: null };
      const d = await grant(scope);
      // The contract's own hash of the delegation is ours (disabledDelegations and the enforcer state are keyed by it).
      expect(await clients(url).pub.readContract({ address: DM, abi: DELEGATION_MANAGER_V13_ABI, functionName: 'getDelegationHash', args: [{ ...d, caveats: [...d.caveats] }] })).toBe(delegationHash(d));

      const before = await usdc(url, MERCHANT);
      expect(await redeem(url, d, MERCHANT, 15_000_000n, USDC)).toBe('success');
      expect((await usdc(url, MERCHANT)) - before).toBe(15_000_000n);
      expect(await redeem(url, d, MERCHANT, 5_000_001n, USDC)).toBe('reverted');
      expect(await redeem(url, d, OTHER, 5_000_000n, USDC)).toBe('success'); // no recipient bound: anyone, up to the limit
      expect(await redeem(url, d, MERCHANT, 1n, USDC)).toBe('reverted');

      await advance(url, DAY);
      expect(await redeem(url, d, MERCHANT, 20_000_000n, USDC)).toBe('success');
      await advance(url, 2 * DAY);
      expect(await redeem(url, d, MERCHANT, 1n, USDC)).toBe('reverted');
    });
  }, 180_000);

  it('a recurring allowance pays only its recipient, and only a plain transfer', async () => {
    await onAnvil(async (url) => {
      const start = await now(url);
      const scope: PermissionScope = { chain_id: 31337, delegator: user.address, delegate: session.address, token: USDC, period_amount: 50_000_000n, period_seconds: 30 * DAY, start, expiry: start + 90 * DAY, recipient: MERCHANT };
      const d = await grant(scope);
      expect(await redeem(url, d, OTHER, 1_000_000n, USDC)).toBe('reverted');
      expect(await redeem(url, d, MERCHANT, 50_000_000n, USDC)).toBe('success');
      // Any other call through the delegation (here: approve) is refused by the period enforcer's method check.
      const approve = buildRedeemCall(d, { to: USDC, value: 0n, data: '0x095ea7b300000000000000000000000070997970c51812dc3a010c7d01b50e0d17dc79c80000000000000000000000000000000000000000000000000000000000000001' });
      await expect(clients(url).asSession.sendTransaction({ to: approve.to, data: approve.data })).rejects.toThrow();
    });
  }, 180_000);

  it('an ETH spending limit: value up to the limit, and no calldata at all', async () => {
    await onAnvil(async (url) => {
      const start = await now(url);
      const scope: PermissionScope = { chain_id: 31337, delegator: user.address, delegate: session.address, token: 'ETH', period_amount: parseEther('0.1'), period_seconds: DAY, start, expiry: start + DAY * 2, recipient: null };
      const d = await grant(scope);
      const { pub } = clients(url);
      const before = await pub.getBalance({ address: OTHER });
      expect(await redeem(url, d, OTHER, parseEther('0.1'), 'ETH')).toBe('success');
      expect((await pub.getBalance({ address: OTHER })) - before).toBe(parseEther('0.1'));
      expect(await redeem(url, d, OTHER, 1n, 'ETH')).toBe('reverted');
      await advance(url, DAY);
      // A zero-value token transfer would pass the amount check; the calldata caveat stops it.
      const sneak = buildRedeemCall(d, transferExecution({ token: USDC }, OTHER, 1_000_000n));
      await expect(clients(url).asSession.sendTransaction({ to: sneak.to, data: sneak.data })).rejects.toThrow();
    });
  }, 180_000);

  it('an ETH recurring allowance pays only its recipient', async () => {
    await onAnvil(async (url) => {
      const start = await now(url);
      const d = await grant({ chain_id: 31337, delegator: user.address, delegate: session.address, token: 'ETH', period_amount: parseEther('0.1'), period_seconds: DAY, start, expiry: start + DAY, recipient: MERCHANT });
      expect(await redeem(url, d, OTHER, 1n, 'ETH')).toBe('reverted');
      expect(await redeem(url, d, MERCHANT, 1n, 'ETH')).toBe('success');
    });
  }, 180_000);

  it('revoke: the user disables the delegation and the session can no longer redeem; a tampered delegation never could', async () => {
    await onAnvil(async (url) => {
      const start = await now(url);
      const scope: PermissionScope = { chain_id: 31337, delegator: user.address, delegate: session.address, token: USDC, period_amount: 20_000_000n, period_seconds: DAY, start, expiry: start + DAY, recipient: null };
      const d = await grant(scope);
      // Raising the limit after signing breaks the signature.
      const raised = { ...d, caveats: unsignedDelegation({ ...scope, period_amount: 10n ** 12n }, 1n).caveats };
      expect(await redeem(url, raised, MERCHANT, 1n, USDC)).toBe('reverted');
      // Only the session key can redeem: the same call from anyone else reverts.
      const call = buildRedeemCall(d, transferExecution({ token: USDC }, MERCHANT, 1n));
      const { asUser, pub } = clients(url);
      const other = createWalletClient({ account: mnemonicToAccount(MNEMONIC, { addressIndex: 6 }), chain: anvil, transport: http(url) });
      await expect(other.sendTransaction({ to: call.to, data: call.data })).rejects.toThrow();

      expect(await redeem(url, d, MERCHANT, 1n, USDC)).toBe('success');
      const disable = buildDisableCall(d);
      const hash = await asUser.sendTransaction({ to: disable.to, data: disable.data });
      expect((await asUser.waitForTransactionReceipt({ hash })).status).toBe('success');
      expect(await pub.readContract({ address: DM, abi: DELEGATION_MANAGER_V13_ABI, functionName: 'disabledDelegations', args: [delegationHash(d)] })).toBe(true);
      expect(await redeem(url, d, MERCHANT, 1n, USDC)).toBe('reverted');
    });
  }, 180_000);
});
