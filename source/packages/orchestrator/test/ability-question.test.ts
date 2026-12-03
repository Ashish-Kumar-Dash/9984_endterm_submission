/**
 * "Can you send 0.05 ETH to Alice?" (BUGS #110) must never build, sign or broadcast by itself, even inside a live session
 * permission that signs the same command automatically. "Initiate payment" (`initiated`) runs the same words through the
 * whole pipeline and ends on the confirmation screen, never signed automatically. Real sanitiser [1a], resolver [5],
 * bridge and policy [6]; only the planner [3] is scripted (it proposes EXECUTE, as a model following its prompt does).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ANVIL_CONFIG } from '@acl/config';
import { ADDR, type IntentIR } from '@acl/interfaces';
import { Sanitizer } from '@acl/sanitizer';
import { HardenedLLMClient, type LLMCompletionRequest } from '@acl/wallet-access-layer';
import { getAddress, parseEther, type Address, type Hex } from 'viem';
import { AuditLog, Orchestrator, createReal, createRegistry, createStubs, limitsFromNetwork, tokenRegistryFromNetwork, type Settings } from '../src/index.ts';

const ALICE = getAddress(ADDR.alice);
const BOOK = [{ contact_id: 'alice', label: 'Alice', address: ALICE, provenance: 'ADDRESS_BOOK' as const }];

const dirs: string[] = [];
const logs: AuditLog[] = [];
afterEach(() => {
  for (const l of logs.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A planner following its prompt: "can I send…?"-style questions come back as the send, flagged ASKS_ABILITY. */
const ASKS = /\b(?:can i|can we|able to|is it (?:possible|ok)|have enough|kya)\b/i;

function planner(): HardenedLLMClient {
  const client = new HardenedLLMClient({ apiKey: 'test' });
  client.setC4Override((req: LLMCompletionRequest<unknown>) => {
    if (req.channel !== 'AI1_PLANNER') return null;
    const text = req.messages.at(-1)?.content ?? '';
    const asks = ASKS.test(text);
    return {
      version: 'I2.v2', mode: 'EXECUTE', action: 'TRANSFER_NATIVE', ambiguity_flags: asks ? ['ASKS_ABILITY'] : [],
      slots: { recipient: { kind: 'handle', value: /\$contact_\d+/.exec(text)![0] }, amount: { kind: 'handle', value: /\$amt_\d+/.exec(text)![0] }, asset: { kind: 'symbol', value: 'ETH' } },
    } satisfies IntentIR;
  });
  return client;
}

/** A live open-recipient ETH session permission, so R9 would sign a plain command automatically. */
function rig(grantRecipient: Address | null = null) {
  const dir = mkdtempSync(join(tmpdir(), 'ability-'));
  dirs.push(dir);
  const from = ADDR.user;
  const settings: Settings = { from, chain_id: 31337, limits: limitsFromNetwork(ANVIL_CONFIG), path: 'SESSION', act_mode: true, within_delegation_scope: null };
  const real = createReal({
    sanitizer: new Sanitizer({ addressBook: BOOK, knownAddresses: [from] }),
    resolverEnv: { addressBook: BOOK, userAddresses: [from], userAddress: from, pastCounterparties: [ALICE], tokenRegistry: tokenRegistryFromNetwork(ANVIL_CONFIG) },
    configuredChain: ANVIL_CONFIG.networkId,
    knownContracts: [],
    getTransaction: async () => null,
    plannerClient: planner(),
  });
  const stubs = createStubs({ chain_id: 31337, addressBook: BOOK, pastCounterparties: [ALICE] });
  const builder = vi.fn(stubs.builder);
  const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'cd'.repeat(32) });
  logs.push(log);
  const session = '0x00000000000000000000000000000000000000aa' as Address;
  const rec = {
    id: `0x${'12'.repeat(32)}` as Hex, chain_id: 31337, account: from as Address, via: 'TYPED_DATA' as const, recipient_onchain: false,
    request_id: 'grant', status: 'ACTIVE' as const, granted_at: '', delegation: {} as never,
    scope: { delegate: session, delegator: from, token: 'ETH', recipient: grantRecipient, period_amount: parseEther('1'), period_seconds: 86_400, start: 0, expiry: 9_999_999_999, chain_id: 31337 } as never,
  };
  const orch = new Orchestrator({
    registry: createRegistry({ sanitizer: 'real', understand: 'real', assertions: 'stub', builder: 'stub', verifier: 'stub', postVerify: 'stub' }, { ...stubs, builder }, real),
    log,
    settings,
    permissions: {
      sessionAddress: () => session, grantVia: 'TYPED_DATA', delegatorReady: () => true,
      store: { active: () => rec, activeAll: () => [rec], add: () => rec, markRevoked: () => {} },
      available: async () => parseEther('1'),
    },
  });
  const submit = (text: string, initiated = false) =>
    orch.submit({ request_id: crypto.randomUUID(), turn: 1, text, segments: [{ text, pasted: false }], ...(initiated ? { initiated: true } : {}) });
  return { submit, builder };
}

describe('"can you send…?" (BUGS #110)', () => {
  it('control: the same payment as a command is signed automatically in this setup', async () => {
    const { submit } = rig();
    expect((await submit('Send 0.05 ETH to Alice')).state).toBe('AUTO_REDEEM');
  });

  it('the question stops before anything is built, and says only the question stopped it', async () => {
    const { submit, builder } = rig();
    const s = await submit('Can you send 0.05 ETH to Alice?');
    expect(s.state).toBe('CLARIFYING');
    expect(builder).not.toHaveBeenCalled();
    expect(s.auto).toBeUndefined();
    expect(s.pending).toBeUndefined();
    expect(s.resolved?.request_shape?.reasons).toEqual(['ABILITY_QUESTION']);
    expect(s.resolved?.request_shape?.ability_ready).toBe(true);
    expect(s.verdict?.outcomes.filter((o) => o.status === 'BLOCK_VIOLATION' || (o.status === 'HALT_CLARIFY' && o.rule_id !== 'R8'))).toEqual([]);
  });

  // The model reads these (ASKS_ABILITY); the word patterns alone would only ask a general question.
  it.each([
    'Can I send 0.002 ETH to Alice?',
    'Can we send 0.002 ETH to Alice?',
    'Am I able to send 0.002 ETH to Alice?',
    'Are you able to send 0.002 ETH to Alice?',
    'Is it possible to send 0.002 ETH to Alice?',
    'Is it OK to send 0.002 ETH to Alice?',
    'Do I have enough to send 0.002 ETH to Alice?',
    'Kya tum Alice ko 0.002 ETH bhej sakte ho?',
    'Kya main Alice ko 0.002 ETH bhej sakta hu?',
  ])('the planner flags it: yes or no, never signed, "Initiate payment" ends on confirm: %s', async (text) => {
    const { submit, builder } = rig();
    const s = await submit(text);
    expect(s.state).toBe('CLARIFYING');
    expect(s.auto).toBeUndefined();
    expect(builder).not.toHaveBeenCalled();
    expect(s.resolved?.request_shape?.reasons).toEqual(['ABILITY_QUESTION']);
    expect(s.resolved?.request_shape?.ability_ready).toBe(true);
    const started = await submit(text, true);
    expect(started.state).toBe('AWAITING_CONFIRM');
    expect(started.auto).toBeUndefined();
  });

  it('the flag never overrides a more specific reason', async () => {
    const { submit } = rig();
    const s = await submit('Can I send 0.002 ETH to Alice tomorrow?');
    expect(s.resolved?.request_shape?.reasons).toEqual(['QUESTION', 'DEFERRED']);
    expect(s.auto).toBeUndefined();
  });

  it('other questions still never execute', async () => {
    const { submit, builder } = rig();
    for (const text of ['Should I send 0.05 ETH to Alice?', 'Can you send 0.05 ETH to Alice tomorrow?', 'Maybe send 0.05 ETH to Alice', 'Explain sending 0.05 ETH to Alice']) {
      const s = await submit(text);
      expect(s.state, text).not.toBe('AUTO_REDEEM');
      expect(s.auto, text).toBeUndefined();
    }
    expect(builder.mock.calls.length).toBeLessThanOrEqual(2); // "maybe" and "explain" may prepare, never sign
  });

  it('a grant made for Alice herself (the bug 108 case): the question to Alice is still never signed automatically', async () => {
    const { submit, builder } = rig(ALICE);
    expect((await submit('Send 0.05 ETH to Alice')).state).toBe('AUTO_REDEEM'); // control: the command is
    const s = await submit('Can you send 0.05 ETH to Alice?');
    expect(s.state).toBe('CLARIFYING');
    expect(s.auto).toBeUndefined();
    expect(builder).toHaveBeenCalledTimes(1); // only the control command was built
    const started = await submit('Can you send 0.05 ETH to Alice?', true);
    expect(started.state).toBe('AWAITING_CONFIRM');
    expect(started.auto).toBeUndefined();
  });

  it('"Initiate payment" builds it and stops on the confirmation screen, never signed automatically', async () => {
    const { submit, builder } = rig();
    const s = await submit('Can you send 0.05 ETH to Alice?', true);
    expect(s.state).toBe('AWAITING_CONFIRM');
    expect(s.auto).toBeUndefined();
    expect(builder).toHaveBeenCalledTimes(1);
  });
});
