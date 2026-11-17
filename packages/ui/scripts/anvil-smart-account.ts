/**
 * Makes the Anvil test user a smart account, so the on-chain assertions run locally the way they do on Sepolia with a
 * MetaMask smart account (dev only, never run against a real chain):
 *
 *   forge build && node packages/ui/scripts/anvil-smart-account.ts [http://127.0.0.1:8545]
 *
 * Writes OutcomeAssertions at `ANVIL_CONFIG.outcomeAssertionsAddress`, TestBatchExecutor at `EXECUTOR`, and MetaMask's
 * Delegation Framework v1.3.0 at its Sepolia addresses (packages/builder/fixtures), then delegates the test user to
 * EIP7702StatelessDeleGatorImpl, MetaMask's smart account, with a real EIP-7702 authorisation signed by Anvil's
 * published test key. The DeleGator runs the same ERC-7579 batch as the executor, and session permissions need it.
 * Runs again safely. Refuses any chain other than 31337. The UI server sees the delegation at start and sends
 * [assertPre, action, assertPost] as one batch; a plain test user keeps the simulation-only path.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ANVIL_CONFIG } from '@acl/config';
import { ADDR } from '@acl/interfaces';
import { createWalletClient, getAddress, http, publicActions, type Hex } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { anvil } from 'viem/chains';
import { installDelegationFramework, makeMetaMaskSmartAccount } from '../../builder/scripts/anvil-framework.ts';

/** Where the executor lives on Anvil. Any free address works; this one reads as "7702 executor". */
const EXECUTOR = getAddress('0x0000000000000000000000000000000000007702');

const url = process.argv[2] ?? ANVIL_CONFIG.rpcUrl;
const root = join(import.meta.dirname, '..', '..', '..');
const runtime = (file: string, name: string): Hex => {
  try {
    return JSON.parse(readFileSync(join(root, 'out', file, `${name}.json`), 'utf8')).deployedBytecode.object as Hex;
  } catch {
    console.error(`no compiled ${name} in out/; run: forge build`);
    process.exit(1);
  }
};

const user = mnemonicToAccount('test test test test test test test test test test test junk', { addressIndex: 0 });
if (user.address !== getAddress(ADDR.user)) throw new Error(`Anvil account 0 is ${user.address}, expected ADDR.user ${ADDR.user}`);
const client = createWalletClient({ account: user, chain: anvil, transport: http(url) }).extend(publicActions);

const chainId = await client.getChainId().catch((e: Error) => {
  console.error(`no node answering at ${url} (${e.message}); start one with: anvil --hardfork prague`);
  process.exit(1);
});
if (chainId !== 31337) {
  console.error(`${url} is chain ${chainId}, not Anvil (31337); refusing to write to it`);
  process.exit(1);
}

await client.request({ method: 'anvil_setCode' as never, params: [ANVIL_CONFIG.outcomeAssertionsAddress, runtime('OutcomeAssertions.sol', 'OutcomeAssertions')] as never });
await client.request({ method: 'anvil_setCode' as never, params: [EXECUTOR, runtime('TestBatchExecutor.sol', 'TestBatchExecutor')] as never });

await installDelegationFramework(url);
const result = await makeMetaMaskSmartAccount(url, user);
console.log(`${user.address} ${result === 'already' ? 'already delegates' : 'now delegates'} to MetaMask's smart account (EIP7702StatelessDeleGatorImpl); Delegation Framework v1.3.0 installed`);
console.log(`OutcomeAssertions at ${ANVIL_CONFIG.outcomeAssertionsAddress}. The test user is a smart account.`);
