/**
 * Session permissions against the Delegation Framework actually deployed on Sepolia, on an Anvil fork of Sepolia.
 * permission-anvil.test.ts runs on a copy of the bytecode (fixtures/delegation-framework-v1.3.0.json); this checks
 * that the copy is the deployed code, then grants, uses and revokes a limit on the real contracts with Circle's
 * Sepolia USDC. Nothing is sent to Sepolia: the fork is local (`--chain-id 31337`, so the dev helpers accept it).
 *
 * Needs `anvil` on PATH and SEPOLIA_RPC_URL in the shell (an archive node is not needed); skipped otherwise.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { describe, expect, it } from 'vitest';
import { createPublicClient, createWalletClient, getAddress, http, parseAbi, parseEther, publicActions, toHex, type Address } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { anvil } from 'viem/chains';
import {
  DELEGATION_FRAMEWORK, DELEGATION_MANAGER_V13_ABI, buildDisableCall, buildRedeemCall, delegationHash, delegationTypedData, transferExecution,
  unsignedDelegation, type Delegation, type PermissionScope,
} from '../src/permission.ts';
import { frameworkFixture, makeMetaMaskSmartAccount } from '../scripts/anvil-framework.ts';

const RPC = process.env.SEPOLIA_RPC_URL;
const ready = Boolean(RPC) && spawnSync('anvil', ['--version']).status === 0;
const USDC = getAddress('0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238'); // Circle's Sepolia USDC, as in packages/config
const DM = DELEGATION_FRAMEWORK.contracts.DelegationManager;
const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)']);
const DAY = 86_400;
// Fresh keys: well-known test accounts may already carry state on Sepolia.
const user = privateKeyToAccount(generatePrivateKey());
const session = privateKeyToAccount(generatePrivateKey());
const MERCHANT = privateKeyToAccount(generatePrivateKey()).address;

async function onFork(run: (url: string) => Promise<void>) {
  const port = await new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
  const url = `http://127.0.0.1:${port}`;
  const child = spawn('anvil', ['--fork-url', RPC!, '--chain-id', '31337', '--port', String(port), '--silent', '--hardfork', 'prague'], { stdio: 'ignore' });
  try {
    const pub = createPublicClient({ transport: http(url) });
    await expect.poll(() => pub.getChainId().catch(() => 0), { timeout: 60_000, interval: 300 }).toBe(31337);
    for (const a of [user.address, session.address]) await pub.request({ method: 'anvil_setBalance' as never, params: [a, toHex(parseEther('10'))] as never });
    await run(url);
  } finally {
    child.kill();
  }
}

const pubOf = (url: string) => createPublicClient({ chain: anvil, transport: http(url) });
const usdc = (url: string, a: Address) => pubOf(url).readContract({ address: USDC, abi: ERC20, functionName: 'balanceOf', args: [a] });

async function grant(scope: PermissionScope): Promise<Delegation> {
  const d = unsignedDelegation(scope, 1n);
  const signature = await user.signTypedData(delegationTypedData(d, scope.chain_id) as Parameters<typeof user.signTypedData>[0]);
  return { ...d, signature };
}

async function redeem(url: string, d: Delegation, to: Address, amount: bigint): Promise<'success' | 'reverted'> {
  const asSession = createWalletClient({ account: session, chain: anvil, transport: http(url) }).extend(publicActions);
  const call = buildRedeemCall(d, transferExecution({ token: USDC }, to, amount));
  try {
    const hash = await asSession.sendTransaction({ to: call.to, data: call.data, value: 0n });
    return (await asSession.waitForTransactionReceipt({ hash })).status;
  } catch {
    return 'reverted';
  }
}

describe.skipIf(!ready)('session permissions on the Delegation Framework deployed on Sepolia (Anvil fork)', () => {
  it('the bytecode the Anvil tests copy is the bytecode deployed on Sepolia, contract by contract', async () => {
    await onFork(async (url) => {
      const pub = pubOf(url);
      for (const [name, { address, code }] of Object.entries(frameworkFixture().contracts)) {
        expect((await pub.getCode({ address }))?.toLowerCase(), name).toBe(code.toLowerCase());
      }
    });
  }, 180_000);

  it('real USDC through the real contracts: inside the limit pays, over it reverts, revoke stops it', async () => {
    await onFork(async (url) => {
      const pub = pubOf(url);
      expect(await makeMetaMaskSmartAccount(url, user)).toBe('delegated');
      await pub.request({ method: 'anvil_dealERC20' as never, params: [user.address, USDC, toHex(100_000_000n)] as never });
      expect(await usdc(url, user.address)).toBe(100_000_000n);

      const start = Number((await pub.getBlock()).timestamp);
      const d = await grant({ chain_id: 31337, delegator: user.address, delegate: session.address, token: USDC, period_amount: 20_000_000n, period_seconds: DAY, start, expiry: start + DAY, recipient: null });
      expect(await pub.readContract({ address: DM, abi: DELEGATION_MANAGER_V13_ABI, functionName: 'getDelegationHash', args: [{ ...d, caveats: [...d.caveats] }] })).toBe(delegationHash(d));

      expect(await redeem(url, d, MERCHANT, 15_000_000n)).toBe('success');
      expect(await usdc(url, MERCHANT)).toBe(15_000_000n);
      expect(await redeem(url, d, MERCHANT, 5_000_001n)).toBe('reverted');

      const asUser = createWalletClient({ account: user, chain: anvil, transport: http(url) }).extend(publicActions);
      const disable = buildDisableCall(d);
      const hash = await asUser.sendTransaction({ to: disable.to, data: disable.data });
      expect((await asUser.waitForTransactionReceipt({ hash })).status).toBe('success');
      expect(await redeem(url, d, MERCHANT, 1n)).toBe('reverted');
      expect(await usdc(url, MERCHANT)).toBe(15_000_000n);
    });
  }, 240_000);
});
