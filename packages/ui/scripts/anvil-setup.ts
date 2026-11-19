/**
 * Puts the test tokens on a fresh Anvil so the UI can do more than send ETH (dev only, never run against a real chain):
 *
 *   node packages/ui/scripts/anvil-setup.ts [http://127.0.0.1:8545]
 *
 * `ANVIL_CONFIG.registryTokens` names USDC and WETH at fixed addresses, but nothing deploys them. This writes a
 * minimal ERC-20 there with `anvil_setCode`, sets name, symbol and decimals in storage (`setCode` skips the
 * constructor), and mints to the Anvil test user. Refuses any chain other than 31337.
 *
 * `MOCK_ERC20_RUNTIME` is packages/assertions/test/MockERC20.sol, compiled with:
 *   forge inspect packages/assertions/test/MockERC20.sol:MockERC20 deployedBytecode
 * Storage layout (forge inspect ... storageLayout): name 0, symbol 1, decimals 2, balanceOf 3, allowance 4.
 */
import { ANVIL_CONFIG } from '@acl/config';
import { ADDR } from '@acl/interfaces';
import { encodeFunctionData, parseUnits, toHex, type Hex } from 'viem';

const MOCK_ERC20_RUNTIME = '0x6080604081815260049182361015610015575f80fd5b5f3560e01c90816306fdde03146104d457508063095ea7b31461046657806323b872dd14610329578063313ce5671461030857806340c10f19146102b357806370a082311461027c57806395d89b411461015a578063a9059cbb146100cf5763dd62ed3e14610082575f80fd5b346100cb57806003193601126100cb5760209161009d6105f2565b6100a5610608565b6001600160a01b039182165f908152928552838320911682528352819020549051908152f35b5f80fd5b50346100cb57806003193601126100cb576020906100eb6105f2565b60243590335f526003845261010582845f2054101561061e565b335f5260038452825f2061011a83825461065f565b905560018060a01b031690815f5260038452825f2061013a828254610680565b905582519081525f8051602061068e833981519152843392a35160018152f35b50346100cb575f3660031901126100cb578051905f60018054908160011c9060018316928315610272575b602093848410811461025f5783885290811561024357506001146101ed575b505050829003601f01601f191682019267ffffffffffffffff8411838510176101da57508291826101d69252826105ab565b0390f35b604190634e487b7160e01b5f525260245ffd5b60015f908152929350837fb10e2d527612073b26eecdfd717e6a320cf44b4afac2b0732d9fcbe2b7fa0cf65b83851061022f57505050508301015f80806101a4565b805488860183015293019284908201610219565b60ff1916878501525050151560051b84010190505f80806101a4565b602289634e487b7160e01b5f525260245ffd5b91607f1691610185565b50346100cb5760203660031901126100cb576020906001600160a01b036102a16105f2565b165f5260038252805f20549051908152f35b50346100cb57806003193601126100cb575f5f8051602061068e83398151915260206102dd6105f2565b6024359060018060a01b031694858552600383528085206102ff838254610680565b905551908152a3005b50346100cb575f3660031901126100cb5760209060ff600254169051908152f35b50346100cb5760603660031901126100cb576103436105f2565b9161034c610608565b6044359160018060a01b0380951691825f5260209586916003835261037686885f2054101561061e565b845f52838352865f20335f5283525f19875f2054036103dd575b5f8051602061068e8339815191529350845f5260038352865f206103b587825461065f565b90551693845f5260038252855f206103ce828254610680565b90558551908152a35160018152f35b915091835f52808752855f20335f52875284865f20541061042c579186915f8051602061068e83398151915293855f528352865f20335f528352865f2061042587825461065f565b9055610390565b855162461bcd60e51b8152908101879052601460248201527345524332303a20616c6c6f77616e6365206c6f7760601b6044820152606490fd5b50346100cb57806003193601126100cb576020916104826105f2565b9060243590335f528452825f209160018060a01b031691825f52845280835f205582519081527f8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925843392a35160018152f35b919050346100cb575f3660031901126100cb575f805460018160011c90600183169283156105a1575b602093848410811461025f57838852908115610243575060011461054d57505050829003601f01601f191682019267ffffffffffffffff8411838510176101da57508291826101d69252826105ab565b5f808052929350837f290decd9548b62a8d60345a988386fc84ba6bc95484008f6362f93160ef3e5635b83851061058d57505050508301015f80806101a4565b805488860183015293019284908201610577565b91607f16916104fd565b602080825282518183018190529093925f5b8281106105de57505060409293505f838284010152601f8019910116010190565b8181018601518482016040015285016105bd565b600435906001600160a01b03821682036100cb57565b602435906001600160a01b03821682036100cb57565b1561062557565b60405162461bcd60e51b815260206004820152601260248201527145524332303a2062616c616e6365206c6f7760701b6044820152606490fd5b9190820391821161066c57565b634e487b7160e01b5f52601160045260245ffd5b9190820180921161066c5756feddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3efa2646970667358221220986c93cb4e9fce13386b80a2d3db76bd8551a018e1d9e7a7eb19ac976cca364f64736f6c63430008180033' as Hex;

const url = process.argv[2] ?? ANVIL_CONFIG.rpcUrl;
let id = 0;
async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
  const j = (await r.json()) as { result?: T; error?: { message: string } };
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result as T;
}

/** A Solidity short string (< 32 bytes) as it sits in its storage slot: the bytes left-aligned, length * 2 at the end. */
function shortString(s: string): Hex {
  const bytes = new TextEncoder().encode(s);
  if (bytes.length > 31) throw new Error(`${s}: too long for a short string`);
  const slot = new Uint8Array(32);
  slot.set(bytes, 0);
  slot[31] = bytes.length * 2;
  return toHex(slot);
}

const chainId = Number(await rpc<string>('eth_chainId', []).catch((e: Error) => {
  console.error(`no node answering at ${url} (${e.message}); start one with: anvil --hardfork prague`);
  process.exit(1);
}));
if (chainId !== 31337) {
  console.error(`${url} is chain ${chainId}, not Anvil (31337); refusing to write to it`);
  process.exit(1);
}

const MINT_ABI = [{ type: 'function', name: 'mint', stateMutability: 'nonpayable', inputs: [{ name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' }], outputs: [] }] as const;
const MINT: Record<string, string> = { USDC: '10000', WETH: '100', USDT: '10000', DAI: '10000', LINK: '500', UNI: '500' };
const TOKEN_NAMES: Record<string, string> = {
  USDC: 'USD Coin (test)',
  WETH: 'Wrapped Ether (test)',
  USDT: 'Tether USD (test)',
  DAI: 'Dai Stablecoin (test)',
  LINK: 'Chainlink (test)',
  UNI: 'Uniswap (test)',
};

for (const t of Object.values(ANVIL_CONFIG.registryTokens)) {
  await rpc('anvil_setCode', [t.address, MOCK_ERC20_RUNTIME]);
  await rpc('anvil_setStorageAt', [t.address, toHex(0, { size: 32 }), shortString(TOKEN_NAMES[t.symbol] ?? `${t.symbol} (test)`)]);
  await rpc('anvil_setStorageAt', [t.address, toHex(1, { size: 32 }), shortString(t.symbol)]);
  await rpc('anvil_setStorageAt', [t.address, toHex(2, { size: 32 }), toHex(t.decimals, { size: 32 })]);
  const amount = parseUnits(MINT[t.symbol] ?? '1000', t.decimals);
  const data = encodeFunctionData({ abi: MINT_ABI, functionName: 'mint', args: [ADDR.user as Hex, amount] });
  // Sent from the user's own unlocked Anvil account, so no key is needed here.
  const hash = await rpc<Hex>('eth_sendTransaction', [{ from: ADDR.user, to: t.address, data }]);
  console.log(`${t.symbol.padEnd(5)} at ${t.address}: minted ${MINT[t.symbol] ?? '1000'} to ${ADDR.user} (${hash})`);
}
// Minimal AggregatorV3Interface.latestRoundData() mock returning (1, storage[0], block.timestamp, block.timestamp, 1).
const MOCK_AGGREGATOR_V3_RUNTIME = '0x60016000526000546020524280604052606052600160805260a06000f3' as Hex;
const ANVIL_MOCK_FEEDS: ReadonlyArray<{ symbol: string; address: Hex; priceUsd8: bigint }> = [
  { symbol: 'ETH/USD', address: '0x694AA1769357215DE4FAC081bf1f309aDC325306', priceUsd8: 2500_00000000n },
  { symbol: 'USDC/USD', address: '0xA2F78ab2355fe2f984D808B5CeE7FD0A93D5270E', priceUsd8: 1_00000000n },
];
for (const f of ANVIL_MOCK_FEEDS) {
  await rpc('anvil_setCode', [f.address, MOCK_AGGREGATOR_V3_RUNTIME]);
  await rpc('anvil_setStorageAt', [f.address, toHex(0, { size: 32 }), toHex(f.priceUsd8, { size: 32 })]);
  console.log(`${f.symbol.padEnd(8)} feed at ${f.address}: \$${Number(f.priceUsd8) / 1e8}`);
}
console.log('Anvil is ready.');
