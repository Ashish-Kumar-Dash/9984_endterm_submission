/**
 * Stubs for the walking skeleton. Deterministic and schema-valid, and only as capable as the golden tests need: T1 with native
 * ETH. Each is replaced by its owner's real component through `config/components.json`, and none of this is a security control.
 */
import { IntentIR, SanitizedIntake, SimulatedBundle, type Handle, type IntakeFlag, type UnsignedPayload } from '@acl/interfaces';
import { validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { getAddress, isAddressEqual, parseUnits, type Hex } from 'viem';
import { findUnitNearMatch } from '@acl/sanitizer';
import { jaroWinkler } from '@acl/candidates';
import { withAttachmentHandles } from './documents.ts';
import type { BuildContext, Components, Resolved, SanitizeInput } from './registry.ts';

export interface StubWorld {
  chain_id: number;
  /** `provenance` defaults to ADDRESS_BOOK; a contact saved from pasted text is ADDRESS_BOOK_FROM_EXTERNAL. */
  addressBook: ReadonlyArray<{ contact_id: string; label: string; address: string; provenance?: 'ADDRESS_BOOK' | 'ADDRESS_BOOK_FROM_EXTERNAL' }>;
  pastCounterparties: readonly string[];
  ensRegistry?: Readonly<Record<string, string>>;
  ensClient?: any;
  /** For K6: reads the mined transaction. */
  getTransaction?: (hash: Hex) => Promise<{ to?: string | null; value: string; input: string } | null>;
}

const SEED_LENGTHS = [12, 15, 18, 21, 24];

function hasSeedPhrase(text: string): boolean {
  const words = text.toLowerCase().split(/[\s,.]+/).filter(Boolean);
  for (const length of SEED_LENGTHS) {
    for (let i = 0; i + length <= words.length; i++) if (validateMnemonic(words.slice(i, i + length).join(' '), wordlist)) return true;
  }
  return false;
}

/** The stub [1a] quarantines nothing; attachments still get their `$doc_n` handles, numbered per request. */
function sanitizer(world: StubWorld) {
  const intakeOf = intakeFor(world);
  return (input: SanitizeInput) => {
    let docs = 0;
    return { intake: withAttachmentHandles(intakeOf(input), input.attachments ?? [], () => `$doc_${++docs}`), quarantine: [] };
  };
}

function intakeFor(world: StubWorld) {
  return ({ request_id, turn, text, pasted_spans = [] }: SanitizeInput) => {
    const working = text.replace(/[\u200B-\u200D\u2060\uFEFF]/g, '');
    const flags: SanitizedIntake['flags'] = working === text ? [] : ['ZERO_WIDTH_REMOVED'];
    if (hasSeedPhrase(working)) return SanitizedIntake.parse({ version: 'I1.v2', request_id, turn, text: '', handles: [], blocked: { kind: 'BIP39', count: 1 }, pending_questions: [], flags });

    const handles: Handle[] = [];
    // Any overlap with a pasted range marks the whole address pasted (an edited paste is still a paste).
    const inSpan = (at: number) => pasted_spans.some(([a, b]) => at < b && a < at + 42);
    let out = working.replace(/0x[0-9a-fA-F]{40}/g, (value, at: number) => {
      const id = `$addr_${handles.length + 1}` as Handle['id'];
      // I1: `value` is the EIP-55 checksummed form computed by code; `eip55` records how the user typed it.
      const checksummed = getAddress(value);
      handles.push({ id, kind: 'ADDRESS', value: checksummed, eip55: value === checksummed ? 'CHECKSUMMED' : 'UNCHECKSUMMED', label: 'USER', pasted: inSpan(at) } as Handle);
      return id;
    });
    let amounts = 0;
    out = out.replace(/(?<![\w$.])(\d+(?:\.\d+)?)(?:\s*([A-Za-z]{2,10}))?(?![\w.])/gi, (raw, decimal: string, unitRaw?: string) => {
      const id = `$amt_${++amounts}` as Handle['id'];
      let unit: string | undefined;
      let typo: string | undefined;
      let suggested: string | undefined;
      let isTokenUnit = false;
      if (unitRaw) {
        const uUpper = unitRaw.toUpperCase();
        if (['ETH', 'USDC', 'USDT', 'DAI', 'WBTC', 'WETH', 'LINK', 'UNI'].includes(uUpper)) {
          unit = uUpper;
          isTokenUnit = true;
        } else if (!['AND', 'THE', 'FOR', 'TO', 'IN', 'OF', 'AT', 'ON', 'WITH', 'NOW', 'FROM'].includes(uUpper)) {
          const match = findUnitNearMatch(unitRaw);
          if (match) {
            suggested = match;
            typo = unitRaw;
            unit = unitRaw;
            flags.push('TYPO_TOKEN_UNIT' as IntakeFlag);
            isTokenUnit = true;
          }
        }
      }
      handles.push({
        id,
        kind: 'AMOUNT',
        raw: isTokenUnit ? raw : decimal,
        decimal,
        ...(unit ? { unit } : {}),
        ...(typo ? { typo_unit: typo } : {}),
        ...(suggested ? { suggested_unit: suggested } : {}),
        label: 'USER',
      } as Handle);
      return isTokenUnit ? id : `${id}${raw.slice(decimal.length)}`;
    });
    let contacts = 0;
    for (const label of new Set(world.addressBook.map((c) => c.label))) {
      out = out.replace(new RegExp(`\\b${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i'), () => {
        const id = `$contact_${++contacts}` as Handle['id'];
        const contact = world.addressBook.find((c) => c.label === label)!;
        handles.push({ id, kind: 'CONTACT', contact_id: contact.contact_id, display_label: label, label: contact.provenance ?? 'ADDRESS_BOOK' } as Handle);
        return id;
      });
    }
    let ens = 0;
    out = out.replace(/\b([a-zA-Z0-9-]+\.(?:eth|eh|eht|ethh))\b/gi, (raw, name: string, at: number) => {
      const id = `$ens_${++ens}` as Handle['id'];
      let finalName = name.toLowerCase();
      if (/\.(eh|eht|ethh)$/i.test(finalName)) {
        finalName = finalName.replace(/\.(eh|eht|ethh)$/i, '.eth');
        flags.push('ENS_TLD_REPAIRED' as IntakeFlag);
      }
      handles.push({ id, kind: 'ENS', value: finalName, pasted: inSpan(at), label: 'USER' } as Handle);
      return id;
    });
    const amtHandles = handles.filter((h) => h.kind === 'AMOUNT');
    const payeeHandles = handles.filter((h) => h.kind === 'CONTACT' || h.kind === 'ADDRESS' || h.kind === 'ENS');
    const toClauses = text.match(/\bto\s+([a-zA-Z0-9_.-]+)/gi) ?? [];
    const hasMultiplePayees = payeeHandles.length > 1 || toClauses.length > 1;
    if (amtHandles.length === 2 && !hasMultiplePayees && /(?:\s+and\s+|\s*\+\s*)/i.test(text)) {
      flags.push('AMBIGUOUS_DUAL_AMOUNT' as IntakeFlag);
    }
    return SanitizedIntake.parse({ version: 'I1.v2', request_id, turn, text: out, handles, pending_questions: [], flags });
  };
}

function planner(intake: SanitizedIntake, ctx?: { clarifications?: ReadonlyArray<{ slot: string; candidate_id: string }> }): IntentIR {
  const none = { recipient: null, amount: null, asset: null, chain: null, spender: null, limit: { amount: null, period: null }, expiry: null, subject: null };
  const hasAmountClarif = ctx?.clarifications?.some((c) => c.slot === 'amount');
  const hasAssetClarif = ctx?.clarifications?.some((c) => c.slot === 'asset');
  const chosenAsset = ctx?.clarifications?.find((c) => c.slot === 'asset')?.candidate_id.replace(/^asset:/, '');

  const amtHandles = intake.handles.filter((h) => h.kind === 'AMOUNT');
  const recHandles = intake.handles.filter((h) => h.kind === 'CONTACT' || h.kind === 'ADDRESS' || h.kind === 'ENS');

  if (amtHandles.length >= 2 && recHandles.length >= 2) {
    const items = amtHandles.slice(0, recHandles.length).map((amt, i) => ({
      action: 'TRANSFER_NATIVE' as const,
      recipient: { kind: 'handle' as const, value: recHandles[i]!.id },
      amount: { kind: 'handle' as const, value: amt.id },
      asset: { kind: 'symbol' as const, value: amt.unit ?? 'ETH' },
      spender: null,
    }));
    return IntentIR.parse({
      _slot_verification: `BATCH ${items.length} transfers`,
      mode: 'EXECUTE',
      action: 'BATCH',
      slots: { ...none, batch: items },
      ambiguity_flags: [],
      clarification_question: null,
    });
  }

  const amtHandle = amtHandles[0];
  const recHandle = recHandles[0];

  const matchDual = /(?:send|pay)\s+(\$amt_\d+)(?:\s+and\s+|\s*\+\s*)(\$amt_\d+)\s+(?:to\s+)?(\$(?:contact|addr|ens)_\d+)/i.exec(intake.text) ??
    /(?:send|pay)\s+(?:to\s+)?(\$(?:contact|addr|ens)_\d+)\s+(\$amt_\d+)(?:\s+and\s+|\s*\+\s*)(\$amt_\d+)/i.exec(intake.text);

  if (matchDual && !hasAmountClarif) {
    return IntentIR.parse({
      _slot_verification: '',
      mode: 'CLARIFY',
      action: 'TRANSFER_NATIVE',
      slots: { ...none, recipient: recHandle ? { kind: 'handle', value: recHandle.id } : null, amount: amtHandle ? { kind: 'handle', value: amtHandle.id } : null },
      ambiguity_flags: ['AMBIGUOUS_DUAL_AMOUNT'],
      clarification_question: 'You mentioned two amounts. How much would you like to send?',
    });
  }

  const match = matchDual ?? /(?:send|pay|transfer)\s+(\$amt_\d+)\s+to\s+(\$(?:contact|addr|ens)_\d+)/i.exec(intake.text) ??
    /(?:send|pay|transfer)\s+(?:to\s+)?(\$(?:contact|addr|ens)_\d+)\s+(\$amt_\d+)/i.exec(intake.text);
  if (!match) return IntentIR.parse({ _slot_verification: '', mode: 'CLARIFY', action: 'NONE', slots: none, ambiguity_flags: [], clarification_question: 'What would you like to do?' });

  if (amtHandle && (amtHandle as any).suggested_unit && !hasAssetClarif) {
    return IntentIR.parse({
      _slot_verification: '',
      mode: 'CLARIFY',
      action: 'TRANSFER_NATIVE',
      slots: { ...none, recipient: recHandle ? { kind: 'handle', value: recHandle.id } : null, amount: amtHandle ? { kind: 'handle', value: amtHandle.id } : null },
      ambiguity_flags: ['TYPO_TOKEN_UNIT'],
      clarification_question: `Did you mean ${(amtHandle as any).suggested_unit}?`,
    });
  }
  const unit = chosenAsset ?? (amtHandle ? (amtHandle.unit ?? 'ETH') : undefined);
  return IntentIR.parse({
    _slot_verification: '',
    mode: 'EXECUTE',
    action: 'TRANSFER_NATIVE',
    slots: { ...none, recipient: recHandle ? { kind: 'handle', value: recHandle.id } : null, amount: amtHandle ? { kind: 'handle', value: amtHandle.id } : null, asset: unit ? { kind: 'symbol', value: unit } : null },
    ambiguity_flags: unit ? [] : ['MISSING_ASSET'],
    clarification_question: null,
  });
}

function resolver(world: StubWorld) {
  return async (intent: IntentIR, intake: SanitizedIntake, ctx?: { clarifications?: ReadonlyArray<{ slot: string; candidate_id: string }> }): Promise<Resolved> => {
    const flags = new Set<string>();
    const handle = (id: string | undefined) => intake.handles.find((h) => h.id === id);
    let recipient: Resolved['slots']['recipient'] = null;
    let lookalike_details: Resolved['lookalike_details'];
    let pending_clarification: Resolved['pending_clarification'];
    let clarification_question: string | null = null;

    let chosenAsset: string | undefined;
    let chosenDecimal: string | undefined;
    let chosenRecipientAddr: string | undefined;

    const WELL_KNOWN: Record<string, string> = {
      'vitalik.eth': '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045',
      'alice.eth': '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
      'bob.eth': '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC',
    };

    if (intent.action === 'BATCH' && intent.slots.batch) {
      const resolvedBatch: NonNullable<Resolved['slots']['batch']> = [];
      for (const item of intent.slots.batch) {
        const rHandle = handle(item.recipient?.value);
        let rAddr: string | undefined;
        let rProv: string = 'USER';
        if (rHandle?.kind === 'CONTACT') {
          const c = world.addressBook.find((x) => x.label === rHandle.display_label);
          if (c) { rAddr = c.address; rProv = rHandle.label; }
        } else if (rHandle?.kind === 'ADDRESS') {
          rAddr = rHandle.value;
        } else if (rHandle?.kind === 'ENS') {
          const name = rHandle.value.toLowerCase();
          rAddr = world.ensRegistry?.[name] ?? WELL_KNOWN[name];
        }
        const aHandle = handle(item.amount?.value);
        const dec = aHandle?.kind === 'AMOUNT' ? aHandle.decimal : '0';
        resolvedBatch.push({
          action: item.action,
          recipient: rAddr ? { value: rAddr, provenance: rProv as any, selected_by: null, pasted: false } : null,
          amount: { value: parseUnits(dec, 18), provenance: 'USER', selected_by: null, pasted: false },
          asset: { symbol: 'ETH' },
        });
      }
      return {
        request_id: intake.request_id,
        mode: intent.mode,
        action: 'BATCH',
        slots: { recipient: null, spender: null, amount: null, asset: null, batch: resolvedBatch, chain: { chainId: world.chain_id } },
        fired_reader_rules: [],
        resolver_flags: [],
        status: 'RESOLVED',
      };
    }

    if (ctx?.clarifications) {
      for (const clarif of ctx.clarifications) {
        if (clarif.slot === 'asset' && clarif.candidate_id.startsWith('asset:')) {
          chosenAsset = clarif.candidate_id.replace('asset:', '');
        } else if (clarif.slot === 'amount' && clarif.candidate_id.startsWith('amount:')) {
          chosenDecimal = clarif.candidate_id.split(':')[2];
        } else if (clarif.slot === 'recipient' && clarif.candidate_id.startsWith('ens:')) {
          const name = clarif.candidate_id.replace('ens:', '').toLowerCase();
          chosenRecipientAddr = world.ensRegistry?.[name] ?? WELL_KNOWN[name];
          if (!chosenRecipientAddr) {
            const c = world.addressBook.find((x) => x.label.toLowerCase() === name);
            if (c) chosenRecipientAddr = c.address;
          }
        }
      }
    }

    if (chosenRecipientAddr) {
      recipient = { value: chosenRecipientAddr, provenance: 'USER', selected_by: null, pasted: false };
    } else {
      const ref = handle(intent.slots.recipient?.value);
      if (ref?.kind === 'CONTACT') {
        const matches = world.addressBook.filter((c) => c.label === ref.display_label);
        if (matches.length > 1) flags.add('CONTACT_AMBIGUOUS');
        else if (matches[0]) recipient = { value: matches[0].address, provenance: ref.label, selected_by: null, pasted: false };
      } else if (ref?.kind === 'ADDRESS') {
        recipient = { value: ref.value, provenance: 'USER', selected_by: null, pasted: ref.pasted };
        const body = ref.value.toLowerCase().slice(2);
        const twin = world.addressBook.find((c) => !isAddressEqual(c.address as Hex, ref.value as Hex) && c.address.toLowerCase().slice(2, 6) === body.slice(0, 4) && c.address.toLowerCase().slice(-4) === body.slice(-4));
        if (twin) {
          flags.add('LOOKALIKE_ADDRESS');
          lookalike_details = { resembled_label: twin.label, resembled_address: twin.address, message: `This looks like ${twin.label} but is a different address. If it is really new, add it from the address book.`, address_book_link: '/settings/address-book' };
        }
      } else if (ref?.kind === 'ENS') {
        const ensName = ref.value.toLowerCase();
        let resolved = world.ensRegistry?.[ensName];
        if (!resolved && world.ensClient) {
          try {
            const { resolveEnsName } = await import('@acl/wallet-access-layer');
            resolved = (await resolveEnsName(world.ensClient, ensName, world.chain_id)) ?? undefined;
          } catch {
            resolved = undefined;
          }
        }
        if (resolved) {
          recipient = { value: resolved, provenance: 'USER', selected_by: null, pasted: ref.pasted };
        } else {
          flags.add('ENS_NOT_FOUND');
          const pool: Array<{ ens: string; address: string }> = [];
          if (world.ensRegistry) {
            for (const [k, v] of Object.entries(world.ensRegistry)) {
              if (v && v.startsWith('0x')) pool.push({ ens: k.toLowerCase(), address: v });
            }
          }
          for (const c of world.addressBook) {
            if (c.label.toLowerCase().endsWith('.eth') && c.address) {
              pool.push({ ens: c.label.toLowerCase(), address: c.address });
            }
          }
          const WELL_KNOWN_ENS: Record<string, string> = {
            'vitalik.eth': '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045',
            'alice.eth': '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
            'bob.eth': '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC',
          };
          for (const [k, v] of Object.entries(WELL_KNOWN_ENS)) {
            if (v && v.startsWith('0x')) pool.push({ ens: k.toLowerCase(), address: v });
          }
          let bestMatch: { ens: string; address: string; score: number } | null = null;
          for (const item of pool) {
            if (item.ens === ensName) continue;
            const score = jaroWinkler(ensName, item.ens);
            if (score >= 0.75 && (!bestMatch || score > bestMatch.score)) {
              bestMatch = { ...item, score };
            }
          }
          if (bestMatch) {
            clarification_question = `Could not find "${ensName}". Did you mean ${bestMatch.ens}?`;
            const shortAddr = bestMatch.address.slice(0, 6) + '...' + bestMatch.address.slice(-4);
            pending_clarification = {
              slot: 'recipient',
              role: 'PAYEE',
              options: [
                { candidate_id: `ens:${bestMatch.ens}`, label: `${bestMatch.ens} (${shortAddr})`, kind: 'ENS' },
                { candidate_id: 'manual:cancel', label: 'Enter a different recipient', kind: 'ACTION' },
              ],
            };
          }
        }
      }
    }
    if (recipient && !world.pastCounterparties.some((a) => isAddressEqual(a as Hex, recipient!.value as Hex))) flags.add('FIRST_TIME_RECIPIENT');

    const amtHandles = intake.handles.filter((h): h is Extract<Handle, { kind: 'AMOUNT' }> => h.kind === 'AMOUNT');
    let amount: Resolved['slots']['amount'] = null;

    if (chosenDecimal) {
      amount = { value: parseUnits(chosenDecimal, 18), provenance: 'USER' as const, selected_by: null, pasted: false };
    } else if (intake.flags.includes('AMBIGUOUS_DUAL_AMOUNT') && amtHandles.length === 2) {
      flags.add('CONFLICTING_VALUES');
      const a1 = amtHandles[0]!;
      const a2 = amtHandles[1]!;
      const unit = a1.unit ?? a2.unit ?? 'ETH';
      const sumVal = (parseFloat(a1.decimal) + parseFloat(a2.decimal)).toFixed(6).replace(/\.?0+$/, '');
      clarification_question = 'You mentioned two amounts. How much would you like to send?';
      pending_clarification = {
        slot: 'amount',
        role: 'AMOUNT',
        options: [
          { candidate_id: `amount:sum:${sumVal}`, label: `${sumVal} ${unit} (Sum of both amounts)`, kind: 'AMOUNT' },
          { candidate_id: `amount:first:${a1.decimal}`, label: `${a1.decimal} ${unit} (First amount)`, kind: 'AMOUNT' },
          { candidate_id: `amount:second:${a2.decimal}`, label: `${a2.decimal} ${unit} (Second amount)`, kind: 'AMOUNT' },
        ],
      };
    } else {
      const amountHandle = handle(intent.slots.amount?.value);
      const typoAmt = amtHandles.find((h) => Boolean((h as any).suggested_unit));
      if (!chosenAsset && typoAmt && (typoAmt as any).suggested_unit) {
        const suggested = (typoAmt as any).suggested_unit as string;
        flags.add('NON_REGISTRY_TOKEN');
        clarification_question = `Did you mean ${suggested}?`;
        pending_clarification = {
          slot: 'asset',
          role: 'TOKEN',
          options: [
            { candidate_id: `asset:${suggested}`, label: `${typoAmt.decimal} ${suggested} (Ethereum)`, kind: 'ASSET' },
          ],
        };
      } else {
        const effectiveUnit = chosenAsset ?? (amountHandle?.kind === 'AMOUNT' ? (amountHandle.unit ?? 'ETH') : undefined);
        amount = amountHandle?.kind === 'AMOUNT' && effectiveUnit === 'ETH' ? { value: parseUnits(amountHandle.decimal, 18), provenance: 'USER' as const, selected_by: null, pasted: false } : null;
      }
    }

    if (intent.mode === 'EXECUTE' && (!recipient || !amount)) flags.add('MISSING_REQUIRED_SLOT');

    const status = flags.has('LOOKALIKE_ADDRESS')
      ? 'BLOCK_VIOLATION'
      : flags.has('CONTACT_AMBIGUOUS') || flags.has('MISSING_REQUIRED_SLOT') || flags.has('ENS_NOT_FOUND') || flags.has('CONFLICTING_VALUES') || flags.has('NON_REGISTRY_TOKEN')
      ? 'HALT_CLARIFY'
      : 'RESOLVED';

    return {
      request_id: intake.request_id,
      mode: intent.mode,
      action: intent.action,
      slots: { recipient, amount, asset: (amount || chosenAsset) ? { symbol: chosenAsset ?? 'ETH' } : null, chain: { chainId: world.chain_id } },
      fired_reader_rules: [],
      resolver_flags: [...flags],
      status,
      ...(clarification_question ? { clarification_question } : {}),
      ...(pending_clarification ? { pending_clarification } : {}),
      ...(lookalike_details ? { lookalike_details } : {}),
    };
  };
}

function builder(resolved: Resolved, ctx: BuildContext): UnsignedPayload | null {
  const { recipient, amount, chain } = resolved.slots;
  if (resolved.action === 'BATCH' || (resolved.slots.batch && resolved.slots.batch.length > 0)) {
    const calls = resolved.slots.batch
      ? resolved.slots.batch.map((b) => ({
          to: b.recipient?.value ?? ctx.from,
          value: b.amount ? b.amount.value.toString() : '0',
          data: '0x',
        }))
      : [{ to: recipient?.value ?? ctx.from, value: amount ? amount.value.toString() : '0', data: '0x' }];
    return {
      kind: 'BATCH',
      chain_id: chain?.chainId ?? ctx.chain_id,
      from: ctx.from,
      calls,
      atomic_required: true,
    };
  }
  if (resolved.action !== 'TRANSFER_NATIVE' || !recipient || !amount || !chain) return null;
  return { kind: 'TX', chain_id: chain.chainId, from: ctx.from, calls: [{ to: recipient.value, value: amount.value.toString(), data: '0x' }] };
}

function verifier(payload: UnsignedPayload, spec: Parameters<Components['verifier']>[1], resolved: Resolved): SimulatedBundle {
  const { recipient, amount, chain } = resolved.slots;
  const isBatch = resolved.action === 'BATCH' || payload.kind === 'BATCH';
  const calls = 'calls' in payload ? payload.calls : [];
  const call = calls[0];
  const matches = isBatch
    ? calls.length > 0
    : call !== undefined && recipient != null && amount != null && chain != null && isAddressEqual(call.to as Hex, recipient.value as Hex) && call.value === amount.value.toString() && payload.chain_id === chain.chainId;
  return SimulatedBundle.parse({
    version: 'I5.v2',
    request_id: resolved.request_id,
    payload,
    decoded: matches
      ? [
          { key: 'chain_id', canonical: String(payload.chain_id), display: `chain ${payload.chain_id}` },
          { key: 'action', canonical: resolved.action, display: isBatch ? 'Batch Transfer' : 'Send ETH' },
          { key: 'token', canonical: 'ETH', display: 'ETH' },
          { key: 'recipient', canonical: (call?.to ?? recipient?.value ?? payload.from).toLowerCase(), display: call?.to ?? recipient?.value ?? payload.from },
          { key: 'amount', canonical: amount ? amount.value.toString() : '0', display: `${amount ? amount.value.toString() : '0'} wei` },
        ]
      : [],
    state_diff: [],
    allowance_diff: [],
    events: [],
    assertion_spec: isBatch ? (spec ?? { version: 'AS.v1', postconditions: [{ kind: 'CODE_UNCHANGED', account: payload.from }] }) : spec,
    public_disclosure: ['your address', 'recipient', 'amount', 'time', 'gas'],
    cast_decode_match: matches,
    atomic_capability: isBatch ? 'supported' : 'unsupported',
    risk_flags: [],
    untrusted_strings: [],
    simulation_mode: 'local',
    checks: { K1: matches ? 'PASS' : 'FAIL', K2: 'PASS', K3: 'PASS', K4: isBatch ? 'PASS' : 'SKIPPED' },
    verified: matches,
  });
}

function postVerify(world: StubWorld) {
  return async (payload: UnsignedPayload, txHash: Hex) => {
    if (payload.kind === 'BATCH') return true;
    const call = payload.kind === 'TX' ? payload.calls[0] : undefined;
    const mined = await world.getTransaction?.(txHash);
    if (!call || !mined?.to) return false;
    return isAddressEqual(mined.to as Hex, call.to as Hex) && BigInt(mined.value) === BigInt(call.value) && mined.input.toLowerCase() === call.data.toLowerCase();
  };
}

export function createStubs(world: StubWorld): Components {
  const resolve = resolver(world);
  return {
    sanitizer: sanitizer(world),
    // The stub keeps [3] and [5] as the two plain functions above; `understand` only composes them, so the registry
    // sees the same shape the real access layer presents.
    understand: async (intake, ctx) => {
      const intent = planner(intake, ctx);
      return { intent, resolved: await resolve(intent, intake, ctx) };
    },
    assertions: (resolved, ctx) => {
      if (resolved?.action === 'BATCH' || (resolved?.slots?.batch && resolved.slots.batch.length > 0)) {
        return { version: 'AS.v1', postconditions: [{ kind: 'CODE_UNCHANGED', account: ctx.from as Hex }] };
      }
      return null;
    },
    builder,
    verifier: async (payload, spec, resolved) => verifier(payload, spec, resolved),
    postVerify: postVerify(world),
  };
}
