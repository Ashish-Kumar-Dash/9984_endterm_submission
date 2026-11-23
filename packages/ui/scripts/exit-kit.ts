/**
 * Offline exit kit CLI: export your revoke kit or return leftover session-key ETH without starting the UI server.
 *
 *   pnpm exit:kit export --account <addr> [--network sepolia|anvil | --chain-id <id>] [--vault <path>] [--out <file>] [--rpc-url <url>]
 *   pnpm exit:kit sweep  --account <addr> [--network sepolia|anvil | --chain-id <id>] [--vault <path>] [--rpc-url <url>] [--to <owner>]
 *
 * Never creates a vault, key, or session key when missing, and never prints or exports any private key.
 * Sweeps only to the bound owner that the session-key filename is named for. Only Sepolia (the default) and local
 * Anvil, as everywhere in the app (R2).
 *
 * The sweep goes straight to the RPC it is given (--rpc-url, else SEPOLIA_RPC_URL, else local Anvil), not through the
 * app's egress gateway: that RPC sees your IP. Use your own node, or Tor. The transfer itself (session key to owner) is
 * public on chain either way.
 */
import '../src/load-env.ts'; // first: the repo's .env before any module reads process.env (load-env.ts)
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { ANVIL_CONFIG, SEPOLIA_CONFIG } from '@acl/config';
import { Vault } from '@acl/orchestrator';
import { SessionSignerProcess } from '@acl/signer';
import { createPublicClient, getAddress, http, isAddressEqual, type Address, type Hex } from 'viem';
import { revokeKit, sweepRawMatches, sweepValue } from '../src/exit-kit.ts';
import { keyPathFor, loadOrCreateVaultKey, vaultPath } from '../src/vault-key.ts';


const args = process.argv.slice(2);
function takeFlag(name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx < 0) return undefined;
  const val = args[idx + 1];
  args.splice(idx, 2);
  return val;
}

const explicitVault = takeFlag('--vault');
const explicitAccount = takeFlag('--account');
const explicitChainId = takeFlag('--chain-id');
const explicitNetwork = takeFlag('--network');
const explicitOut = takeFlag('--out');
const explicitRpc = takeFlag('--rpc-url');
const explicitTo = takeFlag('--to');
const command = args[0] ?? 'export';

function exitWith(code: number, msg: string): never {
  console.error(msg);
  process.exit(code);
}

/** A refusal inside a block that holds a resource (the signer process): thrown, so `finally` still closes it. */
class Refusal extends Error {
  // A plain field, not a parameter property: Node runs this file by stripping types, which has no transform for those.
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

/** Sepolia (default) or local Anvil only: the app's own networks (R2). */
function resolveChain(): { chainId: number; name: string } {
  const network = explicitNetwork?.toLowerCase();
  if (network !== undefined && network !== 'anvil' && network !== 'sepolia') exitWith(2, `unknown --network: ${explicitNetwork} (sepolia | anvil)`);
  const id = explicitChainId !== undefined ? Number(explicitChainId) : network === 'anvil' ? ANVIL_CONFIG.chainId : SEPOLIA_CONFIG.chainId;
  if (id === ANVIL_CONFIG.chainId) return { chainId: ANVIL_CONFIG.chainId, name: ANVIL_CONFIG.name };
  if (id === SEPOLIA_CONFIG.chainId) return { chainId: SEPOLIA_CONFIG.chainId, name: SEPOLIA_CONFIG.name };
  exitWith(2, `refused: chain ${explicitChainId} is not one this app uses (Sepolia ${SEPOLIA_CONFIG.chainId}, Anvil ${ANVIL_CONFIG.chainId})`);
}

const { chainId, name: networkName } = resolveChain();
const vaultFile = explicitVault ? resolve(explicitVault) : vaultPath(process.env);
const sessionKeyFileFor = (owner: Address) => `${vaultFile}.session-key.${chainId}.${owner.toLowerCase()}`;

if (command === 'export') {
  if (!explicitAccount) exitWith(2, 'pass --account <0x...> to export the revoke kit');
  let account: Address;
  try {
    account = getAddress(explicitAccount);
  } catch {
    exitWith(2, `invalid --account address: ${explicitAccount}`);
  }
  if (!existsSync(vaultFile) || !existsSync(keyPathFor(vaultFile))) {
    exitWith(2, `no vault or vault key found at ${vaultFile}`);
  }
  let vault: Vault;
  try {
    vault = new Vault({ path: vaultFile, keyHex: loadOrCreateVaultKey(keyPathFor(vaultFile)) });
  } catch (e) {
    exitWith(2, e instanceof Error ? e.message : String(e));
  }
  try {
    const permissions = vault.permissions.list(chainId, account, Math.floor(Date.now() / 1000));
    const sessPath = sessionKeyFileFor(account);
    let session: { address: Address; balance_wei: string | null } | null = null;
    if (existsSync(sessPath)) {
      const signer = await SessionSignerProcess.start({ keyPath: sessPath });
      try {
        const address = signer.address();
        let balance_wei: string | null = null;
        if (explicitRpc) {
          const client = createPublicClient({ transport: http(explicitRpc) });
          const bal = await client.getBalance({ address }).catch(() => null);
          balance_wei = bal?.toString() ?? null;
        }
        session = { address, balance_wei };
      } finally {
        signer.close();
      }
    }
    const kit = revokeKit({ chain_id: chainId, network: networkName, account, permissions, session });
    const json = `${JSON.stringify(kit, null, 2)}\n`;
    if (explicitOut) {
      const outPath = resolve(explicitOut);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, json, 'utf8');
      console.log(`wrote revoke kit to ${outPath}`);
    } else {
      process.stdout.write(json);
    }
  } finally {
    vault.close();
  }
} else if (command === 'sweep') {
  if (!explicitAccount) exitWith(2, 'pass --account <0x...> to sweep the session key bound to that owner');
  let owner: Address;
  try {
    owner = getAddress(explicitAccount);
  } catch {
    exitWith(2, `invalid --account address: ${explicitAccount}`);
  }
  if (explicitTo) {
    let dest: Address;
    try {
      dest = getAddress(explicitTo);
    } catch {
      exitWith(2, `invalid --to address: ${explicitTo}`);
    }
    if (!isAddressEqual(dest, owner)) {
      exitWith(2, `refused: sweep destination ${dest} must be the bound owner ${owner}`);
    }
  }
  const sessPath = sessionKeyFileFor(owner);
  if (!existsSync(sessPath)) exitWith(2, `no session key found at ${sessPath}`);
  const rpcUrl = explicitRpc ?? (chainId === ANVIL_CONFIG.chainId ? 'http://127.0.0.1:8545' : process.env.SEPOLIA_RPC_URL?.trim());
  if (!rpcUrl) exitWith(2, 'pass --rpc-url <url> (or set SEPOLIA_RPC_URL) to broadcast the sweep');

  const client = createPublicClient({ transport: http(rpcUrl) });
  const rpcChainId = await client.getChainId().catch(() => null);
  if (rpcChainId !== chainId) exitWith(2, `RPC chainId mismatch: expected ${chainId}, got ${rpcChainId}`);

  const signer = await SessionSignerProcess.start({ keyPath: sessPath });
  let refusal: Refusal | null = null;
  try {
    const session = signer.address();
    const [balance, gasPrice, nonce] = await Promise.all([
      client.getBalance({ address: session }),
      client.getGasPrice(),
      client.getTransactionCount({ address: session, blockTag: 'pending' }),
    ]);
    const value = sweepValue(balance, gasPrice);
    if (value === null) throw new Refusal(1, `nothing to return (balance ${balance.toString()} wei)`);

    const { raw_tx } = await signer.signSweep({
      chain_id: chainId,
      to: owner,
      value: value.toString(),
      tx: { nonce, gas_price: gasPrice.toString() },
    });
    if (!sweepRawMatches(raw_tx, { to: owner, value, chain_id: chainId })) {
      throw new Refusal(1, 'refused: signed sweep bytes did not match bound owner transfer');
    }
    const tx_hash: Hex = await client.sendRawTransaction({ serializedTransaction: raw_tx });
    console.log(JSON.stringify({ tx_hash, value_wei: value.toString(), to: owner }));
  } catch (e) {
    if (!(e instanceof Refusal)) throw e;
    refusal = e;
  } finally {
    // Always, refusals included: process.exit would skip this and leave the signer process behind.
    signer.close();
  }
  if (refusal) exitWith(refusal.code, refusal.message);
} else {
  exitWith(2, `unknown command: ${command} (export | sweep)`);
}
