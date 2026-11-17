/**
 * Writes `packages/builder/fixtures/delegation-framework-v1.3.0.json`: the runtime bytecode of the MetaMask Delegation
 * Framework v1.3.0 contracts the session permissions use, read from Sepolia. Anvil tests and
 * `packages/ui/scripts/anvil-smart-account.ts` copy it to the same addresses with `anvil_setCode`, so the real
 * enforcers run locally with no fork and no network at test time.
 *
 *   node packages/builder/scripts/fetch-delegation-framework.ts [sepolia-rpc-url]
 *
 * Refuses to write a contract with no code, or a chain other than Sepolia.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { keccak256, type Hex } from 'viem';
import { DELEGATION_FRAMEWORK } from '../src/permission.ts';

const url = process.argv[2] ?? process.env.SEPOLIA_RPC_URL ?? 'https://ethereum-sepolia-rpc.publicnode.com';
let id = 0;
async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
  const j = (await r.json()) as { result?: T; error?: { message: string } };
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result as T;
}

if (BigInt(await rpc<Hex>('eth_chainId', [])) !== 11155111n) throw new Error(`${url} is not Sepolia`);
const contracts: Record<string, { address: string; code_hash: Hex; code: Hex }> = {};
for (const [name, address] of Object.entries(DELEGATION_FRAMEWORK.contracts)) {
  const code = await rpc<Hex>('eth_getCode', [address, 'latest']);
  if (!code || code === '0x') throw new Error(`${name} at ${address} has no code on Sepolia`);
  contracts[name] = { address, code_hash: keccak256(code), code };
}
const out = join(import.meta.dirname, '..', 'fixtures', `delegation-framework-v${DELEGATION_FRAMEWORK.version}.json`);
writeFileSync(out, `${JSON.stringify({ version: DELEGATION_FRAMEWORK.version, source: 'Sepolia eth_getCode', contracts }, null, 2)}\n`);
console.log(`wrote ${Object.keys(contracts).length} contracts to ${out}`);
