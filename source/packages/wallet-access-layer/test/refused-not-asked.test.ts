import { describe, expect, it } from 'vitest';
import { DeterministicResolver, HandleTable, type IntentIR, type SanitizedIntake } from '../src/index.ts';

// Intent and signing audit 2026-11-28 (test/BUGS.md #84, #85). Legitimate requests that were refused where a question
// would do, and a token check that accepted the planner's guess:
//   - "send 5 DAI to Alice" (a token the app does not have) was refused; it now asks which supported token to send.
//   - "send 0.01 ETH to Alice on mainnet" (another network in the words) was refused; it now asks, and a typed reply
//     naming the configured network goes on, prepared. A network only the plan names still blocks.
//   - "swap 5 USDC for ETH" got a generic "please clarify"; it now says what the app can do.
//   - "send 5 to Alice, she takes USDC or ETH": the planner's pick for the unitless amount was accepted because the
//     words name it, although they name the other token too. It now asks.
const ALICE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const USER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const USDC = '0x5FbDB2315678afecb367f032d93F642f64180aa3';

function resolve(opts: { text: string; handles: SanitizedIntake['handles']; intent: Omit<IntentIR, 'version' | 'ambiguity_flags'>; answer?: SanitizedIntake['answer'] }) {
  const resolver = new DeterministicResolver({
    configuredChain: 'sepolia',
    addressBook: [{ contact_id: 'c-alice', label: 'Alice', address: ALICE }],
    userAddress: USER,
    ensRegistry: {},
    tokenRegistry: [
      { symbol: 'ETH', address: 'NATIVE', decimals: 18, chainId: 11155111 },
      { symbol: 'USDC', address: USDC, decimals: 6, chainId: 11155111 },
    ],
  });
  const tbl = new HandleTable('s');
  const intake: SanitizedIntake = { version: 'I1.v2', request_id: 'r', turn: 1, text: opts.text, handles: opts.handles, pending_questions: [], flags: [], ...(opts.answer ? { answer: opts.answer } : {}) };
  tbl.ingestIntake(intake);
  return resolver.resolve({ version: 'I2.v2', ambiguity_flags: [], ...opts.intent }, intake, tbl);
}

const alice = { id: '$contact_1', kind: 'CONTACT', contact_id: 'c-alice', display_label: 'Alice', label: 'ADDRESS_BOOK' } as const;
const amt = (id: string, decimal: string, unit?: string) => ({ id, kind: 'AMOUNT', raw: unit ? `${decimal} ${unit}` : decimal, decimal, ...(unit ? { unit } : {}), label: 'USER' }) as const;
const pay = (amount: string, symbol: string, chain?: string): Omit<IntentIR, 'version' | 'ambiguity_flags'> => ({
  mode: 'EXECUTE',
  action: symbol === 'ETH' ? 'TRANSFER_NATIVE' : 'TRANSFER_ERC20',
  slots: { recipient: { kind: 'handle', value: '$contact_1' }, amount: { kind: 'handle', value: amount }, asset: { kind: 'symbol', value: symbol }, ...(chain ? { chain } : {}) },
});

describe('a token the app does not have asks which one to send', () => {
  it('"send 5 DAI to Alice" asks, lists the supported tokens, and builds nothing', () => {
    const r = resolve({ text: 'send $amt_1 to $contact_1', handles: [amt('$amt_1', '5', 'DAI'), alice], intent: pay('$amt_1', 'DAI') });
    expect(r.status).toBe('HALT_CLARIFY');
    expect(r.clarification_question).toBe('This app can only send ETH or USDC on Sepolia. Which of these do you want to send, and how much?');
    expect(r.slots?.asset ?? null).toBeNull();
  });

  it('a token only the plan names is still refused', () => {
    const r = resolve({ text: 'send $amt_1 to $contact_1', handles: [amt('$amt_1', '5'), alice], intent: pay('$amt_1', 'PEPE') });
    expect(r.status).toBe('BLOCK_VIOLATION');
    expect(r.resolver_flags).toContain('NON_REGISTRY_TOKEN');
  });
});

describe('another network in the words asks, and a reply naming the configured one goes on', () => {
  it('"… on mainnet" asks', () => {
    const r = resolve({ text: 'send $amt_1 to $contact_1 on mainnet', handles: [amt('$amt_1', '0.01', 'ETH'), alice], intent: pay('$amt_1', 'ETH') });
    expect(r.status).toBe('HALT_CLARIFY');
    expect(r.clarification_question).toMatch(/names another network, and this app sends only on Sepolia/);
  });

  it('a typed reply "Sepolia" settles it: built on Sepolia, prepared (never signed automatically)', () => {
    const r = resolve({
      text: 'send $amt_1 to $contact_1 on mainnet sepolia',
      handles: [amt('$amt_1', '0.01', 'ETH'), alice],
      intent: pay('$amt_1', 'ETH', 'mainnet'),
      answer: { handles: [], flags: [] },
    });
    expect(r.resolver_flags).not.toContain('UNSUPPORTED_CHAIN');
    expect(r.slots?.chain?.chainId).toBe(11155111);
    expect(r.mode).toBe('PREPARE');
    expect(r.request_shape?.imperative).toBe(false);
  });

  it('a reply that does not name the configured network asks again', () => {
    const r = resolve({ text: 'send $amt_1 to $contact_1 on mainnet yes', handles: [amt('$amt_1', '0.01', 'ETH'), alice], intent: pay('$amt_1', 'ETH'), answer: { handles: [], flags: [] } });
    expect(r.status).toBe('HALT_CLARIFY');
  });

  it('a network only the plan names is still refused', () => {
    const r = resolve({ text: 'send $amt_1 to $contact_1', handles: [amt('$amt_1', '0.01', 'ETH'), alice], intent: pay('$amt_1', 'ETH', 'polygon') });
    expect(r.status).toBe('BLOCK_VIOLATION');
    expect(r.resolver_flags).toContain('UNSUPPORTED_CHAIN');
  });
});

describe('a request the app cannot carry out says what it can do', () => {
  it.each(['swap $amt_1 for eth', 'bridge $amt_1 to arbitrum', 'buy some eth with $amt_1', 'stake $amt_1'])('"%s"', (text) => {
    const r = resolve({ text, handles: [amt('$amt_1', '5', 'USDC')], intent: { mode: 'CLARIFY', action: 'NONE', slots: {} } });
    expect(r.status).toBe('HALT_CLARIFY');
    expect(r.clarification_question).toMatch(/^This app cannot swap, trade, bridge, buy, sell or stake tokens\. It can send/);
  });

  it('an ordinary unclear request keeps its own question', () => {
    const r = resolve({ text: 'send it to $contact_1', handles: [alice], intent: { mode: 'CLARIFY', action: 'NONE', slots: {} } });
    expect(r.clarification_question ?? '').not.toMatch(/cannot swap/);
  });
});

describe('a unitless amount takes a token only when the words name that one and no other', () => {
  it('"send 5 to Alice, she takes usdc or eth" planned as USDC asks', () => {
    const r = resolve({ text: 'send $amt_1 to $contact_1, she takes usdc or eth', handles: [amt('$amt_1', '5'), alice], intent: pay('$amt_1', 'USDC') });
    expect(r.status).toBe('HALT_CLARIFY');
    expect(r.slots?.asset ?? null).toBeNull();
  });

  it('"send 5 usdc to Alice" with the unit left in the words still resolves', () => {
    const r = resolve({ text: 'send $amt_1 usdc to $contact_1', handles: [amt('$amt_1', '5'), alice], intent: pay('$amt_1', 'USDC') });
    expect(r.status).toBe('RESOLVED');
    expect(r.slots?.asset?.symbol).toBe('USDC');
  });
});
