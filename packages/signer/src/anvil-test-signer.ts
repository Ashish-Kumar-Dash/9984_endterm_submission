/**
 * AnvilTestSigner (§5.12, I-E5). Test builds only: `@acl/signer/anvil-test` resolves to this file only under the
 * `acl-test-build` condition (`node --conditions=acl-test-build`). Anything else, including a product bundle, gets
 * anvil-test-disabled.ts. It is not exported from the package's main entry.
 *
 * Guards: chain 31337 only (in the payload and on the connected node), and Anvil's public test accounts only. Those accounts
 * come from Anvil's published default mnemonic, are funded only on local chains, and protect nothing.
 */
import { assertChain, SignerError, isHash, rpcCall, type Eip1193, type SignOutcome, type SignRequest, type SignerAdapter } from './adapter.ts';
import { isAddressEqual, type Hex } from 'viem';
import { mnemonicToAccount, type HDAccount } from 'viem/accounts';

const ANVIL_CHAIN_ID = 31337;
const ANVIL_PUBLIC_MNEMONIC = 'test test test test test test test test test test test junk';
const ACCOUNT_COUNT = 10;

let cached: HDAccount[] | undefined;
const accounts = () => (cached ??= Array.from({ length: ACCOUNT_COUNT }, (_, addressIndex) => mnemonicToAccount(ANVIL_PUBLIC_MNEMONIC, { addressIndex })));

export class AnvilTestSigner implements SignerAdapter {
  readonly kind = 'AnvilTestSigner';
  private readonly rpc: Eip1193;

  constructor(rpc: Eip1193) {
    this.rpc = rpc;
  }

  async sign({ payload: p }: SignRequest): Promise<SignOutcome> {
    if (p.chain_id !== ANVIL_CHAIN_ID) throw new SignerError('WRONG_CHAIN');
    await assertChain(this.rpc, ANVIL_CHAIN_ID);
    const account = accounts().find((a) => isAddressEqual(a.address, p.from as Hex));
    if (!account) throw new SignerError('NOT_A_TEST_ACCOUNT');

    if (p.kind === 'TYPED_DATA') {
      const signature = await account.signTypedData(p.typed_data as Parameters<HDAccount['signTypedData']>[0]);
      return { status: 'SIGNED', kind: 'TYPED_DATA', signature };
    }
    // A batch must run atomically through the smart account (§5.9), which BC2 deploys. Never send its calls one by one.
    if (p.kind === 'BATCH') throw new SignerError('UNSUPPORTED_KIND');

    const call = p.calls[0];
    if (!call) throw new SignerError('UNSUPPORTED_KIND');
    const tx = rpcCall(call);
    const [nonce, gas, gasPrice] = (await Promise.all([
      this.rpc.request({ method: 'eth_getTransactionCount', params: [account.address, 'pending'] }),
      this.rpc.request({ method: 'eth_estimateGas', params: [{ from: account.address, ...tx }] }),
      this.rpc.request({ method: 'eth_gasPrice' }),
    ])) as [Hex, Hex, Hex];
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
    return { status: 'SUBMITTED', kind: 'TX', tx_hash, raw_tx };
  }
}
