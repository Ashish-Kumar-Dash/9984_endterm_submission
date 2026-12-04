/**
 * End-to-end demo through the real orchestrator (§16). Dev entry point, not product code.
 *
 * This is the one path where the pieces meet: [1a] sanitiser → [2]–[5] access layer → [6] policy → [7] builder →
 * [8] assertions → [9] verifier → render model → approval digest → [10] signer → K6 → [12] audit ledger. Everything it
 * prints is read back out of the real `AuditLog`, so the four ledger columns are the stored rows, not console text.
 *
 *   node --conditions=acl-test-build packages/orchestrator/src/runOrchestratedDemo.ts anvil "Send 0.05 ETH to Alice"
 *   node ... runOrchestratedDemo.ts anvil --stub "Send 0.05 ETH to Alice"   # spine only, no model server
 *
 * `--stub` runs the registry's stubs for [1a] and [2]–[5], which needs no `llama-server`. Without it the real access
 * layer runs and a model server must be listening, or the planner fails and the request ends in CLARIFYING — which is
 * the designed behaviour, not a crash.
 */
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ANVIL_CONFIG, SEPOLIA_CONFIG, type NetworkConfig } from '@acl/config';
import { ADDR } from '@acl/interfaces';
import { Sanitizer } from '@acl/sanitizer';
import { createPublicClient, http, parseEther, type Hex } from 'viem';
import type { Eip1193, SignerAdapter } from '@acl/signer';
import { AuditLog } from './audit-store.ts';
import { Orchestrator, type Settings } from './pipeline.ts';
import { createReal, limitsFromNetwork } from './real.ts';
import { createRegistry, type ComponentConfig } from './registry.ts';
import { createStubs, type StubWorld } from './stubs.ts';
// Test builds only: resolves to the real signer under `--conditions=acl-test-build`, and to the disabled stub otherwise.
import { AnvilTestSigner } from '@acl/signer/anvil-test';

const ALICE = ADDR.alice;
/**
 * One address book for three consumers with three shapes: the sanitiser's `ContactEntry` needs `provenance`, while the
 * resolver's `ContactRef` and `StubWorld` do not and ignore it. Saved by the user, so `ADDRESS_BOOK`, never
 * `ADDRESS_BOOK_FROM_EXTERNAL` — that label is for a contact a document talked us into.
 */
const BOOK = [
  { contact_id: 'alice', label: 'Alice', address: ALICE, provenance: 'ADDRESS_BOOK' as const },
  { contact_id: 'bob', label: 'Bob', address: ADDR.vendor, provenance: 'ADDRESS_BOOK' as const },
];

const argv = process.argv.slice(2);
const useStubs = argv.includes('--stub');
const networkName = argv.find((a) => a === 'anvil' || a === 'sepolia') ?? 'anvil';
const request = argv.find((a) => !a.startsWith('--') && a !== 'anvil' && a !== 'sepolia') ?? 'Send 0.05 ETH to Alice';
// Sepolia goes through a gateway listener: 127.0.0.1:8545 unless EGRESS_RPC_URL names another.
const network: NetworkConfig = networkName === 'sepolia'
  ? { ...SEPOLIA_CONFIG, rpcUrl: process.env.EGRESS_RPC_URL || SEPOLIA_CONFIG.rpcUrl }
  : ANVIL_CONFIG;

function show(label: string, value: unknown): void {
  console.log(`\n== ${label}`);
  console.log(typeof value === 'string' ? value : JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
}

async function main(): Promise<void> {
  const dir = join(process.cwd(), '.demo');
  mkdirSync(dir, { recursive: true });
  rmSync(join(dir, 'audit.db'), { force: true });
  const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'ab'.repeat(32) });

  const client = createPublicClient({ transport: http(network.rpcUrl) });
  const rpc = client as unknown as Eip1193;

  // `submit` never calls the chain, so a dead node only shows up at the signer as a generic WALLET_ERROR. Say it here
  // instead, where the message can name the URL.
  const chainId = await client.getChainId().catch(() => null);
  if (chainId === null) throw new Error(`no node answering at ${network.rpcUrl} — start one with: anvil --hardfork prague`);
  if (chainId !== network.chainId) throw new Error(`node at ${network.rpcUrl} reports chain ${chainId}, expected ${network.chainId}`);

  const settings: Settings = {
    from: ADDR.user,
    chain_id: network.chainId,
    limits: limitsFromNetwork(network),
    path: 'PER_ACTION',
    act_mode: false,
    within_delegation_scope: null,
    // Anvil's signer refuses a batch, so nothing can enforce postconditions atomically here: the request is
    // simulation-only by construction and the confirmation screen says so.
    assertion_contract: network.outcomeAssertionsAddress,
    atomic_supported: false,
    eth_gas_budget_wei: parseEther('0.01'),
    registry_tokens: Object.values(network.registryTokens).map((t) => t.address),
    registry_token_symbols: Object.fromEntries(Object.values(network.registryTokens).map((t) => [t.address.toLowerCase(), t.symbol])),
    known_spenders: Object.values(network.allowlistedSpenders).map((s) => s.address),
  };

  const world: StubWorld = {
    chain_id: network.chainId,
    addressBook: BOOK,
    pastCounterparties: [ALICE],
    getTransaction: async (hash: Hex) => {
      const t = await client.getTransaction({ hash });
      return { to: t.to, value: t.value.toString(), input: t.input };
    },
  };
  const stubs = createStubs(world);

  const real = createReal({
    sanitizer: new Sanitizer({ addressBook: BOOK, knownAddresses: [ADDR.user] }),
    resolverEnv: { addressBook: BOOK, userAddresses: [ADDR.user], userAddress: ADDR.user, pastCounterparties: [ALICE] },
    configuredChain: network.networkId,
    knownContracts: Object.values(network.registryTokens).map((t) => t.address),
    getTransaction: async (hash: Hex) => {
      const t = await client.getTransaction({ hash });
      return { chainId: network.chainId, to: t.to, value: t.value, input: t.input };
    },
  });

  // Every component real, except the two that need a model server when `--stub` is passed.
  const config: ComponentConfig = {
    sanitizer: useStubs ? 'stub' : 'real',
    understand: useStubs ? 'stub' : 'real',
    assertions: 'real',
    builder: 'real',
    verifier: 'real',
    postVerify: 'real',
  };
  const registry = createRegistry(config, stubs, real);
  const orchestrator = new Orchestrator({ registry, log, settings, rpc });

  show('request', `${request}   (network ${network.name}, chain ${network.chainId}, components ${useStubs ? 'spine-only' : 'all real'})`);

  const submitted = await orchestrator.submit({ request_id: 'demo-1', turn: 1, text: request, segments: [{ text: request, pasted: false }] });
  show('state after submit', submitted.state);
  show('policy verdict (I4)', submitted.verdict);
  if (submitted.pending) {
    show('what the user is shown (render model)', submitted.pending.render_model);
    show('approval digest (what gets bound)', submitted.pending.digest);
  }

  if (submitted.state !== 'AWAITING_CONFIRM') {
    show('stopped before the wallet', `state ${submitted.state} — nothing was signed`);
  } else if (network.chainId !== 31337) {
    show('stopped before the wallet', 'only Anvil has a CLI signer; Sepolia needs MetaMask in the UI');
  } else {
    const signer: SignerAdapter = new AnvilTestSigner(rpc);
    const done = await orchestrator.confirm(submitted, signer);
    show('state after confirm', done.state);
    show('tx hash', done.tx_hash ?? '(none)');
    show('K6 post-verification', done.post_verified ?? '(not run)');
  }

  // Every event the request wrote, in order. The last exported line is the chain head, not an event.
  const events = [...log.exportJsonl()].slice(0, -1).map((l) => (JSON.parse(l) as { event: { event: string; stub?: boolean; data: Record<string, unknown> } }).event);
  show(
    'audit events, in order',
    events
      .map((e) => {
        const reason = e.data['reason'] ?? e.data['reason_code'] ?? e.data['detail'] ?? e.data['to'];
        return `${e.event}${e.stub ? '  [stub]' : ''}${reason === undefined ? '' : `  ${JSON.stringify(reason)}`}`;
      })
      .join('\n'),
  );

  const [row] = log.ledger();
  show('audit ledger, four columns (§5.13)', row ? { request_id: row.request_id, proposed: row.proposed.length, authorised: row.authorised.length, signed: row.signed.length, disclosed: row.disclosed.length } : '(no row)');
  show('ledger hash chain intact', log.verify().ok);
  log.close();
}

main().catch((e: unknown) => {
  console.error('\ndemo failed:', e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
