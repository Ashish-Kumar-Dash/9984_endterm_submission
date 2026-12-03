/**
 * Checks that the OutcomeAssertions code on Sepolia is exactly what this repo builds.
 *
 *   node packages/assertions/scripts/check-deployment.ts [rpcUrl]
 *
 * Needs Foundry (`forge`). Compares `forge inspect OutcomeAssertions deployedBytecode` (solc pinned in foundry.toml)
 * byte for byte with `eth_getCode` at `SEPOLIA_CONFIG.outcomeAssertionsAddress`. Exit 0 on a match, 1 otherwise.
 */
import { execFileSync } from 'node:child_process';
import { SEPOLIA_CONFIG } from '../../config/src/networks.ts';

const rpcUrl = process.argv[2] ?? 'https://ethereum-sepolia-rpc.publicnode.com';
const address = SEPOLIA_CONFIG.outcomeAssertionsAddress;

const local = execFileSync('forge', ['inspect', 'OutcomeAssertions', 'deployedBytecode'], { encoding: 'utf8' }).trim().toLowerCase();
const res = await fetch(rpcUrl, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getCode', params: [address, 'latest'] }),
  signal: AbortSignal.timeout(15_000),
});
const body = (await res.json()) as { result?: string; error?: { message: string } };
if (typeof body.result !== 'string') throw new Error(`eth_getCode failed: ${body.error?.message ?? res.status}`);
const onChain = body.result.toLowerCase();

const bytes = (hex: string) => (hex.length - 2) / 2;
console.log(`address   ${address}`);
console.log(`on chain  ${bytes(onChain)} bytes`);
console.log(`local     ${bytes(local)} bytes`);
if (onChain === local) {
  console.log('MATCH: the deployed code is this repo\'s build.');
} else {
  console.log(onChain === '0x' ? 'NO CODE at this address.' : 'MISMATCH: the deployed code is not this repo\'s build.');
  process.exitCode = 1;
}
