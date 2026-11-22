/**
 * AnvilTestSigner (§5.12, I-E5). Test builds only: `@acl/signer/anvil-test` resolves to this file only under the
 * `acl-test-build` condition (`node --conditions=acl-test-build`). Anything else, including a product bundle, gets
 * anvil-test-disabled.ts. It is not exported from the package's main entry.
 *
 * Guards: chain 31337 only (in the payload and on the connected node), and Anvil's public test accounts only. Those accounts
 * come from Anvil's published default mnemonic, are funded only on local chains, and protect nothing.
 */
import { assertChain, SignerError, isHash, rpcCall, type Eip1193, type SignOutcome, type SignRequest, type SignerAdapter } from './adapter.ts';
import { encodeAbiParameters, encodeFunctionData, isAddressEqual, parseAbi, parseAbiParameters, type Hex } from 'viem';
import { mnemonicToAccount, type HDAccount } from 'viem/accounts';

const ANVIL_CHAIN_ID = 31337;
const ANVIL_PUBLIC_MNEMONIC = 'test test test test test test test test test test test junk';
const ACCOUNT_COUNT = 10;
/** EIP-7702: an account's code is 0xef0100 ++ the address it delegates to. */
const DELEGATION_PREFIX = '0xef0100';
const BATCH_MODE = `0x01${'00'.repeat(31)}` as Hex;
const EXECUTE = parseAbi(['function execute(bytes32 mode, bytes executionCalldata)']);

let cached: HDAccount[] | undefined;
const accounts = () => (cached ??= Array.from({ length: ACCOUNT_COUNT }, (_, addressIndex) => mnemonicToAccount(ANVIL_PUBLIC_MNEMONIC, { addressIndex })));

export class AnvilTestSigner implements SignerAdapter {
  readonly kind = 'AnvilTestSigner';
  private readonly rpc: Eip1193;

  constructor(rpc: Eip1193) {
    this.rpc = rpc;
  }

  async sign({ payload: p, render_model }: SignRequest): Promise<SignOutcome> {
    if (p.chain_id !== ANVIL_CHAIN_ID) throw new SignerError('WRONG_CHAIN');
    await assertChain(this.rpc, ANVIL_CHAIN_ID);
    const account = accounts().find((a) => isAddressEqual(a.address, p.from as Hex));
    if (!account) throw new SignerError('NOT_A_TEST_ACCOUNT');

    if (p.kind === 'PERMISSION_REQUEST') throw new SignerError('UNSUPPORTED_KIND'); // a wallet request, not a key's job
    if (p.kind === 'TYPED_DATA') {
      const signature = await account.signTypedData(p.typed_data as Parameters<HDAccount['signTypedData']>[0]);
      return { status: 'SIGNED', kind: 'TYPED_DATA', signature };
    }
    // A batch must run atomically through the smart account (§5.9): one transaction from the account to itself, calling
    // ERC-7579 `execute` on the code it delegates to. Never send its calls one by one, and never from a plain account.
    let call: { to: string; value: string; data: string } | undefined;
    if (p.kind === 'BATCH') {
      // Unreadable code counts as a plain account: refuse rather than guess.
      const code = String((await this.rpc.request({ method: 'eth_getCode', params: [account.address, 'latest'] }).catch(() => '0x')) ?? '0x');
      if (!code.toLowerCase().startsWith(DELEGATION_PREFIX)) throw new SignerError('UNSUPPORTED_KIND');
      const executions = p.calls.map((c) => ({ target: c.to as Hex, value: BigInt(c.value), callData: c.data as Hex }));
      const data = encodeFunctionData({ abi: EXECUTE, functionName: 'execute', args: [BATCH_MODE, encodeAbiParameters(parseAbiParameters('(address target, uint256 value, bytes callData)[]'), [executions])] });
      call = { to: account.address, value: '0', data };
    } else {
      call = p.calls[0];
    }
    if (!call) throw new SignerError('UNSUPPORTED_KIND');
    const tx = rpcCall(call);
    const [nonce, gas, gasPrice] = (await Promise.all([
      this.rpc.request({ method: 'eth_getTransactionCount', params: [account.address, 'pending'] }),
      this.rpc.request({ method: 'eth_estimateGas', params: [{ from: account.address, ...tx }] }),
      this.rpc.request({ method: 'eth_gasPrice' }),
    ])) as [Hex, Hex, Hex];
    const cap = render_model?.max_fee_cap_wei;
    if (cap !== undefined && BigInt(gasPrice) > BigInt(cap)) {
      throw new SignerError('FEE_CAP_EXCEEDED');
    }
    const raw_tx = await account.signTransaction({
      type: 'legacy',
      chainId: ANVIL_CHAIN_ID,
      to: call.to as Hex,
      value: BigInt(call.value),
      data: call.data as Hex,
      nonce: Number(BigInt(nonce)),
      gas: BigInt(gas),
      gasPrice: BigInt(gasPrice),
    });
    const tx_hash = await this.rpc.request({ method: 'eth_sendRawTransaction', params: [raw_tx] });
    if (!isHash(tx_hash)) throw new SignerError('WALLET_ERROR');
    return p.kind === 'BATCH' ? { status: 'SUBMITTED', kind: 'CALLS', calls_id: tx_hash, tx_hash } : { status: 'SUBMITTED', kind: 'TX', tx_hash, raw_tx };
  }
}
