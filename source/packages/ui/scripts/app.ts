/**
 * Runs the API server so the UI can switch between Anvil and Sepolia:
 *
 *   pnpm --filter @acl/ui app [anvil|sepolia] [--stub] [--profile <id>]
 *
 * The network is fixed when server.ts starts, so a switch from the UI makes the server exit with a code naming the next
 * network (src/network-switch.ts) and this script starts it again on that network with the same launch token, so the
 * open page keeps working. It also owns Anvil: started for Anvil, stopped for Sepolia, because both need 127.0.0.1:8545
 * (Anvil, or the checking gateway [13] MetaMask uses). Run the UI as usual with `pnpm app:ui`.
 */
import '../src/load-env.ts'; // first: the repo's .env before any module reads process.env (load-env.ts)
import { ANVIL_CONFIG } from '@acl/config';
import { loadSettings, settingsPath } from '@acl/settings';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { networkForExit, type Network } from '../src/network-switch.ts';
import { ANVIL_ARGS, anvilBinary, ensureValidAnvilState } from './anvil.ts';
import { ensureTor } from './tor.ts';


/**
 * Tor is started when enabled in Settings.
 */
async function startTorIfChosen(): Promise<void> {
  let settings = null;
  try {
    settings = loadSettings(settingsPath());
  } catch {
    return; // an invalid settings file: the server reports it and refuses requests
  }
  if (settings?.privacy.broadcast !== 'TOR') return;
  await ensureTor(settings?.tor_proxy).catch((e: Error) => console.warn(`[app] Tor could not be started: ${e.message} Requests will fail closed until Tor listens on 127.0.0.1:9050.`));
}

const RPC = 'http://127.0.0.1:8545';
const argv = process.argv.slice(2);
let network: Network = argv.includes('anvil') ? 'anvil' : 'sepolia';
const passThrough = argv.filter((a) => a !== 'anvil' && a !== 'sepolia' && a !== '--smart-account');
const token = randomBytes(32).toString('hex');
const here = import.meta.dirname;

let anvil: ChildProcess | null = null;
let server: ChildProcess | null = null;
let stopping = false;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function rpc(method: string, params: unknown[]): Promise<string | null> {
  try {
    const res = await fetch(RPC, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(1_000),
    });
    return ((await res.json()) as { result?: string }).result ?? null;
  } catch {
    return null;
  }
}

const chainAt8545 = async () => Number(await rpc('eth_chainId', [])) || null;

const hasTestTokens = async () => {
  const codes = await Promise.all(Object.values(ANVIL_CONFIG.registryTokens).map((t) => rpc('eth_getCode', [t.address, 'latest'])));
  return codes.every((c) => !!c && c !== '0x');
};

async function startAnvil(): Promise<void> {
  if ((await chainAt8545()) === 31337) {
    console.log('[app] Anvil already running on 8545 (not started here, so switching to Sepolia cannot stop it)');
    return;
  }
  ensureValidAnvilState();
  // No anvil binary (Foundry not installed) is an 'error' event, not an exit: without a handler it ended this process.
  let failed: Error | null = null;
  const a = spawn(anvilBinary(), ANVIL_ARGS, { stdio: 'ignore' });
  anvil = a;
  a.on('error', (e) => { failed = e; if (anvil === a) anvil = null; });
  a.on('exit', () => { if (anvil === a) anvil = null; });
  for (let i = 0; i < 50 && !failed && (await chainAt8545()) !== 31337; i++) await sleep(200);
  if (failed) throw new Error(`Anvil could not be started (${(failed as Error).message}). Install Foundry (https://getfoundry.sh) or set ACL_ANVIL.`);
  if ((await chainAt8545()) !== 31337) throw new Error('Anvil did not start on 8545');
  // The state file keeps the test tokens; set them up only on a new chain, so balances are not minted again.
  if (!(await hasTestTokens())) {
    const code = await new Promise((done) => spawn(process.execPath, [resolve(here, 'anvil-setup.ts')], { stdio: 'inherit' }).on('exit', done));
    if (code !== 0) throw new Error('anvil-setup failed');
  }
  // `--smart-account`: the test user delegates to a batch executor, so the on-chain assertions run (needs `forge build`).
  if (argv.includes('--smart-account')) {
    const code = await new Promise((done) => spawn(process.execPath, [resolve(here, 'anvil-smart-account.ts')], { stdio: 'inherit' }).on('exit', done));
    if (code !== 0) throw new Error('anvil-smart-account failed');
  }
}

async function stopAnvil(): Promise<void> {
  if (!anvil) return;
  const exited = new Promise((r) => anvil!.once('exit', r));
  anvil.kill();
  await exited;
}

async function prepare(): Promise<void> {
  if (network === 'anvil') await startAnvil();
  else await stopAnvil();
  await startTorIfChosen();
}

function startServer(fallback: Network | null): void {
  const startedAt = Date.now();
  // Same flags as the package scripts: only Anvil's test signer needs the test-build condition.
  const flags = network === 'anvil' ? ['--conditions=acl-test-build'] : [];
  server = spawn(process.execPath, [...flags, resolve(here, '..', 'src', 'server.ts'), network, ...passThrough], {
    stdio: 'inherit',
    env: { ...process.env, ACL_SUPERVISED: '1', ACL_LAUNCH_TOKEN: token },
  });
  server.on('exit', (code) => {
    server = null;
    const next = networkForExit(code);
    // The previous network is a fallback for a failed start only; a crash after running a while exits as before.
    if (fallback && Date.now() - startedAt > 60_000) fallback = null;
    if (stopping || (!next && !fallback)) return void stopAnvil().then(() => process.exit(code ?? 0));
    // A switch, or a failed start right after one (Sepolia RPC down, say): go back to the network that worked.
    const from = network;
    network = next ?? fallback!;
    console.log(next ? `[app] switching ${from} -> ${network}` : `[app] ${from} failed to start; back to ${network}`);
    const giveUp = (e: Error) => { console.error(`[app] ${e.message}`); return stopAnvil().then(() => process.exit(1)); };
    prepare()
      .then(() => startServer(next ? from : null))
      .catch((e: Error) => {
        if (!next) return giveUp(e);
        // A switch the new network could not be prepared for (Anvil not installed, say): back to the one that ran, so
        // the page keeps working and reports that the switch failed.
        console.error(`[app] ${e.message}`);
        console.log(`[app] could not switch to ${network}; back to ${from}`);
        network = from;
        return prepare().then(() => startServer(null)).catch(giveUp);
      });
  });
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    stopping = true;
    if (server) server.kill(sig);
    else void stopAnvil().then(() => process.exit(0));
  });
}

await prepare();
startServer(null);
