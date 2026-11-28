/**
 * K6 on the batch path: a MetaMask smart account (EIP-7702) runs [assertPre, action, assertPost] as one transaction
 * from the user to the user's own address, calling ERC-7579 `execute`. K6 accepts that, and only that.
 */
import { describe, expect, it } from 'vitest';
import { ANVIL_CONFIG } from '@acl/config';
import { ADDR, UnsignedPayload } from '@acl/interfaces';
import { Sanitizer } from '@acl/sanitizer';
import { encodeAbiParameters, encodeFunctionData, parseAbi, parseAbiParameters, type Address, type Hex } from 'viem';
import { createReal, tokenRegistryFromNetwork } from '../src/index.ts';

const USER = ADDR.user as Address;
const OTHER = '0x00000000000000000000000000000000000000aa' as Address;
const calls = [
  { to: '0x00000000000000000000000000000000000000a1', value: '0', data: '0x01' },
  { to: '0x00000000000000000000000000000000000000b2', value: '50000000000000000', data: '0x' },
  { to: '0x00000000000000000000000000000000000000a1', value: '0', data: '0x02' },
];
const payload = UnsignedPayload.parse({ kind: 'BATCH', chain_id: 31337, from: USER, calls, atomic_required: true });
const BATCH_MODE = `0x01${'00'.repeat(31)}` as Hex;
const input = encodeFunctionData({
  abi: parseAbi(['function execute(bytes32 mode, bytes executionCalldata)']),
  functionName: 'execute',
  args: [BATCH_MODE, encodeAbiParameters(parseAbiParameters('(address target, uint256 value, bytes callData)[]'), [calls.map((c) => ({ target: c.to as Address, value: BigInt(c.value), callData: c.data as Hex }))])],
});

const postVerifyFor = (mined: { to: Address | null; input: Hex }) =>
  createReal({
    sanitizer: new Sanitizer({ addressBook: [], knownAddresses: [USER] }),
    resolverEnv: { addressBook: [], userAddresses: [USER], userAddress: USER, pastCounterparties: [], tokenRegistry: tokenRegistryFromNetwork(ANVIL_CONFIG) },
    configuredChain: ANVIL_CONFIG.networkId,
    knownContracts: [],
    getTransaction: async () => ({ chainId: 31337, value: 0n, ...mined }),
  }).postVerify;

describe('K6 on a batch', () => {
  const hash = `0x${'34'.repeat(32)}` as Hex;

  it('passes when the batch was sent to the user\'s own account with the approved calls', async () => {
    expect(await postVerifyFor({ to: USER, input })(payload, hash)).toBe(true);
  });

  it('fails when the same calls were sent to another contract', async () => {
    expect(await postVerifyFor({ to: OTHER, input })(payload, hash)).toBe(false);
  });
});
