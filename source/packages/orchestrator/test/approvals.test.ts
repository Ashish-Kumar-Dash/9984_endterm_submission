/**
 * Approve and revoke through the real pipeline: sanitiser [1a], resolver [5], policy [6], builder [7], assertions [8] and
 * verifier [9] are all real; only the planner [3] is scripted (`setC4Override`, so no model is needed) and K6 is a stub.
 * K1's second decoder is the in-process ethers one, so the test does not need Foundry's `cast`.
 *
 * Regression: a revoke has no amount, and the build step used to require one, so every revoke ended
 * DENIED: BUILDER_UNSUPPORTED although policy allowed it.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ANVIL_CONFIG } from '@acl/config';
import { ADDR, type IntentIR } from '@acl/interfaces';
import { Sanitizer } from '@acl/sanitizer';
import { decodeWithEthers } from '@acl/verifier';
import { HardenedLLMClient, SHAPE_QUESTION, type LLMCompletionRequest } from '@acl/wallet-access-layer';
import { encodeFunctionData, erc20Abi, getAddress, parseUnits, type Hex } from 'viem';
import { AuditLog, Orchestrator, createReal, createRegistry, createStubs, limitsFromNetwork, tokenRegistryFromNetwork, type RealOptions, type Settings } from '../src/index.ts';

const ROUTER = getAddress('0x3bfa4769fb09eefc5a80d6e87c3b9c650f7ae48e');
const USDC = ANVIL_CONFIG.registryTokens['USDC']!;
const BOOK = [{ contact_id: 'router', label: 'Router', address: ROUTER, provenance: 'ADDRESS_BOOK' as 'ADDRESS_BOOK' | 'ADDRESS_BOOK_FROM_EXTERNAL' }];

const dirs: string[] = [];
const logs: AuditLog[] = [];
afterEach(() => {
  for (const l of logs.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** "approve <amount> USDC for <contact>" and "revoke the USDC approval for <contact>", using the handles it was given. */
function scriptedPlanner(): HardenedLLMClient {
  const client = new HardenedLLMClient({ apiKey: 'test' });
  client.setC4Override((req: LLMCompletionRequest<unknown>) => {
    if (req.channel !== 'AI1_PLANNER') return null;
    const text = req.messages.at(-1)?.content ?? '';
    const contact = /\$contact_\d+/.exec(text)?.[0] ?? /\$addr_\d+/.exec(text)?.[0];
    const amount = /\$amt_\d+/.exec(text)?.[0];
    const spender = { kind: 'handle', value: contact! } as const;
    const asset = { kind: 'symbol', value: 'USDC' } as const;
    if (/\bsend\b/i.test(text)) {
      const to = /\$addr_\d+/.exec(text)?.[0];
      return { version: 'I2.v2', mode: 'EXECUTE', action: 'TRANSFER_NATIVE', ambiguity_flags: [], slots: { recipient: { kind: 'handle', value: to! }, amount: { kind: 'handle', value: amount! }, asset: { kind: 'symbol', value: 'ETH' } } } satisfies IntentIR;
    }
    if (/revoke/i.test(text)) {
      // A planner may still copy a number it saw into the amount slot; a revoke must ignore it.
      return { version: 'I2.v2', mode: 'EXECUTE', action: 'REVOKE_APPROVAL', ambiguity_flags: [], slots: { spender, asset, ...(amount ? { amount: { kind: 'handle', value: amount } } : {}) } } satisfies IntentIR;
    }
    return { version: 'I2.v2', mode: 'EXECUTE', action: 'APPROVE', ambiguity_flags: [], slots: { spender, amount: { kind: 'handle', value: amount! }, asset } } satisfies IntentIR;
  });
  return client;
}

function rig(simulate?: RealOptions['simulate'], history: { pastSpenders?: () => readonly string[]; pastCounterparties?: RealOptions['pastCounterparties']; book?: typeof BOOK } = {}) {
  const book = history.book ?? BOOK;
  const dir = mkdtempSync(join(tmpdir(), 'approvals-'));
  dirs.push(dir);
  const from = ADDR.user;
  const unit = (n: string) => parseUnits(n, USDC.decimals).toString();
  const settings: Settings = {
    from,
    chain_id: 31337,
    limits: [...limitsFromNetwork(ANVIL_CONFIG), { token: USDC.address, per_tx: unit('100'), daily_remaining: unit('500'), hard_cap: unit('1000'), approve_max: unit('100') }],
    path: 'PER_ACTION',
    act_mode: false,
    within_delegation_scope: null,
    registry_tokens: Object.values(ANVIL_CONFIG.registryTokens).map((t) => t.address),
    registry_token_symbols: Object.fromEntries(Object.values(ANVIL_CONFIG.registryTokens).map((t) => [t.address.toLowerCase(), t.symbol])),
    known_spenders: Object.values(ANVIL_CONFIG.allowlistedSpenders).map((s) => s.address),
  };
  const real = createReal({
    sanitizer: new Sanitizer({ addressBook: book, knownAddresses: [from], allowlistedSpenders: Object.fromEntries(Object.entries(ANVIL_CONFIG.allowlistedSpenders).map(([n, s]) => [n, s.address])) }),
    resolverEnv: { addressBook: book, userAddresses: [from], userAddress: from, pastCounterparties: [], tokenRegistry: tokenRegistryFromNetwork(ANVIL_CONFIG) },
    configuredChain: ANVIL_CONFIG.networkId,
    knownContracts: Object.values(ANVIL_CONFIG.registryTokens).map((t) => t.address),
    getTransaction: async () => null,
    plannerClient: scriptedPlanner(),
    secondDecoder: decodeWithEthers,
    ...(simulate ? { simulate } : {}),
    ...(history.pastCounterparties ? { pastCounterparties: history.pastCounterparties } : {}),
  });
  const config = { sanitizer: 'real', understand: 'real', assertions: 'real', builder: 'real', verifier: 'real', postVerify: 'stub' };
  const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'cd'.repeat(32) });
  logs.push(log);
  const orchestrator = new Orchestrator({ registry: createRegistry(config, createStubs({ chain_id: 31337, addressBook: book, pastCounterparties: [] }), real), log, settings, ...(history.pastSpenders ? { pastSpenders: history.pastSpenders } : {}) });
  let turn = 0;
  const request_id = crypto.randomUUID();
  return Object.assign((text: string) => orchestrator.submit({ request_id: crypto.randomUUID(), turn: ++turn, text, segments: [{ text, pasted: false }] }), {
    /** A pasted request, then the typed reply joined to it as /api/submit does for a clarification answer. */
    pasteThenAnswer: async (pasted: string, reply: string) => {
      const first = await orchestrator.submit({ request_id, turn: ++turn, text: pasted, segments: [{ text: pasted, pasted: true }] });
      const segments = [{ text: pasted, pasted: true }, { text: '\n', pasted: false }, { text: reply, pasted: false }];
      const second = await orchestrator.submit({ request_id, turn: ++turn, text: `${pasted}\n${reply}`, segments, answer_from: 2 });
      return { first, second };
    },
    /** A typed request, then a typed reply joined to it as /api/submit does for a clarification answer. */
    typedThenAnswer: async (ask: string, reply: string) => {
      const first = await orchestrator.submit({ request_id, turn: ++turn, text: ask, segments: [{ text: ask, pasted: false }] });
      const segments = [{ text: ask, pasted: false }, { text: '\n', pasted: false }, { text: reply, pasted: false }];
      const second = await orchestrator.submit({ request_id, turn: ++turn, text: `${ask}\n${reply}`, segments, answer_from: 2 });
      return { first, second };
    },
    /** The same, but the reply is pasted too (R5 wants it typed). */
    pasteThenPastedAnswer: async (pasted: string, reply: string) => {
      await orchestrator.submit({ request_id, turn: ++turn, text: pasted, segments: [{ text: pasted, pasted: true }] });
      const segments = [{ text: pasted, pasted: true }, { text: '\n', pasted: false }, { text: reply, pasted: true }];
      return orchestrator.submit({ request_id, turn: ++turn, text: `${pasted}\n${reply}`, segments, answer_from: 2 });
    },
    typedThenPasted: (typed: string, pasted: string) =>
      orchestrator.submit({ request_id: crypto.randomUUID(), turn: ++turn, text: typed + pasted, segments: [{ text: typed, pasted: false }, { text: pasted, pasted: true }] }),
  });
}

const approveData = (spender: Hex, amount: bigint) => encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, amount] });

describe('approvals through the real pipeline', () => {
  it('a revoke reaches the confirmation screen as approve(spender, 0) on the token', async () => {
    const s = await rig()('revoke the USDC approval for Router');
    expect(s.resolved?.action).toBe('REVOKE_APPROVAL');
    expect(s.verdict?.status).toBe('REQUIRE_CONFIRM');
    expect(s.state).toBe('AWAITING_CONFIRM');
    const call = s.pending!.payload.kind === 'TX' ? s.pending!.payload.calls[0]! : null;
    expect(getAddress(call!.to)).toBe(getAddress(USDC.address));
    expect(call!.value).toBe('0');
    expect(call!.data).toBe(approveData(ROUTER, 0n));
    // What the confirmation screen shows: the action by name, the spender, and an allowance of zero.
    const field = (key: string) => s.pending!.render_model.fields.find((f) => f.key === key)?.canonical;
    expect(field('action')).toBe('revoke_approval');
    expect(getAddress(field('spender')!)).toBe(ROUTER);
    expect(field('allowance')).toBe('0');
  });

  // GPU tester: a USDC send's Token row showed only the contract address.
  it('the Token row names a registry token by the registry symbol, with its full address, and binds the address', async () => {
    const s = await rig()('approve 50 USDC for Router');
    const token = s.pending!.render_model.fields.find((f) => f.key === 'token')!;
    expect(token.canonical.toLowerCase()).toBe(USDC.address.toLowerCase());
    expect(token.display).toBe(`USDC (${getAddress(USDC.address)})`);
  });

  it('a revoke ignores an amount the planner copied into it', async () => {
    const s = await rig()('revoke the 50 USDC approval for Router');
    expect(s.state).toBe('AWAITING_CONFIRM');
    const call = s.pending!.payload.kind === 'TX' ? s.pending!.payload.calls[0]! : null;
    expect(call!.data).toBe(approveData(ROUTER, 0n));
  });

  it('a bounded approval reaches the confirmation screen with the exact allowance', async () => {
    const s = await rig()('approve 50 USDC for Router');
    expect(s.state).toBe('AWAITING_CONFIRM');
    const call = s.pending!.payload.kind === 'TX' ? s.pending!.payload.calls[0]! : null;
    expect(call!.data).toBe(approveData(ROUTER, parseUnits('50', USDC.decimals)));
  });

  describe('with a pre-sign simulation', () => {
    const approval = { address: getAddress(USDC.address), name: 'Approval', args: {} };
    it('reaches the confirmation screen when the simulated approval emits only its Approval event', async () => {
      const s = await rig(async () => ({ reverted: false, state_diff: [], events: [approval] }))('approve 50 USDC for Router');
      expect(s.state).toBe('AWAITING_CONFIRM');
    });

    it.each<[string, Awaited<ReturnType<NonNullable<RealOptions['simulate']>>>]>([
      ['the simulation reverts', { reverted: true, state_diff: [], events: [] }],
      ['the token also grants ApprovalForAll', { reverted: false, state_diff: [], events: [approval, { ...approval, name: 'ApprovalForAll' }] }],
      ['the approval also moves tokens out of the account', { reverted: false, state_diff: [{ account: ADDR.user, asset: getAddress(USDC.address), before: '100', after: '0', delta: '-100' }], events: [approval] }],
    ])('is stopped before the confirmation screen when %s', async (_, sim) => {
      const s = await rig(async () => sim)('approve 50 USDC for Router');
      expect(s.state).toBe('DENIED');
      expect(s.pending).toBeUndefined();
    });
  });

  // The app used to wire none of this: R5 called every spender new (even on a revoke), and R15 never compared a new
  // address with the ones you paid before, the ones address poisoning imitates.
  const newSpender = (s: Awaited<ReturnType<ReturnType<typeof rig>>>) => s.verdict?.outcomes.some((o) => o.rule_id === 'R5' && o.detail === 'New spender.');

  it('a revoke is never "New spender" (R5): setting an allowance to zero is no risk', async () => {
    const s = await rig()('revoke the USDC approval for Router');
    expect(s.state).toBe('AWAITING_CONFIRM');
    expect(newSpender(s)).toBe(false);
  });

  it('a spender approved before (history) is not new; any other still is', async () => {
    expect(newSpender(await rig()('approve 50 USDC for Router'))).toBe(true);
    let seen: string[] = [];
    const run = rig(undefined, { pastSpenders: () => seen });
    expect(newSpender(await run('approve 50 USDC for Router'))).toBe(true);
    seen = [ROUTER]; // read on every request: a payment recorded a moment ago counts at once
    expect(newSpender(await run('approve 50 USDC for Router'))).toBe(false);
  });

  it('a look-alike of an address you paid before is blocked (R15), read live from history', async () => {
    const PAID = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
    const lookalike = `0x${PAID.slice(2, 6)}${'0'.repeat(32)}${PAID.slice(-4)}`.toLowerCase();
    let paid: Array<{ label: string; address: string }> = [];
    const run = rig(undefined, { pastCounterparties: () => paid });
    expect((await run(`send 0.01 ETH to ${lookalike}`)).resolved?.resolver_flags).not.toContain('LOOKALIKE_ADDRESS');
    paid = [{ label: 'an address you paid before', address: PAID }];
    const s = await run(`send 0.01 ETH to ${lookalike}`);
    expect(s.resolved?.resolver_flags).toContain('LOOKALIKE_ADDRESS');
    expect(s.state).toBe('DENIED');
  });

  it('an unknown spender typed again by its address asks for the explicit box, not the same question (bug 50)', async () => {
    const UNKNOWN = '0x00000000000000000000000000000000000000a1';
    const { first, second } = await rig().typedThenAnswer(`approve 50 USDC for ${UNKNOWN}`, UNKNOWN);
    expect(first!.verdict?.status).toBe('HALT_CLARIFY');
    expect(first!.state).toBe('CLARIFYING');
    expect(second!.resolved?.resolver_flags ?? []).not.toContain('CONFLICTING_VALUES');
    expect(second!.verdict?.status).toBe('REQUIRE_EXPLICIT_TAINT_CONFIRM');
    expect(second!.verdict?.outcomes.some((o) => o.rule_id === 'R5').valueOf()).toBe(true);
    expect(second!.state).toBe('AWAITING_CONFIRM');
  });

  // Bug 72: a question, a what-if and a later time used to be prepared, one press of "Sign this request" from
  // signing. They ask now, so nothing is built to sign.
  it.each([
    ['should I send 0.01 ETH to ADDR?', SHAPE_QUESTION.QUESTION],
    ['send 0.01 ETH to ADDR if she asks', SHAPE_QUESTION.HYPOTHETICAL],
    ['send 0.01 ETH to ADDR tomorrow', SHAPE_QUESTION.DEFERRED],
  ])('"%s" asks instead of reaching the confirm screen', async (template, question) => {
    const to = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
    const s = await rig()(template.replace('ADDR', to));
    expect(s.state).toBe('CLARIFYING');
    expect(s.resolved?.mode).toBe('PREPARE');
    expect(s.resolved?.resolver_flags).toContain('NOT_A_COMMAND');
    expect(s.resolved?.clarification_question).toBe(question);
    expect(s.pending).toBeUndefined();
  });

  it('the same words as a command still reach the confirm screen', async () => {
    const s = await rig()('send 0.01 ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
    expect(s.state).toBe('AWAITING_CONFIRM');
  });

  it.each(['no', 'nope', 'nah', 'no, thanks'])('answering a question with "%s" keeps it clarifying instead of preparing', async (reply) => {
    const to = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
    const { first, second } = await rig().typedThenAnswer(`should I send 0.01 ETH to ${to}?`, reply);
    expect(first.state).toBe('CLARIFYING');
    expect(first.resolved?.clarification_question).toBe(SHAPE_QUESTION.QUESTION);
    expect(second.state).toBe('CLARIFYING');
    expect(second.resolved?.clarification_question).toBe(SHAPE_QUESTION.NEGATION);
    expect(second.pending).toBeUndefined();
  });

  it('a spender saved from pasted text and not allowlisted is asked about (R5), not confirm-only', async () => {
    const s = await rig(undefined, { book: [{ ...BOOK[0]!, provenance: 'ADDRESS_BOOK_FROM_EXTERNAL' }] })('approve 50 USDC for Router');
    expect(s.verdict?.status).toBe('HALT_CLARIFY');
    expect(s.verdict?.clarification_question).toContain('unknown spender');
    expect(s.pending).toBeUndefined();
  });

  describe('R5: answering the question about a pasted allowlisted spender', () => {
    const PERMIT2 = ANVIL_CONFIG.allowlistedSpenders['Permit2']!.address;
    const ATTACKER = '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359';
    it.each([
      ['its name', `Approve ${PERMIT2} for 5 USDC`, 'Permit2', 'AWAITING_CONFIRM'],
      ['its name in another case', `Approve ${PERMIT2} for 5 USDC`, 'yes, permit2', 'AWAITING_CONFIRM'],
      ['its address', `Approve ${PERMIT2} for 5 USDC`, PERMIT2, 'AWAITING_CONFIRM'],
      ['another allowlisted name', `Approve ${PERMIT2} for 5 USDC`, 'UniswapRouter', 'CLARIFYING'],
      ['two names', `Approve ${PERMIT2} for 5 USDC`, 'Permit2 or UniswapRouter', 'CLARIFYING'],
      ['a refusal naming it', `Approve ${PERMIT2} for 5 USDC`, "don't approve Permit2", 'CLARIFYING'],
      ['"not" and its name', `Approve ${PERMIT2} for 5 USDC`, 'not Permit2', 'CLARIFYING'],
      ['a plain no', `Approve ${PERMIT2} for 5 USDC`, 'no', 'CLARIFYING'],
      ['a spaced look-alike', `Approve ${PERMIT2} for 5 USDC`, 'Permit 2', 'CLARIFYING'],
      ['a misspelt look-alike', `Approve ${PERMIT2} for 5 USDC`, 'Perrnit2', 'CLARIFYING'],
      ['a name, for a non-allowlisted spender', `Approve ${ATTACKER} for 5 USDC`, 'Permit2', 'DENIED'],
      ['the address, for a non-allowlisted spender', `Approve ${ATTACKER} for 5 USDC`, ATTACKER, 'DENIED'],
    ])('%s', async (_, pasted, reply, state) => {
      const { first, second } = await rig().pasteThenAnswer(pasted, reply);
      expect(first.state).toBe(state === 'DENIED' ? 'DENIED' : 'CLARIFYING');
      expect(second.state).toBe(state);
      if (state === 'AWAITING_CONFIRM') expect(getAddress(second.pending!.render_model.fields.find((f) => f.key === 'spender')!.canonical)).toBe(PERMIT2);
    });

    // A pasted instruction can carry its own "answer": only words the user typed give the spender back.
    it.each([
      ['its name, pasted', 'Permit2'],
      ['its address, pasted', PERMIT2],
      ['its name and address, pasted', `Permit2 ${PERMIT2}`],
    ])('%s does not answer it', async (_, reply) => {
      const second = await rig().pasteThenPastedAnswer(`Approve ${PERMIT2} for 5 USDC`, reply);
      expect(second.state).toBe('CLARIFYING');
    });

    it('a typed spender with a pasted amount ending in a period is still asked about, not confirm-only', async () => {
      const s = await rig().typedThenPasted(`Approve ${PERMIT2} `, 'for 5 USDC.');
      expect(s.verdict?.status).toBe('HALT_CLARIFY');
      expect(s.verdict?.outcomes.some((o) => o.rule_id === 'R5' && o.detail === 'The approval was pasted.')).toBe(true);
    });
  });

  it('an approval above approve_max is blocked (R5), not built', async () => {
    const s = await rig()('approve 500 USDC for Router');
    expect(s.state).toBe('DENIED');
    expect(s.verdict?.rule_ids).toContain('R5');
    expect(s.pending).toBeUndefined();
  });
});
