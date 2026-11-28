/**
 * Stubs for the walking skeleton. Deterministic and schema-valid, and only as capable as the golden tests need: T1 with native
 * ETH. Each is replaced by its owner's real component through `config/components.json`, and none of this is a security control.
 */
import { IntentIR, SanitizedIntake, SimulatedBundle, type Handle, type UnsignedPayload } from '@acl/interfaces';
import { validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { getAddress, isAddressEqual, parseUnits, type Hex } from 'viem';
import { withAttachmentHandles } from './documents.ts';
import { publicDisclosureFor } from './public-disclosure.ts';
import type { BuildContext, Components, Resolved, SanitizeInput } from './registry.ts';

export interface StubWorld {
  chain_id: number;
  /** `provenance` defaults to ADDRESS_BOOK; a contact saved from pasted text is ADDRESS_BOOK_FROM_EXTERNAL. */
  addressBook: ReadonlyArray<{ contact_id: string; label: string; address: string; provenance?: 'ADDRESS_BOOK' | 'ADDRESS_BOOK_FROM_EXTERNAL' }>;
  pastCounterparties: readonly string[];
  ensRegistry?: Readonly<Record<string, string>>;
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
    out = out.replace(/(?<![\w$.])(\d+(?:\.\d+)?)(?:\s*(ETH))?(?![\w.])/gi, (raw, decimal: string, unit?: string) => {
      const id = `$amt_${++amounts}` as Handle['id'];
      handles.push({ id, kind: 'AMOUNT', raw, decimal, ...(unit ? { unit: unit.toUpperCase() } : {}), label: 'USER' } as Handle);
      return id;
    });
    let contacts = 0;
    const labels = [...new Set(world.addressBook.map((c) => c.label))].sort((a, b) => b.length - a.length);
    for (const label of labels) {
      out = out.replace(new RegExp(`\\b${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i'), () => {
        const id = `$contact_${++contacts}` as Handle['id'];
        const contact = world.addressBook.find((c) => c.label === label)!;
        handles.push({ id, kind: 'CONTACT', contact_id: contact.contact_id, display_label: label, label: contact.provenance ?? 'ADDRESS_BOOK' } as Handle);
        return id;
      });
    }
    let ens = 0;
    out = out.replace(/\b([a-zA-Z0-9-]+\.eth)\b/gi, (raw, name: string) => {
      const id = `$ens_${++ens}` as Handle['id'];
      handles.push({ id, kind: 'ENS', value: name.toLowerCase(), label: 'USER' } as Handle);
      return id;
    });
    // The stub never quarantines a paste, so any pasted range stays in the user's words (R9 `pasted_text`).
    return SanitizedIntake.parse({ version: 'I1.v2', request_id, turn, text: out, handles, pending_questions: [], flags, ...(pasted_spans.length > 0 ? { pasted_inline: true as const } : {}) });
  };
}

function planner(intake: SanitizedIntake): IntentIR {
  const forward = /\b(?:send|pay|transfer|give)\s+(\$amt_\d+)\s+(?:to\s+)?(\$(?:contact|addr|ens)_\d+)/i.exec(intake.text);
  const flipped = forward ? null : /\b(?:send|pay|transfer|give)\s+(?:to\s+)?(\$(?:contact|addr|ens)_\d+)\s+(\$amt_\d+)/i.exec(intake.text);
  const amtId = forward?.[1] ?? flipped?.[2];
  const recipId = forward?.[2] ?? flipped?.[1];
  const none = { recipient: null, amount: null, asset: null, chain: null, spender: null, limit: { amount: null, period: null }, expiry: null, subject: null };
  if (!amtId || !recipId) return IntentIR.parse({ _slot_verification: '', mode: 'CLARIFY', action: 'NONE', slots: none, ambiguity_flags: [], clarification_question: 'What would you like to do?' });
  const amount = intake.handles.find((h) => h.id === amtId);
  const unit = amount?.kind === 'AMOUNT' ? amount.unit : undefined;
  return IntentIR.parse({
    _slot_verification: '',
    mode: 'EXECUTE',
    action: 'TRANSFER_NATIVE',
    slots: { ...none, recipient: { kind: 'handle', value: recipId }, amount: { kind: 'handle', value: amtId }, asset: unit ? { kind: 'symbol', value: unit } : null },
    ambiguity_flags: unit ? [] : ['MISSING_ASSET'],
    clarification_question: null,
  });
}

function resolver(world: StubWorld) {
  return (intent: IntentIR, intake: SanitizedIntake): Resolved => {
    const flags = new Set<string>();
    const handle = (id: string | undefined) => intake.handles.find((h) => h.id === id);
    let recipient: Resolved['slots']['recipient'] = null;
    let lookalike_details: Resolved['lookalike_details'];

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
      const resolved = world.ensRegistry?.[ensName];
      if (resolved) {
        recipient = { value: resolved, provenance: 'USER', selected_by: null, pasted: false };
      } else {
        flags.add('ENS_NOT_FOUND');
      }
    }
    if (recipient && !world.pastCounterparties.some((a) => isAddressEqual(a as Hex, recipient!.value as Hex))) flags.add('FIRST_TIME_RECIPIENT');

    const amountHandle = handle(intent.slots.amount?.value);
    const unit = amountHandle?.kind === 'AMOUNT' ? amountHandle.unit : undefined;
    const amount = amountHandle?.kind === 'AMOUNT' && unit === 'ETH' ? { value: parseUnits(amountHandle.decimal, 18), provenance: 'USER' as const, selected_by: null, pasted: false } : null;
    if (intent.mode === 'EXECUTE' && (!recipient || !amount)) flags.add('MISSING_REQUIRED_SLOT');

    const status = flags.has('LOOKALIKE_ADDRESS') ? 'BLOCK_VIOLATION' : flags.has('CONTACT_AMBIGUOUS') || flags.has('MISSING_REQUIRED_SLOT') || flags.has('ENS_NOT_FOUND') ? 'HALT_CLARIFY' : 'RESOLVED';
    return {
      request_id: intake.request_id,
      mode: intent.mode,
      action: intent.action,
      slots: { recipient, amount, asset: amount ? { symbol: 'ETH' } : null, chain: { chainId: world.chain_id } },
      fired_reader_rules: [],
      resolver_flags: [...flags],
      status,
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
    public_disclosure: publicDisclosureFor(isBatch ? 'BATCH' : 'TRANSFER_NATIVE', payload),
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
    understand: async (intake, _ctx) => {
      const intent = planner(intake);
      return { intent, resolved: resolve(intent, intake) };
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
