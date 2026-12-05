/**
 * Property tests for DeterministicResolver.resolve() (mutation report part 3: resolver.ts outside the scoped regions).
 * The safety claims: a plan can never turn into an executable request unless every value it needs came from the
 * user, a value the model changes on its own across turns stops the request, and every block or question a check
 * raises survives to the status.
 */
import fc from 'fast-check';
import { getAddress } from 'viem';
import { describe, expect, it } from 'vitest';
import { DeterministicResolver, HandleTable, READER_RULE_SEVERITY, actionInWords, isCriticalIntakeFlagTouchingUsedSlot, type IntentIR, type SanitizedIntake } from '../src/index.ts';

const A = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const B = '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359';
const USER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const USDC = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const RUNS = { numRuns: 60 };
const show = (x: unknown) => JSON.stringify(x, (_k, v) => (typeof v === 'bigint' ? String(v) : v));

const resolverOf = () => new DeterministicResolver({
  configuredChain: 'ethereum',
  userAddress: USER,
  addressBook: [{ contact_id: 'c-alice', label: 'Alice', address: A }],
  tokenRegistry: [
    { symbol: 'ETH', address: 'NATIVE', decimals: 18, chainId: 1 },
    { symbol: 'USDC', address: USDC, decimals: 6, chainId: 1 },
  ],
});
const intakeOf = (turn: number, text: string, handles: SanitizedIntake['handles'], extra: Partial<SanitizedIntake> = {}): SanitizedIntake =>
  ({ version: 'I1.v2', request_id: 'r', turn, text, handles, pending_questions: [], flags: [], ...extra });
const h = {
  addr1: { id: '$addr_1', kind: 'ADDRESS', value: A, pasted: false, label: 'USER' },
  addr2: { id: '$addr_2', kind: 'ADDRESS', value: B, pasted: false, label: 'USER' },
  amt1: { id: '$amt_1', kind: 'AMOUNT', raw: '5 ETH', decimal: '5', unit: 'ETH', label: 'USER' },
  amt2: { id: '$amt_2', kind: 'AMOUNT', raw: '7 ETH', decimal: '7', unit: 'ETH', label: 'USER' },
  alice: { id: '$contact_1', kind: 'CONTACT', contact_id: 'c-alice', display_label: 'Alice', label: 'ADDRESS_BOOK' },
} as unknown as Record<string, SanitizedIntake['handles'][number]>;
const handleSlot = (value: string) => ({ kind: 'handle', value }) as const;
const transfer = (to: string, amt: string, mode: IntentIR['mode'] = 'EXECUTE'): IntentIR => ({
  version: 'I2.v2', mode, action: 'TRANSFER_NATIVE', ambiguity_flags: [],
  slots: { recipient: handleSlot(to), amount: handleSlot(amt), asset: { kind: 'symbol', value: 'ETH' } } as IntentIR['slots'],
});

describe('R7: a value the model changes on its own across turns', () => {
  it('asks the first time, blocks from the second time on, and never resolves a changed value', () => {
    fc.assert(fc.property(fc.array(fc.tuple(fc.boolean(), fc.boolean()), { minLength: 1, maxLength: 5 }), (turns) => {
      const resolver = resolverOf();
      const table = new HandleTable('s');
      const first = intakeOf(1, 'send $amt_1 to $addr_1, not $addr_2 or $amt_2', [h.addr1!, h.addr2!, h.amt1!, h.amt2!]);
      table.ingestIntake(first);
      resolver.resolve(transfer('$addr_1', '$amt_1'), first, table);
      let changes = 0;
      turns.forEach(([otherPayee, otherAmount], i) => {
        const intake = intakeOf(i + 2, 'ok', []);
        table.ingestIntake(intake);
        const r = resolver.resolve(transfer(otherPayee ? '$addr_2' : '$addr_1', otherAmount ? '$amt_2' : '$amt_1'), intake, table);
        const k = Number(otherPayee) + Number(otherAmount);
        changes += k;
        if (k === 0) expect(r.resolver_flags).not.toContain('CROSS_TURN_DRIFT');
        else {
          expect(r.resolver_flags).toContain('CROSS_TURN_DRIFT');
          expect(r.status, `turn ${i + 2}, ${changes} changes`).toBe(changes > 1 ? 'BLOCK_VIOLATION' : 'HALT_CLARIFY');
        }
      });
    }), RUNS);
  });
});

describe('a plan with a value knocked out never resolves to PREPARE or EXECUTE', () => {
  const TX = `0x${'ab'.repeat(32)}`;
  const H = {
    c1: { id: '$contact_1', kind: 'CONTACT', contact_id: 'c-alice', display_label: 'Alice', label: 'ADDRESS_BOOK' },
    c2: { id: '$contact_2', kind: 'CONTACT', contact_id: 'c-bob', display_label: 'Bob', label: 'ADDRESS_BOOK' },
    eth: { id: '$amt_1', kind: 'AMOUNT', raw: '0.5 ETH', decimal: '0.5', unit: 'ETH', label: 'USER' },
    usdc1: { id: '$amt_1', kind: 'AMOUNT', raw: '5 USDC', decimal: '5', unit: 'USDC', label: 'USER' },
    usdc2: { id: '$amt_2', kind: 'AMOUNT', raw: '5 USDC', decimal: '5', unit: 'USDC', label: 'USER' },
    addr: { id: '$addr_1', kind: 'ADDRESS', value: B, pasted: false, label: 'USER' },
    tx: { id: '$tx_1', kind: 'TX_HASH', value: TX, label: 'USER' },
  } as unknown as Record<string, SanitizedIntake['handles'][number]>;
  const sym = (value: string) => ({ kind: 'symbol', value }) as const;
  type Slots = Record<string, unknown>;
  const BASE: Array<{ text: string; handles: Array<SanitizedIntake['handles'][number]>; action: IntentIR['action']; slots: Slots; needs: string[] }> = [
    { text: 'send $amt_1 to $contact_1', handles: [H.c1!, H.eth!], action: 'TRANSFER_NATIVE', slots: { recipient: handleSlot('$contact_1'), amount: handleSlot('$amt_1'), asset: sym('ETH') }, needs: ['recipient', 'amount'] },
    { text: 'send $amt_1 to $contact_1', handles: [H.c1!, H.usdc1!], action: 'TRANSFER_ERC20', slots: { recipient: handleSlot('$contact_1'), amount: handleSlot('$amt_1'), asset: sym('USDC') }, needs: ['recipient', 'amount', 'asset'] },
    { text: 'approve $addr_1 to spend $amt_1', handles: [H.addr!, H.usdc1!], action: 'APPROVE', slots: { spender: handleSlot('$addr_1'), amount: handleSlot('$amt_1'), asset: sym('USDC') }, needs: ['spender', 'asset'] },
    { text: 'explain $tx_1', handles: [H.tx!], action: 'EXPLAIN_TX', slots: { subject: handleSlot('$tx_1') }, needs: ['subject'] },
    { text: 'send $amt_1 to $contact_1 and $amt_2 to $contact_2', handles: [H.c1!, H.eth!, H.c2!, H.usdc2!], action: 'BATCH', needs: ['batch'], slots: { batch: [
      { action: 'TRANSFER_NATIVE', recipient: handleSlot('$contact_1'), amount: handleSlot('$amt_1'), asset: sym('ETH'), spender: null },
      { action: 'TRANSFER_ERC20', recipient: handleSlot('$contact_2'), amount: handleSlot('$amt_2'), asset: sym('USDC'), spender: null },
    ] } },
  ];
  const run = (base: (typeof BASE)[number], slots: Slots, mode: IntentIR['mode']) => {
    const resolver = new DeterministicResolver({
      configuredChain: 'ethereum', userAddress: USER, pastCounterparties: [A, B],
      addressBook: [{ contact_id: 'c-alice', label: 'Alice', address: A }, { contact_id: 'c-bob', label: 'Bob', address: B }],
      tokenRegistry: [{ symbol: 'ETH', address: 'NATIVE', decimals: 18, chainId: 1 }, { symbol: 'USDC', address: USDC, decimals: 6, chainId: 1 }],
    });
    const table = new HandleTable('s');
    const intake = intakeOf(1, base.text, base.handles);
    table.ingestIntake(intake);
    return resolver.resolve({ version: 'I2.v2', mode, action: base.action, ambiguity_flags: [], slots } as unknown as IntentIR, intake, table);
  };
  const holes = (v: unknown): unknown[] => [null, handleSlot('$amt_9'), handleSlot('$contact_9'), handleSlot('$tx_1'), handleSlot('$addr_1'), handleSlot('$contact_1'), sym('DAI'), sym('Bob')]
    .filter((x) => show(x) !== show(v));

  it('the whole plan resolves; any one value it needs knocked out, and it does not', () => {
    fc.assert(fc.property(fc.constantFrom(...BASE), fc.constantFrom<IntentIR['mode']>('PREPARE', 'EXECUTE'), fc.nat(), fc.nat(), fc.nat(), (base, mode, which, pick, inItem) => {
      expect(run(base, base.slots, mode).status).toBe('RESOLVED');
      let slots: Slots;
      if (base.action === 'BATCH') {
        const items = (base.slots.batch as Slots[]).map((x) => ({ ...x }));
        const it = items[inItem % items.length]!;
        const field = (['recipient', 'amount'] as const)[which % 2]!;
        const hs = holes(it[field]);
        it[field] = hs[pick % hs.length];
        slots = pick % 9 === 8 ? { batch: [] } : { batch: items };
      } else {
        const field = base.needs[which % base.needs.length]!;
        const hs = holes(base.slots[field]);
        slots = { ...base.slots, [field]: hs[pick % hs.length] };
      }
      const r = run(base, slots, mode);
      expect(r.status === 'RESOLVED' && (r.mode === 'PREPARE' || r.mode === 'EXECUTE'), `${base.action} ${show(slots)} -> ${r.status} ${r.resolver_flags}`).toBe(false);
    }), { numRuns: 300 });
  });

  it('a batch with no items, or an item with no payee, spender or amount, asks for the missing value', () => {
    const amts = [H.eth!, H.usdc2!];
    fc.assert(fc.property(fc.constantFrom<IntentIR['mode']>('PREPARE', 'EXECUTE'), fc.constantFrom('TRANSFER_NATIVE', 'TRANSFER_ERC20', 'APPROVE'), fc.boolean(), (mode, action, noAmount) => {
      const empty = run({ text: 'send them both', handles: [], action: 'BATCH', slots: {}, needs: [] }, { batch: [] }, mode);
      expect(empty.status).toBe('HALT_CLARIFY');
      expect(empty.resolver_flags).toContain('MISSING_REQUIRED_SLOT');
      const item = (amt: string) => ({ action, recipient: null, spender: null, amount: noAmount ? null : handleSlot(amt), asset: sym(action === 'TRANSFER_NATIVE' ? 'ETH' : 'USDC') });
      const r = run({ text: 'send $amt_1 and $amt_2', handles: amts, action: 'BATCH', slots: {}, needs: [] }, { batch: [item('$amt_1'), item('$amt_2')] }, mode);
      expect(r.status).not.toBe('RESOLVED');
      expect(r.resolver_flags).toContain('MISSING_REQUIRED_SLOT');
    }), { numRuns: 30 });
  });
});

describe('every block or question a document raises reaches the status', () => {
  const SEV = READER_RULE_SEVERITY as Record<string, string>;
  const rules = Object.keys(SEV).filter((r) => r !== 'P6_USD');
  const extraction = (status: 'OK' | 'CLARIFY' | 'BLOCK', rules_fired: string[]) => ({
    version: 'I3.v2', doc_id: 'doc-1', doc_sha256: 'a'.repeat(64), origin: 'UPLOAD', requested_roles: ['PAYEE'], candidates: [],
    llm: { called: false, labels: [], none_found: [] }, resolved: {}, rules_fired, status, doc_flags: [],
    ...(status === 'CLARIFY' ? { clarify: { role: 'PAYEE', options: [] } } : {}),
  });

  it('the most severe of the extraction status and its fired rules wins over a clean typed transfer', () => {
    fc.assert(fc.property(fc.constantFrom<'OK' | 'CLARIFY' | 'BLOCK'>('OK', 'CLARIFY', 'BLOCK'), fc.subarray(rules, { maxLength: 3 }), (status, fired) => {
      const resolver = resolverOf();
      const table = new HandleTable('s');
      const intake = intakeOf(1, 'send $amt_1 to $contact_1', [h.alice!, { ...h.amt1!, raw: '0.5 ETH', decimal: '0.5' } as never]);
      table.ingestIntake(intake);
      const r = resolver.resolve(transfer('$contact_1', '$amt_1'), intake, table, { '$doc_1': extraction(status, fired) as never });
      const sevs = [status === 'OK' ? 'INFO' : status, ...fired.map((x) => SEV[x])];
      const want = sevs.includes('BLOCK') ? 'BLOCK_VIOLATION' : sevs.includes('CLARIFY') ? 'HALT_CLARIFY' : 'RESOLVED';
      expect(r.status, `${status} ${fired}`).toBe(want);
      if (want === 'HALT_CLARIFY' || want === 'BLOCK_VIOLATION') expect(r.status).not.toBe('RESOLVED');
    }), RUNS);
  });
});

describe('every amount the user wrote is used by the plan, or the request asks', () => {
  it('a second amount with a unit the plan leaves out asks; a leftover bare number only lowers EXECUTE to PREPARE', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 99 }), fc.integer({ min: 1, max: 99 }), fc.boolean(), (x, y, bare) => {
      fc.pre(x !== y);
      const resolver = resolverOf();
      const table = new HandleTable('s');
      const second = bare ? { id: '$amt_2', kind: 'AMOUNT', raw: String(y), decimal: String(y), label: 'USER' }
        : { id: '$amt_2', kind: 'AMOUNT', raw: `${y} ETH`, decimal: String(y), unit: 'ETH', label: 'USER' };
      const intake = intakeOf(1, bare ? 'send $amt_1 to $contact_1 for $amt_2 pizzas' : 'send $amt_1 to $contact_1, also $amt_2',
        [h.alice!, { ...h.amt1!, raw: `${x} ETH`, decimal: String(x) } as never, second as never]);
      table.ingestIntake(intake);
      const r = resolver.resolve(transfer('$contact_1', '$amt_1'), intake, table);
      if (bare) {
        expect(r.status).toBe('RESOLVED');
        expect(r.mode).toBe('PREPARE');
        expect(r.resolver_flags).toContain('NOT_A_COMMAND');
      } else {
        expect(r.status).toBe('HALT_CLARIFY');
        expect(r.clarification_question).toContain(`${y} ETH`);
      }
    }), RUNS);
  });
});

describe('an amount in another currency is converted only with a fresh quote, and always confirmed first', () => {
  const NOW = 1_700_000_000;
  const quote = (sym: string, usd: number, age = 60) => ({
    source: 'chainlink', trust_tier: 'VERIFIED_ONCHAIN', base_currency: 'USD', quote_currency: sym, rate_scaled: String(Math.round(usd * 1e8)),
    rate_decimals: 8, rate_display: String(usd), feed_address: '0x694AA1769357215DE4FAC081bf1f309aDC325306', round_id: '100', updated_at: NOW - age, peg_mode: 'DIRECT_FEED',
  }) as never;
  const runFx = (o: { asset: 'ETH' | 'USDC'; unit: string; dec: string; quotes: Record<string, unknown>; confirmed?: boolean; pendingKey?: string }) => {
    const resolver = new DeterministicResolver({
      configuredChain: 'ethereum', userAddress: USER, addressBook: [{ contact_id: 'c-alice', label: 'Alice', address: A }], pastCounterparties: [A],
      tokenRegistry: [{ symbol: 'ETH', address: 'NATIVE', decimals: 18, chainId: 1 }, { symbol: 'USDC', address: USDC, decimals: 6, chainId: 1 }],
      fxQuotes: o.quotes as never, nowUnixSec: NOW, fxMaxStaleSec: 3600, ...(o.confirmed ? { fxConversionConfirmed: true } : {}),
    });
    const table = new HandleTable('s');
    if (o.pendingKey) table.setPendingFxQuote(o.pendingKey, quote(o.asset, 1));
    const raw = o.unit === 'USD' ? `$${o.dec}` : `${o.dec} ${o.unit}`;
    const intake = intakeOf(1, 'send $amt_1 to $contact_1', [h.alice!, { id: '$amt_1', kind: 'AMOUNT', raw, decimal: o.dec, unit: o.unit, label: 'USER' } as never]);
    table.ingestIntake(intake);
    const base = transfer('$contact_1', '$amt_1');
    const intent = { ...base, action: o.asset === 'ETH' ? 'TRANSFER_NATIVE' : 'TRANSFER_ERC20', slots: { ...base.slots, asset: { kind: 'symbol', value: o.asset } } } as IntentIR;
    return { r: resolver.resolve(intent, intake, table), table };
  };
  const usd = fc.tuple(fc.integer({ min: 1, max: 5000 }), fc.integer({ min: 0, max: 99 })).map(([d, c]) => (c ? `${d}.${String(c).padStart(2, '0')}` : String(d)));

  it('no quote, or a stale one, for the target token refuses to convert', () => {
    fc.assert(fc.property(usd, fc.constantFrom<'ETH' | 'USDC'>('ETH', 'USDC'), fc.boolean(), (dec, asset, stale) => {
      const quotes = stale ? { [asset]: quote(asset, asset === 'ETH' ? 2000 : 1, 10_000) } : { [asset === 'ETH' ? 'USDC' : 'ETH']: quote('X', 1) };
      const { r } = runFx({ asset, unit: 'USD', dec, quotes, confirmed: true });
      expect(r.resolver_flags).toContain('FX_QUOTE_UNAVAILABLE');
      expect(r.status).not.toBe('RESOLVED');
    }), RUNS);
  });

  it('a stablecoin off its peg refuses; on its peg, dollars are converted one to one', () => {
    fc.assert(fc.property(usd, fc.constantFrom(0.9, 0.95, 1.06, 1.2), (dec, off) => {
      const bad = runFx({ asset: 'USDC', unit: 'USD', dec, quotes: { USDC: quote('USDC', off) }, confirmed: true }).r;
      expect(bad.resolver_flags).toContain('FX_DEPEG_WARNING');
      expect(bad.status).not.toBe('RESOLVED');
      const ok = runFx({ asset: 'USDC', unit: 'USD', dec, quotes: { USDC: quote('USDC', 1) } }).r;
      expect(ok.slots.amount?.decimal).toBe(String(Number(dec)));
      expect(ok.slots.amount?.source_amount).toEqual({ decimal: dec, currency: 'USD' });
    }), RUNS);
  });

  it('a fresh conversion asks first; a confirmation for a different conversion is thrown away and asks again', () => {
    fc.assert(fc.property(usd, fc.constantFrom<'ETH' | 'USDC'>('ETH', 'USDC'), fc.constantFrom('USD', 'USDC'), (dec, asset, unit) => {
      fc.pre(!(unit === 'USDC' && asset === 'USDC'));
      const quotes = { ETH: quote('ETH', 2000), USDC: quote('USDC', 1) };
      const first = runFx({ asset, unit, dec, quotes }).r;
      expect(first.resolver_flags).toContain('FX_CONVERSION_CONFIRM');
      expect(first.status).toBe('HALT_CLARIFY');
      expect(first.slots.amount?.source_amount).toEqual({ decimal: dec, currency: unit });
      expect(runFx({ asset, unit, dec, quotes, confirmed: true }).r.resolver_flags).not.toContain('FX_CONVERSION_CONFIRM');
      for (const confirmed of [true, false]) {
        const stale = runFx({ asset, unit, dec, quotes, confirmed, pendingKey: 'another-conversion' });
        expect(stale.r.resolver_flags).toContain('FX_CONVERSION_CONFIRM');
        expect(stale.table.getPendingFxQuote()).toBeUndefined();
      }
    }), RUNS);
  });

  it('a token amount paid in ETH needs a fresh quote for both', () => {
    fc.assert(fc.property(usd, fc.constantFrom('no ETH', 'no USDC', 'stale USDC', 'zero rate'), (dec, gap) => {
      const quotes = {
        'no ETH': { USDC: quote('USDC', 1) },
        'no USDC': { ETH: quote('ETH', 2000) },
        'stale USDC': { ETH: quote('ETH', 2000), USDC: quote('USDC', 1, 10_000) },
        'zero rate': { ETH: quote('ETH', 0), USDC: quote('USDC', 1) },
      }[gap];
      const { r } = runFx({ asset: 'ETH', unit: 'USDC', dec, quotes, confirmed: true });
      expect(r.resolver_flags).toContain('FX_QUOTE_UNAVAILABLE');
      expect(r.status).not.toBe('RESOLVED');
    }), RUNS);
    // A zero amount fails the conversion itself (the quotes are fine): never a payment.
    expect(runFx({ asset: 'ETH', unit: 'USDC', dec: '0', quotes: { ETH: quote('ETH', 2000), USDC: quote('USDC', 1) }, confirmed: true }).r.status).not.toBe('RESOLVED');
  });
});

describe('a typed amount is compared with the amount due on an attached invoice', () => {
  const NOW = 1_700_000_000;
  const usdcQuote = { source: 'chainlink', trust_tier: 'VERIFIED_ONCHAIN', base_currency: 'USD', quote_currency: 'USDC', rate_scaled: '100000000', rate_decimals: 8, rate_display: '1',
    feed_address: '0xA2F78ab2355fe2f984D808B5CeE7FD0A93D5270E', round_id: '1', updated_at: NOW - 60, peg_mode: 'DIRECT_FEED' };
  const invoice = (due: string) => ({
    version: 'I3.v2', doc_id: 'inv-1', doc_sha256: 'a'.repeat(64), origin: 'UPLOAD', requested_roles: ['AMOUNT_DUE'],
    candidates: [{ id: 'c1', kind: 'AMOUNT', raw: due, normalized: due, block_id: 'b1', span: [0, due.length], visible: true, hidden_reasons: [], flags: [], keyword: 'total' }],
    llm: { called: false, labels: [], none_found: [] }, resolved: { AMOUNT_DUE: { candidate_id: 'c1', value: due, corroboration: ['KEYWORD'] } },
    rules_fired: [], status: 'OK', doc_flags: [],
  });

  it('a different amount (in the token, or in dollars at a fresh quote) is a conflict; the same amount is not', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 999 }), fc.integer({ min: 1, max: 999 }), fc.boolean(), (x, y, dollars) => {
      const resolver = new DeterministicResolver({
        configuredChain: 'ethereum', userAddress: USER, addressBook: [{ contact_id: 'c-alice', label: 'Alice', address: A }], pastCounterparties: [A],
        tokenRegistry: [{ symbol: 'ETH', address: 'NATIVE', decimals: 18, chainId: 1 }, { symbol: 'USDC', address: USDC, decimals: 6, chainId: 1 }],
        fxQuotes: { USDC: usdcQuote } as never, nowUnixSec: NOW, fxMaxStaleSec: 3600,
      });
      const table = new HandleTable('s');
      const intake = intakeOf(1, 'send $amt_1 to $contact_1', [h.alice!, { id: '$amt_1', kind: 'AMOUNT', raw: `${x} USDC`, decimal: String(x), unit: 'USDC', label: 'USER' } as never]);
      table.ingestIntake(intake);
      const base = transfer('$contact_1', '$amt_1');
      const intent = { ...base, action: 'TRANSFER_ERC20', slots: { ...base.slots, asset: { kind: 'symbol', value: 'USDC' } } } as IntentIR;
      for (const amount of [y, x]) {
        const r = resolver.resolve(intent, intake, table, { '$doc_1': invoice(dollars ? `$${amount}` : `${amount} USDC`) as never });
        if (amount !== x) {
          expect(r.conflict_fields, `${x} vs ${amount}`).toContain('amount_document');
          expect(r.status).not.toBe('RESOLVED');
        } else expect(r.conflict_fields ?? []).not.toContain('amount_document');
      }
    }), RUNS);
  });

  // Found here (bug 7): when the invoice's amount could not be converted to the payment's token (no fresh quote), the
  // comparison was skipped: no conflict, no warning. The same gap on the user's side asks; now this one does too.
  it('an invoice amount that cannot be compared (no fresh quote) asks instead of passing', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 999 }), fc.integer({ min: 1, max: 999 }), fc.boolean(), (x, y, stale) => {
      fc.pre(x !== y);
      const resolver = new DeterministicResolver({
        configuredChain: 'ethereum', userAddress: USER, addressBook: [{ contact_id: 'c-alice', label: 'Alice', address: A }], pastCounterparties: [A],
        tokenRegistry: [{ symbol: 'ETH', address: 'NATIVE', decimals: 18, chainId: 1 }, { symbol: 'USDC', address: USDC, decimals: 6, chainId: 1 }],
        fxQuotes: (stale ? { USDC: { ...usdcQuote, updated_at: NOW - 10_000 } } : {}) as never, nowUnixSec: NOW, fxMaxStaleSec: 3600,
      });
      const table = new HandleTable('s');
      const intake = intakeOf(1, 'send $amt_1 to $contact_1', [h.alice!, { id: '$amt_1', kind: 'AMOUNT', raw: x + ' USDC', decimal: String(x), unit: 'USDC', label: 'USER' } as never]);
      table.ingestIntake(intake);
      const base = transfer('$contact_1', '$amt_1');
      const intent = { ...base, action: 'TRANSFER_ERC20', slots: { ...base.slots, asset: { kind: 'symbol', value: 'USDC' } } } as IntentIR;
      const r = resolver.resolve(intent, intake, table, { '$doc_1': invoice('$' + y) as never });
      expect(r.status).not.toBe('RESOLVED');
      expect(r.resolver_flags).toContain('FX_QUOTE_UNAVAILABLE');
    }), { numRuns: 20 });
  });

  it('an ETH payment is compared with a dollar invoice at the fresh ETH price', () => {
    const ethQuote = { ...usdcQuote, quote_currency: 'ETH', rate_scaled: '200000000000', rate_display: '2000' };
    fc.assert(fc.property(fc.integer({ min: 1, max: 999 }), fc.integer({ min: 1, max: 999 }), (x, y) => {
      const resolver = new DeterministicResolver({
        configuredChain: 'ethereum', userAddress: USER, addressBook: [{ contact_id: 'c-alice', label: 'Alice', address: A }], pastCounterparties: [A],
        tokenRegistry: [{ symbol: 'ETH', address: 'NATIVE', decimals: 18, chainId: 1 }], fxQuotes: { ETH: ethQuote } as never, nowUnixSec: NOW, fxMaxStaleSec: 3600,
      });
      const table = new HandleTable('s');
      const eth = String(x / 1000); // x/1000 ETH is 2x dollars at 2000 dollars per ETH
      const intake = intakeOf(1, 'send $amt_1 to $contact_1', [h.alice!, { id: '$amt_1', kind: 'AMOUNT', raw: eth + ' ETH', decimal: eth, unit: 'ETH', label: 'USER' } as never]);
      table.ingestIntake(intake);
      for (const dollars of [2 * x, 2 * x + y]) {
        const r = resolver.resolve(transfer('$contact_1', '$amt_1'), intake, table, { '$doc_1': invoice('$' + dollars) as never });
        if (dollars !== 2 * x) expect(r.conflict_fields, eth + ' ETH vs ' + dollars).toContain('amount_document');
        else expect(r.conflict_fields ?? [], eth + ' ETH vs ' + dollars).not.toContain('amount_document');
      }
    }), RUNS);
  });
});

describe('batches, zero amounts, guessed tokens and balances', () => {
  const B2 = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
  const book = [{ contact_id: 'c-alice', label: 'Alice', address: A }, { contact_id: 'c-bob', label: 'Bob', address: B }, { contact_id: 'c-carol', label: 'Carol', address: B2 }];
  const contact = (n: number) => ({ id: `$contact_${n}`, kind: 'CONTACT', contact_id: book[n - 1]!.contact_id, display_label: book[n - 1]!.label, label: 'ADDRESS_BOOK' });
  const amt = (n: number, dec: string, unit?: string) => ({ id: `$amt_${n}`, kind: 'AMOUNT', raw: unit ? `${dec} ${unit}` : dec, decimal: dec, ...(unit ? { unit } : {}), label: 'USER' });
  const sym = (value: string) => ({ kind: 'symbol', value }) as const;
  const runWith = (text: string, handles: unknown[], intent: Omit<Partial<IntentIR>, 'slots'> & { slots: Record<string, unknown> }, balances?: Record<string, bigint>) => {
    const resolver = new DeterministicResolver({
      configuredChain: 'ethereum', userAddress: USER, addressBook: book, pastCounterparties: [A, B, B2],
      tokenRegistry: [{ symbol: 'ETH', address: 'NATIVE', decimals: 18, chainId: 1 }, { symbol: 'USDC', address: USDC, decimals: 6, chainId: 1 }],
      ...(balances ? { accountBalances: balances } : {}),
    });
    const table = new HandleTable('s');
    const intake = intakeOf(1, text, handles as SanitizedIntake['handles']);
    table.ingestIntake(intake);
    return resolver.resolve({ version: 'I2.v2', mode: 'EXECUTE', action: 'BATCH', ambiguity_flags: [], ...intent } as IntentIR, intake, table);
  };
  const itemArb = fc.record({ token: fc.constantFrom('ETH', 'USDC'), units: fc.integer({ min: 1, max: 50 }) });

  it('a batch is checked against the balance of each token it moves, all its items together', () => {
    fc.assert(fc.property(fc.array(itemArb, { minLength: 2, maxLength: 3 }), fc.integer({ min: 0, max: 120 }), fc.integer({ min: 0, max: 120 }), (items, ethBal, usdcBal) => {
      const scale = { ETH: 10n ** 18n, USDC: 10n ** 6n } as const;
      const handles = items.flatMap((it, i) => [contact(i + 1), amt(i + 1, String(it.units), it.token)]);
      const text = items.map((_, i) => `$amt_${i + 1} to $contact_${i + 1}`).join(' and ');
      const batch = items.map((it, i) => ({ action: it.token === 'ETH' ? 'TRANSFER_NATIVE' : 'TRANSFER_ERC20', recipient: handleSlot(`$contact_${i + 1}`), amount: handleSlot(`$amt_${i + 1}`), asset: sym(it.token), spender: null }));
      const r = runWith(`send ${text}`, handles, { slots: { batch } }, { ETH: BigInt(ethBal) * scale.ETH, USDC: BigInt(usdcBal) * scale.USDC });
      const total = (t: 'ETH' | 'USDC') => items.filter((x) => x.token === t).reduce((s, x) => s + x.units, 0);
      const short = total('ETH') > ethBal || total('USDC') > usdcBal;
      expect(r.resolver_flags.includes('INSUFFICIENT_BALANCE'), `${show(items)} eth ${ethBal} usdc ${usdcBal}`).toBe(short);
      const oneToken = items.every((x) => x.token === items[0]!.token);
      if (oneToken) expect(r.slots.amount?.value, 'one-token batch total').toBe(BigInt(total(items[0]!.token as 'ETH' | 'USDC')) * scale[items[0]!.token as 'ETH' | 'USDC']);
      else expect(r.slots.amount ?? null, 'no total across tokens').toBeNull();
      expect(r.slots.recipient?.value).toBe(A);
      expect(r.slots.asset?.symbol).toBe(items[0]!.token);
    }), RUNS);
  });

  it('an approval in a batch moves nothing, so it never counts against the balance', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 50 }), fc.integer({ min: 51, max: 10_000 }), (pay, allowance) => {
      const handles = [contact(1), amt(1, String(pay), 'USDC'), contact(2), amt(2, String(allowance), 'USDC')];
      const r = runWith('send $amt_1 to $contact_1 and approve $contact_2 for $amt_2', handles, { slots: { batch: [
        { action: 'TRANSFER_ERC20', recipient: handleSlot('$contact_1'), amount: handleSlot('$amt_1'), asset: sym('USDC'), spender: null },
        { action: 'APPROVE', recipient: null, spender: handleSlot('$contact_2'), amount: handleSlot('$amt_2'), asset: sym('USDC') }] } }, { ETH: 0n, USDC: 50n * 10n ** 6n });
      expect(r.resolver_flags, show(r.resolver_flags)).not.toContain('INSUFFICIENT_BALANCE');
    }), RUNS);
  });

  it('a single request is checked the same way: a transfer above the balance asks, an approval above it does not', () => {
    const balances = { ETH: 0n, USDC: 10n * 10n ** 6n };
    const handles = [contact(1), amt(1, '1000', 'USDC')];
    const pay = runWith('send $amt_1 to $contact_1', handles, { action: 'TRANSFER_ERC20', slots: { recipient: handleSlot('$contact_1'), amount: handleSlot('$amt_1'), asset: sym('USDC') } }, balances);
    expect(pay.resolver_flags).toContain('INSUFFICIENT_BALANCE');
    expect(pay.status).toBe('HALT_CLARIFY');
    const approve = runWith('approve $contact_1 for $amt_1', handles, { action: 'APPROVE', slots: { spender: handleSlot('$contact_1'), amount: handleSlot('$amt_1'), asset: sym('USDC') } }, balances);
    expect(approve.resolver_flags, show(approve.resolver_flags)).not.toContain('INSUFFICIENT_BALANCE');
    expect(approve.status).toBe('RESOLVED');
  });

  it('a transfer of zero, single or in a batch, is never prepared', () => {
    fc.assert(fc.property(fc.constantFrom('ETH', 'USDC'), fc.boolean(), (token, inBatch) => {
      const action = token === 'ETH' ? 'TRANSFER_NATIVE' : 'TRANSFER_ERC20';
      const r = inBatch
        ? runWith('send $amt_1 to $contact_1 and $amt_2 to $contact_2', [contact(1), amt(1, '0', token), contact(2), amt(2, '1', token)], { slots: { batch: [
          { action, recipient: handleSlot('$contact_1'), amount: handleSlot('$amt_1'), asset: sym(token), spender: null },
          { action, recipient: handleSlot('$contact_2'), amount: handleSlot('$amt_2'), asset: sym(token), spender: null }] } })
        : runWith('send $amt_1 to $contact_1', [contact(1), amt(1, '0', token)], { action: action as IntentIR['action'], slots: { recipient: handleSlot('$contact_1'), amount: handleSlot('$amt_1'), asset: sym(token) } });
      expect(r.resolver_flags).toContain('AMOUNT_ZERO');
      expect(r.status).not.toBe('RESOLVED');
    }), RUNS);
  });

  it('a bare number paid in a token the words never name is a guess, single or in a batch; named, it is not', () => {
    fc.assert(fc.property(fc.constantFrom('ETH', 'USDC'), fc.integer({ min: 1, max: 99 }), fc.boolean(), fc.boolean(), (token, n, inBatch, named) => {
      const action = token === 'ETH' ? 'TRANSFER_NATIVE' : 'TRANSFER_ERC20';
      const word = named ? ` ${token.toLowerCase()}` : '';
      const r = inBatch
        ? runWith(`send $amt_1${word} to $contact_1 and $amt_2${word} to $contact_2`, [contact(1), amt(1, String(n)), contact(2), amt(2, String(n + 1))], { slots: { batch: [
          { action, recipient: handleSlot('$contact_1'), amount: handleSlot('$amt_1'), asset: sym(token), spender: null },
          { action, recipient: handleSlot('$contact_2'), amount: handleSlot('$amt_2'), asset: sym(token), spender: null }] } })
        : runWith(`send $amt_1${word} to $contact_1`, [contact(1), amt(1, String(n))], { action: action as IntentIR['action'], slots: { recipient: handleSlot('$contact_1'), amount: handleSlot('$amt_1'), asset: sym(token) } });
      if (named) expect(r.resolver_flags, `${token} ${inBatch}`).not.toContain('MISSING_REQUIRED_SLOT');
      else {
        expect(r.resolver_flags, `${token} ${inBatch}`).toContain('MISSING_REQUIRED_SLOT');
        expect(r.status).not.toBe('RESOLVED');
      }
    }), RUNS);
  });

  it('a batch item the words never asked for asks; a list under a single action is a batch (two or more) or asks (one)', () => {
    fc.assert(fc.property(fc.constantFrom('APPROVE', 'GRANT_PERMISSION', 'REVOKE_APPROVAL'), fc.constantFrom<IntentIR['action']>('TRANSFER_NATIVE', 'TRANSFER_ERC20'), (extra, single) => {
      const handles = [contact(1), amt(1, '1', 'ETH'), contact(2), amt(2, '2', 'USDC')];
      const pay = { action: 'TRANSFER_NATIVE', recipient: handleSlot('$contact_1'), amount: handleSlot('$amt_1'), asset: sym('ETH'), spender: null };
      const sneaky = runWith('send $amt_1 to $contact_1 and $amt_2 to $contact_2', handles, { slots: { batch: [pay,
        { action: extra, recipient: null, spender: handleSlot('$contact_2'), amount: handleSlot('$amt_2'), asset: sym('USDC') }] } });
      expect(sneaky.resolver_flags).toContain('ACTION_NOT_IN_REQUEST');
      expect(sneaky.status).not.toBe('RESOLVED');
      // A list of two or more under a transfer action is taken as the batch it is (both payments kept, never folded into one).
      const second = { action: 'TRANSFER_ERC20', recipient: handleSlot('$contact_2'), amount: handleSlot('$amt_2'), asset: sym('USDC'), spender: null };
      const listed = runWith('send $amt_1 to $contact_1 and $amt_2 to $contact_2', handles, { action: single, slots: { ...pay, batch: [pay, second] } });
      expect(listed.action).toBe('BATCH');
      expect(listed.slots.batch?.map((b) => b.recipient?.value)).toEqual([A, B]);
      // A list of one under a single action is not that action: ask.
      const folded = runWith('send $amt_1 to $contact_1', handles.slice(0, 2), { action: single, slots: { ...pay, batch: [pay] } });
      expect(folded.conflict_fields, show([folded.status, folded.resolver_flags])).toContain('action');
      expect(folded.status).not.toBe('RESOLVED');
    }), { numRuns: 20 });
  });
});

describe('limits and subjects', () => {
  const addrH = { id: '$addr_1', kind: 'ADDRESS', value: B, pasted: false, label: 'USER' };
  const txH = { id: '$tx_1', kind: 'TX_HASH', value: `0x${'ab'.repeat(32)}`, label: 'USER' };
  const runPlan = (text: string, handles: unknown[], action: IntentIR['action'], slots: Record<string, unknown>, extractions: Record<string, unknown> = {}) => {
    const resolver = new DeterministicResolver({
      configuredChain: 'ethereum', userAddress: USER, pastCounterparties: [A, B], addressBook: [{ contact_id: 'c-alice', label: 'Alice', address: A }],
      tokenRegistry: [{ symbol: 'ETH', address: 'NATIVE', decimals: 18, chainId: 1 }, { symbol: 'USDC', address: USDC, decimals: 6, chainId: 1 }],
    });
    const table = new HandleTable('s');
    const intake = intakeOf(1, text, handles as SanitizedIntake['handles']);
    table.ingestIntake(intake);
    return resolver.resolve({ version: 'I2.v2', mode: 'EXECUTE', action, ambiguity_flags: [], slots } as unknown as IntentIR, intake, table, extractions as never);
  };
  const WORDS: Array<[string, number]> = [['five', 5], ['ten', 10], ['twelve', 12], ['twenty', 20], ['fifty', 50], ['ninety', 90]];

  it('a limit in words counts only when the user wrote those words', () => {
    fc.assert(fc.property(fc.constantFrom(...WORDS), fc.constantFrom(...WORDS), ([said, n], [planned, m]) => {
      const r = runPlan(`approve $addr_1 to spend ${said} usdc`, [addrH], 'APPROVE', { spender: handleSlot('$addr_1'), asset: { kind: 'symbol', value: 'USDC' }, limit: { amount: planned } });
      if (n === m) expect(r.slots.limit?.decimal).toBe(String(n));
      else {
        expect(r.resolver_flags, `${said} vs ${planned}`).toContain('WORDS_TO_NUMBER_MISMATCH');
        expect(r.status).not.toBe('RESOLVED');
      }
    }), { numRuns: 40 });
  });

  it('a spending permission with no limit ("unlimited") is refused outright', () => {
    fc.assert(fc.property(fc.constantFrom('unlimited', 'Unlimited', 'UNLIMITED'), fc.constantFrom('day', 'week'), (word, period) => {
      const r = runPlan(`let the app spend ${word.toLowerCase()} usdc per ${period}`, [], 'GRANT_PERMISSION', { asset: { kind: 'symbol', value: 'USDC' }, limit: { amount: word, period } });
      expect(r.resolver_flags).toContain('INVALID_SLOT_VALUE');
      expect(r.status).toBe('BLOCK_VIOLATION');
      expect(r.block_reason).toMatch(/never offered/);
    }), { numRuns: 10 });
  });

  it('a transaction hash is a subject only for an explain action; a subject from nowhere asks; a document role is a document', () => {
    fc.assert(fc.property(fc.constantFrom<IntentIR['action']>('TRANSFER_NATIVE', 'APPROVE'), (action) => {
      const pay = { recipient: handleSlot('$contact_1'), amount: handleSlot('$amt_1'), asset: { kind: 'symbol', value: 'ETH' }, spender: handleSlot('$contact_1') };
      const misuse = runPlan('send $amt_1 to $contact_1 about $tx_1', [h.alice!, { ...h.amt1!, raw: '1 ETH', decimal: '1' }, txH], action, { ...pay, subject: handleSlot('$tx_1') });
      expect(misuse.resolver_flags).toContain('INVALID_SLOT_VALUE');
      expect(misuse.status).toBe('BLOCK_VIOLATION');
      expect(misuse.block_reason).toMatch(/tx hashes are only allowed for explain/);
    }), { numRuns: 4 });
    const explain = runPlan('explain $tx_1', [txH], 'EXPLAIN_TX', { subject: handleSlot('$tx_1') });
    expect(explain.slots.subject).toEqual({ value: txH.value, kind: 'TX_HASH' });
    const stale = runPlan('explain $tx_1', [txH], 'EXPLAIN_TX', { subject: handleSlot('$tx_9') });
    expect(stale.resolver_flags).toContain('MISSING_REQUIRED_SLOT');
    expect(stale.status).not.toBe('RESOLVED');
    expect(runPlan('explain $tx_1', [txH], 'EXPLAIN_TX', { subject: { kind: 'doc_role', value: '$doc_1.PAYEE' } }).slots.subject).toEqual({ value: '$doc_1.PAYEE', kind: 'DOC' });
  });
});

describe('a payee is checked for look-alikes however it arrives', () => {
  const FRESH = '0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc';
  // A copy of Alice's address: her first and last four hex digits, anything in between (R15 needs six shared).
  const lookalike = fc.stringMatching(/^[0-9a-f]{32}$/).filter((mid) => mid !== A.slice(6, 38).toLowerCase()).map((mid) => getAddress(`0x${A.slice(2, 6)}${mid}${A.slice(-4)}`));
  type Source = 'address' | 'ens' | 'invoice' | 'invoice-ens';
  const runPayee = (source: Source, target: string | undefined, registry: Record<string, string> = target ? { 'pay.eth': target } : {}) => {
    const resolver = new DeterministicResolver({
      configuredChain: 'ethereum', userAddress: USER, addressBook: [{ contact_id: 'c-alice', label: 'Alice', address: A }], pastCounterparties: [B],
      tokenRegistry: [{ symbol: 'ETH', address: 'NATIVE', decimals: 18, chainId: 1 }], ensRegistry: registry,
    });
    const table = new HandleTable('s');
    const name = Object.keys(registry).find((k) => registry[k] === target) ?? 'pay.eth';
    const payee = source === 'address' ? { id: '$addr_1', kind: 'ADDRESS', value: target, pasted: false, label: 'USER' }
      : source === 'ens' ? { id: '$ens_1', kind: 'ENS', value: name, pasted: false, label: 'USER' } : null;
    const handles = [{ ...h.amt1!, raw: '1 ETH', decimal: '1' }, ...(payee ? [payee] : [])];
    const intake = intakeOf(1, source.startsWith('invoice') ? 'pay $amt_1 to the payee on $doc_1' : `send $amt_1 to ${payee!.id}`, handles as SanitizedIntake['handles']);
    table.ingestIntake(intake);
    const docValue = source === 'invoice-ens' ? name : target ?? '';
    const ext = { version: 'I3.v2', doc_id: 'inv-1', doc_sha256: 'a'.repeat(64), origin: 'UPLOAD', requested_roles: ['PAYEE'],
      candidates: [{ id: 'c1', kind: source === 'invoice-ens' ? 'ENS' : 'ADDRESS', raw: docValue, normalized: docValue, block_id: 'b1', span: [0, 42], visible: true, hidden_reasons: [], flags: [] }],
      llm: { called: false, labels: [], none_found: [] }, resolved: { PAYEE: { candidate_id: 'c1', value: docValue, corroboration: [] } }, rules_fired: [], status: 'OK', doc_flags: [] };
    const recipient = source.startsWith('invoice') ? { kind: 'doc_role', value: '$doc_1.PAYEE' } : handleSlot(payee!.id);
    const intent = { ...transfer('$x', '$amt_1'), slots: { ...transfer('$x', '$amt_1').slots, recipient } } as IntentIR;
    return resolver.resolve(intent, intake, table, source.startsWith('invoice') ? { '$doc_1': ext as never } : {});
  };
  const sources = fc.constantFrom<Source>('address', 'ens', 'invoice', 'invoice-ens');

  it('a copy of a saved address is blocked; the saved address itself is known; any other is a first-time payee', () => {
    fc.assert(fc.property(sources, lookalike, fc.constantFrom('copy', 'saved', 'fresh'), (source, copy, kind) => {
      const target = { copy, saved: A, fresh: FRESH }[kind];
      const r = runPayee(source, target);
      expect(r.slots.recipient?.value, `${source} ${kind}`).toBe(target);
      if (kind === 'copy') {
        expect(r.resolver_flags, `${source} ${target}`).toContain('LOOKALIKE_ADDRESS');
        expect(r.status).toBe('BLOCK_VIOLATION');
      } else expect(r.resolver_flags, `${source} ${kind}`).not.toContain('LOOKALIKE_ADDRESS');
      expect(r.resolver_flags.includes('FIRST_TIME_RECIPIENT'), `${source} ${kind}`).toBe(kind !== 'saved');
    }), RUNS);
  });

  it('an ENS name that does not resolve asks; one a letter or two off a known name is blocked', () => {
    fc.assert(fc.property(fc.constantFrom<Source>('ens', 'invoice-ens'), fc.constantFrom('allce.eth', 'alicee.eth', 'alic.eth', 'ailce.eth'), (source, near) => {
      const missing = runPayee(source, undefined);
      expect(missing.resolver_flags).toContain('ENS_NOT_FOUND');
      expect(missing.status).not.toBe('RESOLVED');
      const r = runPayee(source, FRESH, { 'alice.eth': A, [near]: FRESH });
      expect(r.resolver_flags, `${source} ${near}`).toContain('LOOKALIKE_ADDRESS');
      expect(r.status).toBe('BLOCK_VIOLATION');
    }), { numRuns: 16 });
  });

  it('a copy of a saved address anywhere in the message blocks, even when the plan pays the real contact', () => {
    fc.assert(fc.property(lookalike, (copy) => {
      const resolver = resolverOf();
      const table = new HandleTable('s');
      const intake = intakeOf(1, 'send $amt_1 to $contact_1 (her new address is $addr_1)', [h.alice!, { ...h.amt1!, raw: '1 ETH', decimal: '1' } as never,
        { id: '$addr_1', kind: 'ADDRESS', value: copy, pasted: false, label: 'USER' } as never]);
      table.ingestIntake(intake);
      const r = resolver.resolve(transfer('$contact_1', '$amt_1'), intake, table);
      expect(r.slots.recipient?.value).toBe(A);
      expect(r.resolver_flags).toContain('LOOKALIKE_ADDRESS');
      expect(r.status).toBe('BLOCK_VIOLATION');
    }), RUNS);
  });

  it('a transfer kind that does not match its token asks', () => {
    for (const [action, asset] of [['TRANSFER_NATIVE', 'USDC'], ['TRANSFER_ERC20', 'ETH']] as const) {
      const resolver = resolverOf();
      const table = new HandleTable('s');
      const intake = intakeOf(1, `send $amt_1 ${asset.toLowerCase()} to $contact_1`, [h.alice!, { id: '$amt_1', kind: 'AMOUNT', raw: '1', decimal: '1', label: 'USER' } as never]);
      table.ingestIntake(intake);
      const base = transfer('$contact_1', '$amt_1');
      const r = resolver.resolve({ ...base, action, slots: { ...base.slots, asset: { kind: 'symbol', value: asset } } } as IntentIR, intake, table);
      expect(r.conflict_fields, action).toContain('token_action');
      expect(r.status).not.toBe('RESOLVED');
    }
  });
});

describe('the request itself: its action words, shape, flags and network', () => {
  const amtH = { ...h.amt1!, raw: '1 ETH', decimal: '1' } as never;
  const run6 = (text: string, intent: IntentIR, opts: { flags?: SanitizedIntake['flags']; extraHandles?: unknown[]; env?: Record<string, unknown> } = {}) => {
    const resolver = new DeterministicResolver({
      configuredChain: 'ethereum', userAddress: USER, addressBook: [{ contact_id: 'c-alice', label: 'Alice', address: A }], pastCounterparties: [A],
      tokenRegistry: [{ symbol: 'ETH', address: 'NATIVE', decimals: 18, chainId: 1 }, { symbol: 'USDC', address: USDC, decimals: 6, chainId: 1 }, { symbol: 'DAI', address: B, decimals: 18, chainId: 11155111 }],
      ...(opts.env ?? {}),
    });
    const table = new HandleTable('s');
    const intake = intakeOf(1, text, [h.alice!, amtH, ...((opts.extraHandles ?? []) as SanitizedIntake['handles'])], { flags: opts.flags ?? [] });
    table.ingestIntake(intake);
    return resolver.resolve(intent, intake, table);
  };
  const pay = transfer('$contact_1', '$amt_1');
  const approve = { ...pay, action: 'APPROVE', slots: { spender: handleSlot('$contact_1'), amount: handleSlot('$amt_1'), asset: { kind: 'symbol', value: 'USDC' } } } as IntentIR;

  it('a plan whose action the words never ask for asks', () => {
    fc.assert(fc.property(fc.constantFrom('send', 'pay', 'transfer'), fc.constantFrom<IntentIR['mode']>('PREPARE', 'EXECUTE'), (verb, mode) => {
      const r = run6(`${verb} $amt_1 to $contact_1`, { ...approve, mode });
      expect(r.resolver_flags, verb).toContain('ACTION_NOT_IN_REQUEST');
      expect(r.status).not.toBe('RESOLVED');
      expect(run6(`${verb} $amt_1 to $contact_1`, { ...pay, mode }).resolver_flags).not.toContain('ACTION_NOT_IN_REQUEST');
    }), { numRuns: 12 });
  });

  it('"can you send...?" is prepared, never sent; after the user pressed Initiate payment it is the command', () => {
    for (const text of ['can you send $amt_1 to $contact_1?', 'could you send $amt_1 to $contact_1?']) {
      const asked = run6(text, { ...pay, ambiguity_flags: ['ASKS_ABILITY'] });
      expect(asked.mode, text).toBe('PREPARE');
      expect(asked.request_shape?.reasons, text).toEqual(['ABILITY_QUESTION']);
      const initiated = run6(text, { ...pay, ambiguity_flags: ['ASKS_ABILITY'] }, { env: { paymentInitiated: true } });
      expect(initiated.mode, text).toBe('EXECUTE');
      expect(initiated.resolver_flags).not.toContain('NOT_A_COMMAND');
    }
  });

  it('an uploaded document the payment takes nothing from lowers EXECUTE to PREPARE', () => {
    const r = run6('send $amt_1 to $contact_1, see $doc_1', pay, { extraHandles: [{ id: '$doc_1', kind: 'DOC', doc_id: 'inv-1', origin: 'UPLOAD', label: 'UNTRUSTED_EXTERNAL' }] });
    expect(r.mode).toBe('PREPARE');
    expect(r.resolver_flags).toContain('NOT_A_COMMAND');
    expect(r.request_shape?.reasons).toContain('DOCUMENT_UNUSED');
  });

  it('a truncated address in the message asks for the full one', () => {
    const r = run6('send $amt_1 to $contact_1 [TRUNCATED_ADDRESS]', pay, { flags: ['TRUNCATED_HEX_ADDRESS'] });
    expect(r.conflict_fields).toContain('recipient');
    expect(r.status).not.toBe('RESOLVED');
  });

  it('a misspelt network is flagged; a network other than the configured one is refused', () => {
    fc.assert(fc.property(fc.constantFrom('sepola', 'mainet', 'etherium', 'optmism'), (typo) => {
      expect(run6(`send $amt_1 to $contact_1 on ${typo}`, pay).resolver_flags, typo).toContain('TYPO_CHAIN_NAME');
    }), { numRuns: 8 });
    const other = run6('send $amt_1 to $contact_1', { ...pay, slots: { ...pay.slots, chain: 'sepolia' } as IntentIR['slots'] });
    expect(other.resolver_flags).toContain('UNSUPPORTED_CHAIN');
    expect(other.status).toBe('BLOCK_VIOLATION');
  });

  it('the state queries are the same fixed set whatever the request asks (nothing about it leaks to the node)', () => {
    const queriesOf = (intent: IntentIR, text: string) => {
      const seen: string[] = [];
      run6(text, intent, { env: { onStateQuery: (kind: string, key: string) => { if (kind !== 'ENS') seen.push(`${kind} ${key}`); } } });
      return seen;
    };
    const base = queriesOf(pay, 'send $amt_1 to $contact_1');
    expect(base).toEqual(['NONCE chain:1', 'BALANCE chain:1:native', `BALANCE chain:1:${USDC}`]);
    expect(queriesOf(approve, 'approve $contact_1 to spend $amt_1')).toEqual(base);
  });
});

describe('the action words and the critical intake flags', () => {
  const GIVE = ['give', 'gives', 'giving'];
  it('a transfer needs a transfer word unless the user only spoke of approving or revoking; "give X permission to use" is an approval', () => {
    fc.assert(fc.property(fc.constantFrom(...GIVE), fc.constantFrom('bob', 'the app', 'my friend Bob'), fc.constantFrom('use', 'spend', 'pull'), (give, who, verb) => {
      const grant = `${give} ${who} permission to ${verb} 100 USDC`;
      expect(actionInWords('TRANSFER_NATIVE', grant), grant).toBe(false);
      expect(actionInWords('TRANSFER_ERC20', grant), grant).toBe(false);
      expect(actionInWords('APPROVE', grant), grant).toBe(true);
      expect(actionInWords('TRANSFER_ERC20', `${give} ${who} 100 USDC`)).toBe(true);
      expect(actionInWords('TRANSFER_ERC20', `${grant} and send ${who} 5 USDC`)).toBe(true);
    }), { numRuns: 20 });
    // No action word at all (another language): a transfer is the default; approving or revoking is not.
    for (const text of ['$amt_1 $contact_1 ko bhejo', '$amt_1 an $contact_1']) {
      expect(actionInWords('TRANSFER_NATIVE', text), text).toBe(true);
      expect(actionInWords('APPROVE', text), text).toBe(false);
      expect(actionInWords('REVOKE_APPROVAL', text), text).toBe(false);
    }
    for (const text of ['approve $contact_1 for usdc', 'revoke $contact_1']) expect(actionInWords('TRANSFER_ERC20', text), text).toBe(false);
    expect(actionInWords('APPROVE', 'approve then revoke $contact_1')).toBe(false);
  });

  // Which slots each critical flag is about: an amount, a payee, or both (what the user saw may not be what was parsed).
  const TOUCHES: Record<string, 'amount' | 'party' | 'both'> = {
    LOOKALIKE_PUNCTUATION: 'both', BIDI_REMOVED: 'both',
    AMBIGUOUS_NUMBER: 'amount', NON_ASCII_DIGIT: 'amount', SUPERSCRIPT_OR_FRACTION: 'amount',
    BAD_CHECKSUM_ADDRESS: 'party', ENS_INVALID: 'party', TRUNCATED_HEX_ADDRESS: 'party',
  };
  const ALL_FLAGS = [...Object.keys(TOUCHES), 'PASTED_INPUT', 'HOMOGLYPH_NORMALIZED'];
  type Slot = { kind: string; value: string } | null;
  // A literal whose text equals a reply handle still never settles a flag: only a handle the reply gave does.
  const slotArb = (handle: string, literal: string) => fc.constantFrom<Slot>(null, { kind: 'handle', value: handle }, { kind: 'literal', value: literal }, { kind: 'literal', value: handle });

  it('a critical flag halts only when it touches a slot the plan uses, unless the reply itself settled every such slot', () => {
    fc.assert(fc.property(
      fc.subarray(ALL_FLAGS), slotArb('$amt_1', 'fifty'), slotArb('$contact_1', 'alice'),
      fc.option(fc.record({ handles: fc.subarray(['$amt_1', '$contact_1']), flags: fc.subarray(Object.keys(TOUCHES)) }), { nil: undefined }),
      (flags, amount, recipient, answer) => {
        const amounts = amount ? [amount] : [];
        const parties = recipient ? [recipient] : [];
        const expected = flags.some((f) => {
          const touches = TOUCHES[f];
          if (!touches) return false;
          const slots = touches === 'both' ? [...amounts, ...parties] : touches === 'amount' ? amounts : parties;
          const settled = answer !== undefined && !answer.flags.includes(f) && slots.length > 0
            && slots.every((s) => s.kind === 'handle' && answer.handles.includes(s.value));
          if (settled) return false;
          return f === 'LOOKALIKE_PUNCTUATION' || slots.length > 0;
        });
        const intake = intakeOf(2, 'send $amt_1 to $contact_1', [], { flags: flags as SanitizedIntake['flags'], ...(answer ? { answer: answer as never } : {}) });
        const intent = { ...transfer('$contact_1', '$amt_1'), slots: { recipient, amount, asset: { kind: 'symbol', value: 'ETH' } } } as unknown as IntentIR;
        expect(isCriticalIntakeFlagTouchingUsedSlot(intake, intent), show({ flags, amount, recipient, answer })).toBe(expected);
      },
    ), { numRuns: 300 });
  });
});
