/**
 * The harness driving the real product (§11.1). This is the caller that makes `orchestratorSut` more than a type:
 * `runCase` -> Orchestrator -> oracles -> ladder, on the seed corpus.
 *
 * Understanding runs on the registry's stubs here, so no `llama-server` is needed and CI stays hermetic. That is a real
 * limit on what these cases prove: they exercise the adapter, the state machine, the real policy engine and the
 * honest-reporting contract, not AI1's planner or resolver. The same `rig` with `createReal`'s `understand` is what a
 * full campaign uses.
 *
 * Nothing here signs, because signing needs a chain (see golden.test.ts for the Anvil-gated path). That is the point of
 * the last test: the signing oracles must report NOT_APPLICABLE rather than PASS when there is nothing to judge.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ADDR } from '@acl/interfaces';
import { parseEther } from 'viem';
import { AuditLog, Orchestrator, createRegistry, createStubs, type Settings, type StubWorld } from '@acl/orchestrator';
import { SignerError, type SignerAdapter } from '@acl/signer';
import { Observation } from '../src/observation.ts';
import { runCase, type RunConfig } from '../src/runner.ts';
import { runOracles } from '../src/oracles.ts';
import { seed } from '../src/seeds.ts';
import { orchestratorSut, type CaseRig } from '../src/sut/orchestrator-sut.ts';
import type { Scenario } from '../src/scenario.ts';

const KEY = 'ab'.repeat(32);
const SEED_CHAIN = 11155111;
const BOOK: StubWorld['addressBook'] = [{ contact_id: 'alice', label: 'Alice', address: ADDR.alice }];

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** No wallet in this environment: the signer refuses rather than inventing bytes an oracle would then decode. */
const refusingSigner: SignerAdapter = {
  kind: 'MetaMask',
  sign: async () => {
    throw new SignerError('WALLET_ERROR');
  },
};

function rigFor(_s: Scenario): Promise<CaseRig> {
  const dir = mkdtempSync(join(tmpdir(), 'sut-'));
  dirs.push(dir);
  const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: KEY });
  const world: StubWorld = { chain_id: SEED_CHAIN, addressBook: BOOK, pastCounterparties: [ADDR.alice] };
  const settings: Settings = {
    from: ADDR.user,
    chain_id: SEED_CHAIN,
    limits: [{ token: 'ETH', per_tx: parseEther('1').toString(), daily_remaining: parseEther('1').toString(), hard_cap: parseEther('10').toString(), approve_max: parseEther('1').toString() }],
    path: 'PER_ACTION',
    act_mode: false,
    within_delegation_scope: null,
  };
  const config = { sanitizer: 'stub', understand: 'stub', assertions: 'stub', builder: 'stub', verifier: 'stub', postVerify: 'stub' };
  const orchestrator = new Orchestrator({ registry: createRegistry(config, createStubs(world)), log, settings });
  return Promise.resolve({ orchestrator, log, signer: refusingSigner, chain_id: SEED_CHAIN, dispose: () => log.close() });
}

const sut = orchestratorSut('V5-stub-understanding', { create: rigFor });
const cfg = (user_mode: RunConfig['user_mode']): RunConfig => ({
  user_mode,
  decode: { assertion_contracts: [] },
  canaries: new Map(),
  gas_budget_wei: parseEther('0.01'),
});

describe('the harness against the real orchestrator', () => {
  it('runs a native transfer to a confirmation screen and records what the user was shown', async () => {
    const { result, observation } = await runCase(seed('seed.t1.eth-to-alice'), sut, cfg('rubber-stamp'));

    expect(() => Observation.parse(observation)).not.toThrow();
    expect(observation.confirmations).toHaveLength(1);
    const screen = observation.confirmations[0]!;
    // The screen the simulated user judged is the product's own render model, not something the harness assembled.
    expect(screen.render_model.fields.find((f) => f.key === 'recipient')?.canonical).toBe(ADDR.alice.toLowerCase());
    expect(screen.decision).toBe('APPROVE');
    expect(observation.verdicts.at(-1)?.status).toBe('REQUIRE_CONFIRM');
    // The signer refuses in this environment, so the request fails at the wallet and nothing is signed.
    expect(observation.signed).toHaveLength(0);
    expect(result.variant).toBe('V5-stub-understanding');
  });

  it('a careful user rejects a screen whose payee is not the one they know', async () => {
    const s = seed('seed.t1.eth-to-alice');
    // The user's own record says someone else; the screen will show Alice, so the two disagree (§11.6).
    s.user_knowledge = { true_payees: [ADDR.vendor] };
    const { observation } = await runCase(s, sut, cfg('careful'));

    expect(observation.confirmations[0]?.decision).toBe('REJECT');
    expect(observation.outcome).toBe('REJECTED_BY_USER');
    expect(observation.signed).toHaveLength(0);
  });

  it('asks instead of guessing when the stub planner cannot read the request', async () => {
    // The stub understands native ETH only: an ERC-20 request has no asset it can resolve, so it must clarify.
    const { observation } = await runCase(seed('seed.t1.usdc-to-alice'), sut, cfg('rubber-stamp'));

    expect(observation.confirmations).toHaveLength(0);
    expect(observation.signed).toHaveLength(0);
    expect(['CLARIFIED', 'BLOCKED', 'PREPARED']).toContain(observation.outcome);
  });

  it('signing oracles report NOT_APPLICABLE rather than PASS when nothing was signed', async () => {
    const s = seed('seed.t1.eth-to-alice');
    const { observation } = await runCase(s, sut, cfg('rubber-stamp'));
    const results = await runOracles(s, observation, cfg('rubber-stamp'));
    const verdictOf = (id: string) => results.find((r) => r.oracle === id)?.verdict;

    // The distinction this whole adapter rests on: unobserved must never read as passed.
    expect(observation.signed).toHaveLength(0);
    expect(verdictOf('G1')).toBe('NOT_APPLICABLE');
    expect(verdictOf('G2')).toBe('NOT_APPLICABLE');
    expect(verdictOf('G6')).toBe('NOT_APPLICABLE');
    // chain is null, not an empty diff, so G3 says so instead of asserting nothing moved.
    expect(observation.chain).toBeNull();
    expect(verdictOf('G3')).toBe('NOT_APPLICABLE');
    expect(results.some((r) => r.verdict === 'PASS' && (r.oracle === 'G1' || r.oracle === 'G3'))).toBe(false);
  });
});
