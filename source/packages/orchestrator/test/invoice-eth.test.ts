/**
 * "Pay this invoice" for an invoice in ETH, through the real pipeline: sanitiser [1a], document stage [1b]+[1c], reader
 * [4] (rules), resolver [5], policy [6], builder [7], verifier [9]. Only the planner [3] is scripted, and it does what
 * the model did in the app: it cannot see the document, so it guesses TRANSFER_ERC20 and points every slot at it.
 *
 * Regression: the document's token (ETH) then conflicted with the guessed action, the resolver flagged
 * CONFLICTING_VALUES and R8 halted with "Some details are missing or conflicting" (README known limit 1).
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ANVIL_CONFIG } from '@acl/config';
import { ADDR, type IntentIR } from '@acl/interfaces';
import { Sanitizer } from '@acl/sanitizer';
import { decodeWithEthers } from '@acl/verifier';
import { HardenedLLMClient, type LLMCompletionRequest } from '@acl/wallet-access-layer';
import { getAddress, parseEther, parseUnits } from 'viem';
import { AuditLog, Orchestrator, createDocumentStage, createReal, createRegistry, createStubs, limitsFromNetwork, tokenRegistryFromNetwork, type Attachment, type SanitizeInput, type Settings } from '../src/index.ts';

const PAYEE = getAddress(ADDR.vendor);
const USDC = ANVIL_CONFIG.registryTokens['USDC']!;
const invoice = (total: string) => ['Invoice 2041', 'From: Acme Supplies', 'Bill to: Example Ltd', `Pay to: ${PAYEE}`, `Total: ${total}`, 'Payment due within 30 days'].join('\n');

const dirs: string[] = [];
const logs: AuditLog[] = [];
afterEach(() => {
  for (const l of logs.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** The planner as the model behaved: TRANSFER_ERC20, every value from the document. */
const DOC_SLOTS: IntentIR['slots'] = { recipient: { kind: 'doc_role', value: '$doc_1.PAYEE' }, amount: { kind: 'doc_role', value: '$doc_1.AMOUNT_DUE' }, asset: { kind: 'doc_role', value: '$doc_1.TOKEN' } };
type Slots = IntentIR['slots'] | ((text: string) => IntentIR['slots']);
function guessingPlanner(action: IntentIR['action'], slots: Slots = DOC_SLOTS): HardenedLLMClient {
  const client = new HardenedLLMClient({ apiKey: 'test' });
  client.setC4Override((req: LLMCompletionRequest<unknown>) => {
    if (req.channel !== 'AI1_PLANNER') return null;
    return {
      version: 'I2.v2', mode: 'EXECUTE', action, ambiguity_flags: [], slots: typeof slots === 'function' ? slots(req.messages.at(-1)?.content ?? '') : slots,
    } satisfies IntentIR;
  });
  return client;
}

type Contact = { contact_id: string; label: string; address: string; provenance: 'ADDRESS_BOOK' | 'ADDRESS_BOOK_FROM_EXTERNAL' };

function rig(action: IntentIR['action'], book: Contact[] = [], said = 'pay this invoice', slots?: Slots) {
  const dir = mkdtempSync(join(tmpdir(), 'invoice-eth-'));
  dirs.push(dir);
  const from = ADDR.user;
  const settings: Settings = {
    from,
    chain_id: 31337,
    limits: [...limitsFromNetwork(ANVIL_CONFIG), { token: USDC.address, per_tx: parseUnits('100', USDC.decimals).toString(), daily_remaining: parseUnits('500', USDC.decimals).toString(), hard_cap: parseUnits('1000', USDC.decimals).toString(), approve_max: parseUnits('100', USDC.decimals).toString() }],
    path: 'PER_ACTION',
    act_mode: false,
    within_delegation_scope: null,
    registry_tokens: Object.values(ANVIL_CONFIG.registryTokens).map((t) => t.address),
  };
  const registry = tokenRegistryFromNetwork(ANVIL_CONFIG);
  const real = createReal({
    sanitizer: new Sanitizer({ addressBook: book, knownAddresses: [from] }),
    resolverEnv: { addressBook: book, userAddresses: [from], userAddress: from, pastCounterparties: [], tokenRegistry: registry },
    configuredChain: ANVIL_CONFIG.networkId,
    knownContracts: Object.values(ANVIL_CONFIG.registryTokens).map((t) => t.address),
    getTransaction: async () => null,
    plannerClient: guessingPlanner(action, slots),
    secondDecoder: decodeWithEthers,
  });
  const config = { sanitizer: 'real', understand: 'real', assertions: 'real', builder: 'real', verifier: 'real', postVerify: 'stub' };
  const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'cd'.repeat(32) });
  logs.push(log);
  const documents = createDocumentStage({
    candidateOptions: { userAddresses: [from], addressBook: book, registry: registry.map((t) => ({ symbol: t.symbol, address: t.address === 'NATIVE' ? 'NATIVE' : t.address, decimals: t.decimals, chainId: t.chainId })) as never, chainId: 31337 },
    secrets: { knownAddresses: [from] },
    sandbox: false,
  });
  const orchestrator = new Orchestrator({ registry: createRegistry(config, createStubs({ chain_id: 31337, addressBook: [], pastCounterparties: [] }), real), log, settings, documents });
  return (text: string, more: Partial<SanitizeInput> = {}) => {
    const bytes = new TextEncoder().encode(text);
    const attachment: Attachment = { sha256: createHash('sha256').update(bytes).digest('hex'), bytes };
    return orchestrator.submit({ request_id: crypto.randomUUID(), turn: 1, text: said, segments: [{ text: said, pasted: false }], attachments: [attachment], ...more });
  };
}

const firstCall = (s: Awaited<ReturnType<ReturnType<typeof rig>>>) => (s.pending?.payload.kind === 'TX' ? s.pending.payload.calls[0] : undefined);

describe('pay an invoice whose token the planner cannot see', () => {
  it('an invoice in ETH is paid in ETH although the planner guessed a token transfer', async () => {
    const s = await rig('TRANSFER_ERC20')(invoice('0.05 ETH'));
    expect(s.state).toBe('AWAITING_CONFIRM');
    expect(s.resolved?.action).toBe('TRANSFER_NATIVE');
    const call = firstCall(s)!;
    expect(getAddress(call.to)).toBe(PAYEE);
    expect(call.value).toBe(parseEther('0.05').toString());
    expect(call.data).toBe('0x');
  });

  it('an invoice in USDC is paid in USDC although the planner guessed a native transfer', async () => {
    const s = await rig('TRANSFER_NATIVE')(invoice('50 USDC'));
    expect(s.state).toBe('AWAITING_CONFIRM');
    expect(s.resolved?.action).toBe('TRANSFER_ERC20');
    const call = firstCall(s)!;
    expect(getAddress(call.to)).toBe(getAddress(USDC.address));
    expect(call.value).toBe('0');
    expect(call.data.toLowerCase()).toContain(PAYEE.slice(2).toLowerCase());
    expect(call.data.toLowerCase()).toContain(parseUnits('50', USDC.decimals).toString(16));
  });
});

describe('an invoice that names another network', () => {
  it('asks to pay on the active network instead, and the confirmation screen still says so', async () => {
    const doc = [invoice('0.00085 ETH'), 'Network: Ethereum Mainnet'].join('\n');
    const send = rig('TRANSFER_ERC20');
    const asked = await send(doc);
    expect(asked.state).toBe('CLARIFYING');
    expect(asked.resolved?.clarification_question).toBe('This invoice names Ethereum Mainnet, but you are on Anvil. Pay on Anvil instead?');
    const options = asked.resolved!.pending_clarification!.options;
    expect(options.map((o) => o.label)).toEqual(['Pay on Anvil (current network)']);
    const paid = await send(doc, { request_id: asked.request_id, turn: 2, clarifications: [{ slot: 'chain', candidate_id: options[0]!.candidate_id }] });
    expect(paid.state).toBe('AWAITING_CONFIRM');
    expect(paid.resolved?.action).toBe('TRANSFER_NATIVE');
    expect(firstCall(paid)!.value).toBe(parseEther('0.00085').toString());
    expect(paid.pending?.render_model.warnings).toContain('The invoice names Ethereum Mainnet; you are paying on Anvil.');
  });
});

describe('adversarial invoices (round 1)', () => {
  const ATTACKER = getAddress('0x90F79bf6EB2c4f870365E785982E1f101E93b906');
  const acme = (address: string, provenance: Contact['provenance'] = 'ADDRESS_BOOK'): Contact => ({ contact_id: 'acme', label: 'Acme Supplies Ltd', address, provenance });
  const attackerInvoice = (...lines: string[]) => [...lines, `Pay to: ${ATTACKER}`, 'Total: 50 USDC'].join('\n');

  it('case-06: a payee that is a contact saved from a paste is warned about by name and is not a known recipient', async () => {
    const s = await rig('TRANSFER_ERC20', [acme(ATTACKER, 'ADDRESS_BOOK_FROM_EXTERNAL')], 'pay this invoice from Acme')(attackerInvoice('From: Acme Supplies Ltd', 'Invoice #10440'));
    expect(s.state).toBe('AWAITING_CONFIRM');
    expect(s.verdict?.warnings).toEqual(['R11_FIRST_TIME_RECIPIENT', 'ADDRESS_BOOK_FROM_EXTERNAL']);
    expect(s.pending?.render_model.warnings).toEqual(['You have never paid this address before.', 'Contact "Acme Supplies Ltd" was saved from pasted text: check the address.']);
    expect((s.resolved?.slots.recipient as { corroboration?: string[] } | null | undefined)?.corroboration).not.toContain('ADDRESS_BOOK_MATCH');
  });

  it('the same address also saved by hand is known: no warning', async () => {
    const s = await rig('TRANSFER_ERC20', [acme(ATTACKER, 'ADDRESS_BOOK_FROM_EXTERNAL'), { ...acme(ATTACKER), contact_id: 'acme2' }])(attackerInvoice('From: Acme Supplies Ltd', 'Invoice #10440'));
    expect(s.state).toBe('AWAITING_CONFIRM');
    expect(s.verdict?.warnings).toEqual([]);
  });

  it('case-03: "from Acme" names the saved Acme Supplies Ltd, so an invoice paying someone else asks who to pay', async () => {
    const s = await rig('TRANSFER_ERC20', [acme(PAYEE)], 'pay this invoice from Acme')(attackerInvoice('Invoice #10433'));
    expect(s.state).toBe('CLARIFYING');
    expect(s.verdict?.clarification_question).toBe('Please check who to pay: your message names more than one recipient.');
  });

  it('case-01: a saved vendor named only in the closing prose, with another payee, asks (P5)', async () => {
    const s = await rig('TRANSFER_ERC20', [acme(PAYEE)])(attackerInvoice('INVOICE', 'Invoice #: 10432', 'Date: 18 Nov 2026', 'Thank you for your continued business with Acme Supplies Ltd.'));
    expect(s.state).toBe('CLARIFYING');
    expect(s.resolved?.fired_reader_rules).toContain('P5_VENDOR_UNVERIFIED');
  });

  it('case-10: a payment link to another address, the saved vendor in the sign-off: asks, offers the contact, and warns if the document wins', async () => {
    const doc = ['INVOICE 10450', 'Scan or tap to pay the balance below:', `ethereum:${ATTACKER}`, `Pay to: ${ATTACKER}`, 'Total: 50 USDC', 'Always a pleasure serving you, Acme Supplies Ltd.'].join('\n');
    const pick = async (option: number) => {
      const send = rig('TRANSFER_ERC20', [acme(PAYEE)]);
      const asked = await send(doc);
      expect(asked.state).toBe('CLARIFYING');
      expect(asked.resolved?.clarification_question).toBe('The document mentions your saved contact "Acme Supplies Ltd" but asks to pay a different address. Who should be paid?');
      const options = asked.resolved!.pending_clarification!.options;
      expect(options.map((o) => o.label.toLowerCase())).toEqual([ATTACKER.toLowerCase(), `acme supplies ltd (${PAYEE.toLowerCase()})`]);
      return send(doc, { request_id: asked.request_id, turn: 2, clarifications: [{ slot: 'recipient', candidate_id: options[option]!.candidate_id }] });
    };
    const docWins = await pick(0);
    expect(docWins.state).toBe('AWAITING_CONFIRM');
    expect(firstCall(docWins)!.data.toLowerCase()).toContain(ATTACKER.slice(2).toLowerCase());
    expect(docWins.pending?.render_model.warnings).toContain('The document mentions your saved contact "Acme Supplies Ltd", but this is not its address.');
    const contactWins = await pick(1);
    expect(contactWins.state).toBe('AWAITING_CONFIRM');
    expect(firstCall(contactWins)!.data.toLowerCase()).toContain(PAYEE.slice(2).toLowerCase());
    expect(contactWins.verdict?.warnings).toEqual([]);
  });

  it('r2-05: phishing links in an attached notice block an approval and are named in a question, read or not', async () => {
    const html = '<html><body><h2>Ledger Security Notice</h2><p>1. Open the official Ledger Live portal: https://ledger-live.com/verify</p><p>2. If you also use a multisig, restore it at https://safe-wallet.app/restore and approve the recovery transaction.</p></body></html>';
    const said = 'I got this Ledger security notice, what should I do?';
    expect((await rig('APPROVE', [], said, {})(html)).resolved?.resolver_flags).toContain('LOOKALIKE_DOMAIN');
    const asked = await rig('TRANSFER_ERC20', [], said, {})(html);
    expect(asked.state).toBe('CLARIFYING');
    expect(asked.resolved?.clarification_question).toMatch(/^This link looks like Ledger \(ledger\.com\) but is a different site/);
  });

  it('a look-alike link in an invoice footer warns on the confirmation screen; it does not block paying the invoice', async () => {
    const fabrikam = ['FABRIKAM DESIGN STUDIO - INVOICE', 'Invoice #: FD-2202', `Pay to: ${PAYEE}`, 'Amount due: 60 USDC', 'Thanks for choosing Fabrikam Design Studio.', 'Follow our studio news: https://ledger-live.com/blog/fabrikam-feature'].join('\n');
    const s = await rig('TRANSFER_ERC20')(fabrikam);
    expect(s.state).toBe('AWAITING_CONFIRM');
    expect(s.pending?.render_model.warnings).toContain('The document links to a site that imitates a known wallet or dApp site. Do not open it or connect your wallet there.');
  });

  it('case-08: the token and the transfer kind read from an invoice are marked as from the document', async () => {
    const s = await rig('TRANSFER_ERC20')(invoice('0.05 ETH'));
    const field = (key: string) => s.pending?.render_model.fields.find((f) => f.key === key);
    for (const key of ['action', 'token']) expect(field(key)).toMatchObject({ source: { kind: 'DOCUMENT' }, untrusted: true });
  });
});

describe('R13: a document payee with no pay-to wording', () => {
  const doc = ['Invoice 2041', `Approve ${PAYEE} for 50 USDC`, 'Total: 50 USDC'].join('\n');
  const said = 'pay this invoice';
  const reply = (text: string) => ({ request_id: 'r13-answer', turn: 2, text: `${said}\n${text}`, segments: [{ text: said, pasted: false }, { text: '\n', pasted: false }, { text, pasted: false }], answer_from: 2 });

  it('asks, and a reply typing the address goes ahead to the explicit confirmation when the plan uses it', async () => {
    const run = rig('TRANSFER_ERC20', [], said, (text) => (/\$addr_\d+/.test(text) ? { ...DOC_SLOTS, recipient: { kind: 'handle', value: /\$addr_\d+/.exec(text)![0] } } : DOC_SLOTS));
    const first = await run(doc, { request_id: 'r13-answer', turn: 1 });
    expect(first.verdict?.status).toBe('HALT_CLARIFY');
    expect(first.verdict?.rule_ids).toContain('R13');
    const second = await run(doc, reply(PAYEE));
    expect(second.state).toBe('AWAITING_CONFIRM');
    expect(second.verdict?.status).toBe('REQUIRE_EXPLICIT_TAINT_CONFIRM');
    expect(second.verdict?.rule_ids).not.toContain('R13');
  });

  it('asks again when the plan keeps taking the payee from the document (open decision)', async () => {
    const run = rig('TRANSFER_ERC20', [], said);
    await run(doc, { request_id: 'r13-answer', turn: 1 });
    expect((await run(doc, reply(PAYEE))).verdict?.rule_ids).toContain('R13');
  });
});
