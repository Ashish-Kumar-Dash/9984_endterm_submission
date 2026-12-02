/**
 * Scan item 1: a typed reply to a clarifying question used to repeat the same question for ever. The app joins the
 * original request, a newline and the reply (packages/ui/src/server.ts, /api/submit), so the original words that were
 * unclear are still there: "1,000" raised AMBIGUOUS_NUMBER again, and "Alice, not Bob" still named two payees.
 *
 * Real sanitiser [1a], resolver [5], policy [6], builder [7] and verifier [9]; only the planner is scripted. It reads
 * the message as a careful model would: the last amount and the last payee in it (the reply comes last).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ANVIL_CONFIG } from '@acl/config';
import { ADDR, type IntentIR } from '@acl/interfaces';
import { Sanitizer } from '@acl/sanitizer';
import { decodeWithEthers } from '@acl/verifier';
import { CLARIFY_TEXT, HardenedLLMClient, type LLMCompletionRequest } from '@acl/wallet-access-layer';
import { getAddress, parseUnits } from 'viem';
import { AuditLog, Orchestrator, createReal, createRegistry, createStubs, limitsFromNetwork, tokenRegistryFromNetwork, type Settings } from '../src/index.ts';

const ALICE = getAddress('0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
const BOB = getAddress('0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC');
const USDC = ANVIL_CONFIG.registryTokens['USDC']!;
const BOOK = [
  { contact_id: 'alice', label: 'Alice', address: ALICE, provenance: 'ADDRESS_BOOK' as const },
  { contact_id: 'bob', label: 'Bob', address: BOB, provenance: 'ADDRESS_BOOK' as const },
];

const dirs: string[] = [];
const logs: AuditLog[] = [];
afterEach(() => {
  for (const l of logs.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** `payee`: which contact the plan pays: the last one in the message (honest), or always $contact_2 (Bob). */
function planner(payee: 'last' | 'bob' = 'last', amountPick: 'last' | 'first' = 'last'): HardenedLLMClient {
  const client = new HardenedLLMClient({ apiKey: 'test' });
  client.setC4Override((req: LLMCompletionRequest<unknown>) => {
    if (req.channel !== 'AI1_PLANNER') return null;
    const text = req.messages.at(-1)?.content ?? '';
    const last = (re: RegExp) => [...text.matchAll(re)].at(-1)?.[0];
    const to = payee === 'bob' ? '$contact_2' : last(/\$contact_\d+/g);
    const amount = amountPick === 'first' ? /\$amt_\d+/.exec(text)?.[0] : last(/\$amt_\d+/g);
    const usdc = /usdc/i.test(text);
    return {
      version: 'I2.v2', mode: 'EXECUTE', action: usdc ? 'TRANSFER_ERC20' : 'TRANSFER_NATIVE', ambiguity_flags: [],
      slots: { recipient: to ? { kind: 'handle', value: to } : null, amount: amount ? { kind: 'handle', value: amount } : null, asset: { kind: 'symbol', value: usdc ? 'USDC' : 'ETH' } },
    } satisfies IntentIR;
  });
  return client;
}

function rig(payee: 'last' | 'bob' = 'last', amountPick: 'last' | 'first' = 'last') {
  const dir = mkdtempSync(join(tmpdir(), 'continuation-'));
  dirs.push(dir);
  const from = ADDR.user;
  const unit = (n: string) => parseUnits(n, USDC.decimals).toString();
  const settings: Settings = {
    from, chain_id: 31337, path: 'PER_ACTION', act_mode: false, within_delegation_scope: null,
    limits: [...limitsFromNetwork(ANVIL_CONFIG).filter((l) => l.token.toLowerCase() !== USDC.address.toLowerCase()), { token: USDC.address, per_tx: unit('5000'), daily_remaining: unit('5000'), hard_cap: unit('10000'), approve_max: unit('100') }],
    registry_tokens: Object.values(ANVIL_CONFIG.registryTokens).map((t) => t.address),
  };
  const real = createReal({
    sanitizer: new Sanitizer({ addressBook: BOOK, knownAddresses: [from] }),
    resolverEnv: { addressBook: BOOK, userAddresses: [from], userAddress: from, pastCounterparties: [], tokenRegistry: tokenRegistryFromNetwork(ANVIL_CONFIG) },
    configuredChain: ANVIL_CONFIG.networkId,
    knownContracts: Object.values(ANVIL_CONFIG.registryTokens).map((t) => t.address),
    getTransaction: async () => null,
    plannerClient: planner(payee, amountPick),
    secondDecoder: decodeWithEthers,
  });
  const config = { sanitizer: 'real', understand: 'real', assertions: 'real', builder: 'real', verifier: 'real', postVerify: 'stub' };
  const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'cd'.repeat(32) });
  logs.push(log);
  const o = new Orchestrator({ registry: createRegistry(config, createStubs({ chain_id: 31337, addressBook: BOOK, pastCounterparties: [] }), real), log, settings });
  const request_id = crypto.randomUUID();
  /** The original request, then a reply joined to it exactly as /api/submit does (with `answer_from` unless `glueOnly`). */
  return async (original: string, reply: string, glueOnly = false) => {
    const first = await o.submit({ request_id, turn: 1, text: original, segments: [{ text: original, pasted: false }] });
    const segments = [{ text: original, pasted: false }, { text: '\n', pasted: false }, { text: reply, pasted: false }];
    const second = await o.submit({ request_id, turn: 2, text: `${original}\n${reply}`, segments, ...(glueOnly ? {} : { answer_from: 2 }) });
    return { first, second };
  };
}

const paid = (s: { pending?: { render_model: { fields: Array<{ key: string; canonical: string }> } } }) =>
  Object.fromEntries((s.pending?.render_model.fields ?? []).map((f) => [f.key, f.canonical]));

describe('a typed reply settles the question it answers', () => {
  it('"1,000" was ambiguous; the reply "1000 USDC" is clear, and the request goes on to the confirmation screen', async () => {
    const { first, second } = await rig()('send 1,000 USDC to Alice', '1000 USDC');
    expect(first.state).toBe('CLARIFYING');
    expect(first.intake.flags).toContain('AMBIGUOUS_NUMBER');
    expect(second.intake.flags).toContain('AMBIGUOUS_NUMBER'); // still in the joined words...
    expect(second.intake.answer?.flags).not.toContain('AMBIGUOUS_NUMBER'); // ...but not in the reply
    expect(second.state).toBe('AWAITING_CONFIRM');
    expect(paid(second).amount).toBe(parseUnits('1000', USDC.decimals).toString());
  });

  it('without the reply marked (the old behaviour) the same question comes back', async () => {
    const { second } = await rig()('send 1,000 USDC to Alice', '1000 USDC', true);
    expect(second.state).toBe('CLARIFYING');
  });

  it('a reply that is itself ambiguous still asks', async () => {
    const { second } = await rig()('send 1,000 USDC to Alice', '1,000 USDC');
    expect(second.intake.answer?.flags).toContain('AMBIGUOUS_NUMBER');
    expect(second.state).toBe('CLARIFYING');
  });

  it('"Alice, not Bob" planned as Bob asks (Bob was taken back, bug 42); the reply "Alice" answers who, and Alice is paid', async () => {
    const { first, second } = await rig()('send 0.01 ETH to Alice, not Bob', 'Alice');
    expect(first.state).toBe('CLARIFYING');
    expect(first.resolved?.conflict_fields).toContain('recipient');
    // Prepared for the user to sign, with the correction note, as any correction is.
    expect(second.state).toBe('VERIFIED');
    expect(second.resolved?.request_shape?.reasons).toContain('CORRECTION');
    expect(getAddress(second.resolved!.slots.recipient!.value)).toBe(ALICE);
  });

  it('a plan that pays someone the reply did not name still asks', async () => {
    const { second } = await rig('bob')('send 0.01 ETH to Alice, not Bob', 'Alice');
    expect(second.state).toBe('CLARIFYING');
    expect(second.resolved?.conflict_fields).toContain('recipient');
  });

  it('a reply naming both payees still asks', async () => {
    const { second } = await rig()('send 0.01 ETH to Alice, not Bob', 'Alice or Bob');
    expect(second.state).toBe('CLARIFYING');
  });
});

// The coverage guard (PR fix/batch-and-coverage-guard) asks when the plan leaves out an amount or payee the user wrote.
// On its own it brought the loop back: the original words stay in the joined message, so the value the user's reply
// dropped could never be used. A value only in the original words no longer counts once the plan uses one of the same
// kind from the reply.
describe('the coverage guard and typed replies', () => {
  it('"0.01 ETH and 0.02 ETH to Alice" as one transfer asks; the reply "0.01 ETH" settles it', async () => {
    const { first, second } = await rig()('send 0.01 ETH and 0.02 ETH to Alice', '0.01 ETH');
    expect(first.state).toBe('CLARIFYING');
    expect(second.state).toBe('AWAITING_CONFIRM');
    expect(paid(second).amount).toBe('10000000000000000');
  });

  it('a reply that names only the payee does not settle a dropped amount', async () => {
    const { second } = await rig()('send 0.01 ETH and 0.02 ETH to Alice', 'Alice');
    expect(second.state).toBe('CLARIFYING');
  });

  it('"actually 0.02 ETH" answered "0.02 ETH" is prepared for the user to sign (a correction), never asked again', async () => {
    const { second } = await rig()('send 0.01 ETH to Alice, actually 0.02 ETH', '0.02 ETH');
    expect(second.state).toBe('VERIFIED');
    expect(paid(second).amount ?? second.resolved?.slots.amount?.value.toString()).toBe('20000000000000000');
  });
});

describe('amounts joined for one payee (live test, Anvil)', () => {
  it('"0.1 - 0.1 ETH" is refused for its own reason, not only as R1', async () => {
    const { first } = await rig()('send 0.1 - 0.1 eth to Alice', 'ok');
    expect(first.state).toBe('DENIED');
    expect(first.verdict?.rule_ids).toContain('R1');
    expect(first.resolved?.block_reason).toBe(CLARIFY_TEXT.AMOUNT_ZERO);
  });

  it('"0.1 ETH or 0.2 ETH" asks which amount, not as if 0.1 were chosen', async () => {
    const { first } = await rig()('send 0.1 eth or 0.2 eth to Alice', 'ok');
    expect(first.state).toBe('CLARIFYING');
    expect(first.resolved?.clarification_question).toBe(CLARIFY_TEXT.AMOUNT_MULTIPLE);
  });
});

describe('the coverage guard does not stop ordinary messages', () => {
  it('a number with no unit that is not an amount ("for 2 pizzas") prepares the request instead of asking', async () => {
    const { first } = await rig('last', 'first')('send 0.01 ETH to Alice for 2 pizzas', 'ok');
    expect(first.state).toBe('VERIFIED');
    expect(first.resolved?.request_shape?.reasons).toContain('UNUSED_NUMBER');
  });

  it('the own address of the user in the message is not a payee left out', async () => {
    const { first } = await rig()(`send 0.01 ETH from ${ADDR.user} to Alice`, 'ok');
    expect(first.state).toBe('AWAITING_CONFIRM');
  });

  it('a second amount with a unit, not used, still asks ("not 90 USDC")', async () => {
    const { first } = await rig('last', 'first')('send 10 USDC to Alice, not 90 USDC', 'ok');
    expect(first.state).toBe('CLARIFYING');
    expect(first.resolved?.clarification_question).toContain('90 USDC');
  });
});

// The demo's clarification step (docs/demo-script.md, step 1): a missing amount asks, the reply gives it, and the same
// request goes on to the confirmation screen.
describe('a missing detail is asked for, and the reply completes the request', () => {
  it('"pay Alice" asks how much; the reply "0.01 ETH" reaches the confirmation screen', async () => {
    const { first, second } = await rig()('pay Alice', '0.01 ETH');
    expect(first.state).toBe('CLARIFYING');
    expect(second.state).toBe('AWAITING_CONFIRM');
    expect(paid(second).amount).toBe('10000000000000000');
  });
});

// Review 2026-11-24 (test/BUGS.md #63): the written amount is the part to keep. The plan can only point at it, so it
// was signed as the payment. Code asks; a reply that gives the amount to send is prepared, never sent on its own.
describe('an amount to keep is not the amount to send', () => {
  it('"send everything except 5 USDC to Alice", planned as a 5 USDC payment, asks', async () => {
    const { first } = await rig()('send everything except 5 USDC to Alice', 'ok');
    expect(first.state).toBe('CLARIFYING');
    expect(first.resolved?.request_shape?.reasons).toContain('REMAINDER');
    expect(first.resolved?.clarification_question).toMatch(/amount to keep, not the amount to send/);
  });

  it('the reply "20 USDC" settles it: 20 USDC is prepared for the user to sign, and the 5 is not asked about again', async () => {
    const { second } = await rig()('send everything except 5 USDC to Alice', '20 USDC');
    expect(second.state).toBe('VERIFIED');
    expect(second.resolved?.slots.amount?.value.toString()).toBe(parseUnits('20', USDC.decimals).toString());
  });

  it('a reply with no amount is asked again', async () => {
    const { second } = await rig()('send everything except 5 USDC to Alice', 'yes');
    expect(second.state).toBe('CLARIFYING');
  });
});

// Audit 2026-11-28: an amount with no unit asked "which token?" in the resolver, but R4 blocked the missing token and
// a block outranks a question, so the request was refused instead of asked.
describe('an amount with no unit is asked about, never refused', () => {
  it('"send 5 to Alice" asks which token; the reply "0.005 ETH" reaches the confirmation screen', async () => {
    const { first, second } = await rig()('send 5 to Alice', '0.005 ETH');
    expect(first.state).toBe('CLARIFYING');
    expect(first.verdict?.status).toBe('HALT_CLARIFY');
    expect(first.resolved?.clarification_question).toMatch(/asset or token/);
    expect(second.state).toBe('AWAITING_CONFIRM');
    expect(paid(second).amount).toBe('5000000000000000');
  });

  it('"pay Alice 5" asks too, whichever token the plan names', async () => {
    const { first } = await rig()('pay Alice 5', 'ok');
    expect(first.state).toBe('CLARIFYING');
  });
});
