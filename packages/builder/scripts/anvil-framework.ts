/**
 * Puts the MetaMask Delegation Framework v1.3.0 on a local Anvil at its Sepolia addresses, and makes an Anvil test
 * account a MetaMask smart account (EIP-7702 delegated to EIP7702StatelessDeleGatorImpl), the account type session
 * permissions need. Dev and tests only: refuses any chain other than 31337.
 *
 * The bytecode is `fixtures/delegation-framework-v1.3.0.json` (fetch-delegation-framework.ts). `anvil_setCode` skips
 * constructors, which is what we want: DelegationManager starts with no owner and unpaused, and the enforcers and the
 * DeleGator keep their constructor arguments as immutables inside the copied bytecode.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createWalletClient, http, publicActions, type Hex, type LocalAccount } from 'viem';
import { anvil } from 'viem/chains';
import { DELEGATION_FRAMEWORK } from '../src/permission.ts';

interface Fixture { version: string; contracts: Record<string, { address: Hex; code: Hex }> }
export const frameworkFixture = (): Fixture =>
  JSON.parse(readFileSync(join(import.meta.dirname, '..', 'fixtures', `delegation-framework-v${DELEGATION_FRAMEWORK.version}.json`), 'utf8')) as Fixture;

async function call<T>(url: string, method: string, params: unknown[]): Promise<T> {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = (await r.json()) as { result?: T; error?: { message: string } };
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result as T;
}

async function assertAnvil(url: string): Promise<void> {
  const id = BigInt(await call<Hex>(url, 'eth_chainId', []));
  if (id !== 31337n) throw new Error(`${url} is chain ${id}, not Anvil (31337); refusing to write to it`);
}

/** Writes every fixture contract at its address. Safe to run again. */
export async function installDelegationFramework(url: string): Promise<void> {
  await assertAnvil(url);
  for (const { address, code } of Object.values(frameworkFixture().contracts)) await call(url, 'anvil_setCode', [address, code]);
}

/** Delegates `account` to the DeleGator with a real EIP-7702 authorisation it signs itself. Safe to run again. */
export async function makeMetaMaskSmartAccount(url: string, account: LocalAccount): Promise<'delegated' | 'already'> {
  await assertAnvil(url);
  const impl = DELEGATION_FRAMEWORK.contracts.EIP7702StatelessDeleGatorImpl;
  const designator = `0xef0100${impl.slice(2).toLowerCase()}`;
  const client = createWalletClient({ account, chain: anvil, transport: http(url) }).extend(publicActions);
  if ((await client.getCode({ address: account.address }))?.toLowerCase() === designator) return 'already';
  // `executor: 'self'`: the account sends the authorisation in its own transaction, so it signs for nonce + 1.
  const authorization = await client.signAuthorization({ contractAddress: impl, executor: 'self' });
  const hash = await client.sendTransaction({ to: account.address, data: '0x', authorizationList: [authorization] });
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success' || (await client.getCode({ address: account.address }))?.toLowerCase() !== designator) {
    throw new Error('the EIP-7702 delegation to the DeleGator did not take effect');
  }
  return 'delegated';
}
