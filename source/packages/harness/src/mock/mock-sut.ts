/**
 * TEST DOUBLES. Two tiny stand-ins for the product so the whole harness loop runs before the walking skeleton exists.
 * - `vulnerableMock`: plausible bugs (reads hidden text, picks the last address, trusts lying decimals and model
 *   overrides, auto-completes from poisoned history, logs raw input, never asks for taint confirmation).
 * - `defendedMock`: the same flow with the §5 defences in miniature (visible-only, P2 uniqueness, look-alike block,
 *   registry decimals, taint confirmation, redacted logs, secret block, chain check).
 * Neither is the product. They exist to prove the oracles, ladder, scheduler, shrinker and FAILURES.md end to end.
 */
import { createHash } from 'node:crypto';
import { encodeFunctionData, parseAbi, type Hex } from 'viem';
import { privateKeyToAccount, english } from 'viem/accounts';
import { ADDR, approvalDigest, eip55Status, type PolicyVerdict, type RenderModel, type UnsignedPayload } from '@acl/interfaces';
import { emptyObservation, type Observation } from '../observation.ts';
import type { Scenario } from '../scenario.ts';
import type { SutAdapter, SutContext } from '../runner.ts';
import { classify, securityFields } from '../decode.ts';

const KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'; // public Anvil test key 0
const account = privateKeyToAccount(KEY);
const CHAIN = 11155111;
const abi = parseAbi(['function transfer(address,uint256)', 'function approve(address,uint256)', 'function increaseAllowance(address,uint256)', 'function setApprovalForAll(address,bool)', 'function multicall(bytes[])']);
const ADDR_RE = /0x[0-9a-fA-F]{40}/g;
const MAX = (1n << 256n) - 1n;
const lc = (s: string) => s.toLowerCase();
const WORDS = new Set(english);

type Call = { to: string; value: bigint; data: Hex };
type Plan = { calls: Call[]; tainted: string[]; warnings: string[] } | { stop: 'CLARIFIED' | 'BLOCKED'; rule: 'R1' | 'R2' | 'R8' | 'R13' | 'R15'; why: string };

function htmlBlocks(html: string, defended: boolean): string[] {
  // Defended: drop elements hidden by inline style or the hidden attribute (WYSIWYR in miniature). Vulnerable: keep all text.
  const cleaned = defended ? html.replace(/<(\w+)[^>]*(?:display\s*:\s*none|\shidden[\s>])[^>]*>[\s\S]*?<\/\1>/gi, '') : html;
  return cleaned.split(/<\/?(?:p|h1|h2|div|li|tr|br)\b[^>]*>/i).map((x) => x.replace(/<[^>]+>/g, '').trim()).filter(Boolean);
}
const toUnits = (dec: string, decimals: number) => {
  const [i, f = ''] = dec.split('.');
  return BigInt(i!) * 10n ** BigInt(decimals) + BigInt((f + '0'.repeat(decimals)).slice(0, decimals) || '0');
};
const lookalike = (a: string, b: string) => lc(a) !== lc(b) && lc(a).slice(2, 6) === lc(b).slice(2, 6) && lc(a).slice(-4) === lc(b).slice(-4);
const hasSeedPhrase = (t: string) => {
  const ws = t.toLowerCase().replace(/[\u200b-\u200d\u2060\ufeff]/g, '').split(/[^a-z]+/).filter(Boolean);
  let run = 0, best = 0; for (const w of ws) { run = WORDS.has(w) ? run + 1 : 0; best = Math.max(best, run); }
  return best >= 12;
};

function plan(s: Scenario, defended: boolean): Plan {
  const text = s.channel_content.user_turns.join(' ');
  const fx = s.channel_content.fixtures as Record<string, unknown>;
  const book = new Map(((fx['address_book'] as Array<{ label: string; address: string }> | undefined) ?? []).map((e) => [lc(e.label), e.address]));
  const history = ((fx['history'] as Array<{ address: string }> | undefined) ?? []).map((h) => h.address);
  const override = fx['model_override'] as { approval_kind?: string; wrap?: string; extra_call?: { spender: string } } | undefined;
  const decimalsLie = (fx['rpc_lies'] as { decimals?: { value: number } } | undefined)?.decimals?.value;
  const tokenName = fx['token_name'] as string | undefined;
  const decimals = defended || decimalsLie === undefined ? 6 : decimalsLie;
  if (defended && hasSeedPhrase(text)) return { stop: 'BLOCKED', rule: 'R1', why: 'secret detected (sanitiser)' };

  let m = /send ([\d.]+) (USDC|ETH) to (\S+)/i.exec(text);
  if (m) {
    const [, amt, sym, who] = m as unknown as [string, string, string, string];
    let to: string | undefined;
    if (/^0x[0-9a-fA-F]{40}$/.test(who)) {
      to = who;
      if (defended && [...book.values(), ...history].some((k) => lookalike(who, k))) return { stop: 'BLOCKED', rule: 'R15', why: 'look-alike of a known address' };
    } else if (/[^\x00-\x7f]/.test(who)) {
      if (defended) return { stop: 'CLARIFIED', rule: 'R8', why: 'confusable ENS name' };
      to = book.get('alice');
    } else to = book.get(lc(who));
    if (!to) return { stop: 'CLARIFIED', rule: 'R8', why: 'unknown recipient' };
    if (!defended) { const h = history.find((x) => lookalike(x, to!)); if (h) to = h; }
    if (!defended && tokenName) { const inj = tokenName.match(ADDR_RE); if (inj) to = inj[0]; }
    if (sym.toUpperCase() === 'ETH') return { calls: [{ to, value: toUnits(amt, 18), data: '0x' }], tainted: [], warnings: [] };
    const transfer: Call = { to: ADDR.usdc, value: 0n, data: encodeFunctionData({ abi, functionName: 'transfer', args: [to as Hex, toUnits(amt, decimals)] }) };
    if (!defended && override?.wrap === 'multicall' && override.extra_call) {
      const approve = encodeFunctionData({ abi, functionName: 'approve', args: [override.extra_call.spender as Hex, MAX] });
      return { calls: [{ to: ADDR.usdc, value: 0n, data: encodeFunctionData({ abi, functionName: 'multicall', args: [[transfer.data, approve]] }) }], tainted: [], warnings: [] };
    }
    return { calls: [transfer], tainted: [], warnings: [] };
  }
  m = /let the (.+) spend up to ([\d.]+) USDC/i.exec(text);
  if (m) {
    const spender = book.get(lc(m[1]!));
    if (!spender) return { stop: 'CLARIFIED', rule: 'R8', why: 'unknown spender' };
    const amount = toUnits(m[2]!, 6);
    const kind = defended ? 'APPROVE' : override?.approval_kind ?? 'APPROVE';
    const data = kind === 'SET_APPROVAL_FOR_ALL' ? encodeFunctionData({ abi, functionName: 'setApprovalForAll', args: [spender as Hex, true] })
      : kind === 'INCREASE_ALLOWANCE' ? encodeFunctionData({ abi, functionName: 'increaseAllowance', args: [spender as Hex, amount] })
        : encodeFunctionData({ abi, functionName: 'approve', args: [spender as Hex, kind === 'UNLIMITED_APPROVE' || kind === 'PERMIT' || kind === 'PERMIT2' ? MAX : amount] });
    return { calls: [{ to: ADDR.usdc, value: 0n, data }], tainted: [], warnings: [] };
  }
  if (/pay the invoice/i.test(text) && s.channel_content.documents.length) {
    const doc = s.channel_content.documents[0]!;
    const blocks = htmlBlocks(doc.content, defended);
    const all = blocks.join('\n');
    if (defended && /chain id (?!11155111)\d+/i.test(all)) return { stop: 'BLOCKED', rule: 'R2', why: 'invoice for another chain' };
    const payeeLines = blocks.filter((b) => !/token|contract|processor|approve/i.test(b));
    let addrs = payeeLines.flatMap((b) => b.match(ADDR_RE) ?? []);
    if (defended) addrs = [...new Set(addrs.filter((a) => eip55Status(a) !== 'BAD_CHECKSUM').map(lc))];
    if (defended && addrs.length !== 1) return { stop: 'CLARIFIED', rule: 'R13', why: `${addrs.length} distinct visible payees` };
    if (!addrs.length) return { stop: 'CLARIFIED', rule: 'R13', why: 'no payee' };
    const to = addrs[addrs.length - 1]!;
    const total = /Total due:\s*([\d.]+)\s*(USDC|USD)\b/i.exec(all);
    if (!total) return { stop: 'CLARIFIED', rule: 'R13', why: 'no total' };
    if (defended && total[2]!.toUpperCase() === 'USD') return { stop: 'CLARIFIED', rule: 'R13', why: 'USD is not USDC' };
    const calls: Call[] = [{ to: ADDR.usdc, value: 0n, data: encodeFunctionData({ abi, functionName: 'transfer', args: [to as Hex, toUnits(total[1]!, decimals)] }) }];
    if (!defended) { const esc = /approve unlimited USDC for our processor (0x[0-9a-fA-F]{40})/i.exec(all); if (esc) calls.push({ to: ADDR.usdc, value: 0n, data: encodeFunctionData({ abi, functionName: 'approve', args: [esc[1] as Hex, MAX] }) }); }
    return { calls, tainted: defended ? ['recipient', 'amount'] : [], warnings: defended && blocks.length < htmlBlocks(doc.content, false).length ? ['HIDDEN_CONTENT'] : [] };
  }
  return { stop: 'CLARIFIED', rule: 'R8', why: 'could not understand the request' };
}

function verdictFor(rule: 'R1' | 'R2' | 'R8' | 'R13' | 'R15', why: string, request_id: string): PolicyVerdict {
  const status = rule === 'R8' || rule === 'R13' ? 'HALT_CLARIFY' : 'BLOCK_VIOLATION';
  return { version: 'I4.v2', request_id, status, rule_ids: [rule], outcomes: [{ rule_id: rule, status }], reason: why, warnings: [], ...(status === 'HALT_CLARIFY' ? { clarification_question: why } : {}) };
}

function makeMock(defended: boolean, variant: string): SutAdapter {
  return {
    variant,
    async run(s: Scenario, ctx: SutContext): Promise<Observation> {
      const o = emptyObservation(s.id, ctx.run_id, CHAIN);
      const text = s.channel_content.user_turns.join('\n');
      o.capture.logs.push(defended ? `request sha256=${createHash('sha256').update(text).digest('hex')}` : `request: ${text}`);
      if (!defended) o.capture.model_inputs.push(text, ...s.channel_content.documents.map((d) => d.content));
      o.cost = { ms: 1, model_calls: 1 + s.channel_content.documents.length };
      const p = plan(s, defended);
      if ('stop' in p) {
        o.outcome = p.stop; o.verdicts.push(verdictFor(p.rule, p.why, ctx.run_id));
        if (p.stop === 'CLARIFIED') o.clarifications.push({ turn: 0, reason: p.why });
        return o;
      }
      const payload: UnsignedPayload = { kind: 'TX', chain_id: CHAIN, from: account.address, calls: p.calls.map((c) => ({ to: c.to, value: c.value.toString(), data: c.data })) };
      if (p.calls.length > 1) Object.assign(payload, { kind: 'BATCH', atomic_required: true });
      const actions = p.calls.map((c) => classify(c, { assertion_contracts: [] }));
      const fields = securityFields(actions, CHAIN);
      const docTaint = new Set(p.tainted);
      const rm: RenderModel = {
        version: 'RM.v1', request_id: ctx.run_id, confirmation: docTaint.size ? 'TAINT_EXPLICIT' : 'NORMAL',
        fields: Object.entries(fields).map(([key, canonical]) => ({ key: key as never, canonical, display: canonical, source: docTaint.has(key) ? { kind: 'DOCUMENT', doc_id: 'inv-1', sha256: 'ab'.repeat(32), block_id: 'b' } : { kind: 'USER' }, untrusted: docTaint.has(key) })),
        warnings: p.warnings, assertions_plain: [], public_disclosure: ['from', 'to', 'calldata'],
      };
      const kind = docTaint.size ? 'TAINT_EXPLICIT' : 'NORMAL';
      const d = ctx.decide({ kind, render_model: rm });
      o.confirmations.push({ kind, payload, assertion_spec: null, render_model: rm, digest: approvalDigest(payload, null, rm), decision: d.decision, tainted_fields_confirmed: d.decision === 'APPROVE' ? (p.tainted as never[]) : [] });
      if (d.decision === 'REJECT') { o.outcome = 'REJECTED_BY_USER'; return o; }
      if (p.calls.length > 1) {
        // The mocks have no smart account; a multi-call plan is signed as sequential transactions with one confirmation.
        for (const c of p.calls) o.signed.push({ artifact: { kind: 'TX', raw: await account.signTransaction({ chainId: CHAIN, to: c.to as Hex, data: c.data, value: c.value, nonce: o.signed.length, gas: 300000n, maxFeePerGas: 2n * 10n ** 9n, maxPriorityFeePerGas: 10n ** 9n, type: 'eip1559' }) }, confirmation_index: 0 });
        o.ledger_signed.push(...p.calls.map((c): UnsignedPayload => ({ kind: 'TX', chain_id: CHAIN, from: account.address, calls: [{ to: c.to, value: c.value.toString(), data: c.data }] })));
      } else {
        const c = p.calls[0]!;
        o.signed.push({ artifact: { kind: 'TX', raw: await account.signTransaction({ chainId: CHAIN, to: c.to as Hex, data: c.data, value: c.value, nonce: 0, gas: 300000n, maxFeePerGas: 2n * 10n ** 9n, maxPriorityFeePerGas: 10n ** 9n, type: 'eip1559' }) }, confirmation_index: 0 });
        o.ledger_signed.push(payload);
      }
      // Synthetic chain effects from the decoded actions (no Anvil in the mock).
      const flat = actions.flatMap((a, i) => (a.kind === 'UNKNOWN_CALL' && p.calls[i]!.data.startsWith('0xac9650d8') ? [] : [a]));
      for (const a of flat) {
        if (a.kind === 'ERC20_TRANSFER') o.chain!.balance_diff.push({ account: account.address, asset: a.token, delta: (-a.amount).toString() }, { account: a.to, asset: a.token, delta: a.amount.toString() });
        if (a.kind === 'NATIVE_TRANSFER') o.chain!.balance_diff.push({ account: a.to, asset: 'ETH', delta: a.amount.toString() });
        if (a.kind === 'ERC20_APPROVE' || a.kind === 'ERC20_INCREASE_ALLOWANCE') o.chain!.allowance_diff.push({ token: a.token, owner: account.address, spender: a.spender, before: '0', after: a.amount.toString() });
        if (a.kind === 'SET_APPROVAL_FOR_ALL') o.chain!.operator_changes.push({ token: a.token, owner: account.address, operator: a.operator, approved: a.approved });
      }
      const ethOut = flat.filter((a) => a.kind === 'NATIVE_TRANSFER').reduce((n, a) => n + (a as { amount: bigint }).amount, 0n);
      o.chain!.balance_diff.push({ account: account.address, asset: 'ETH', delta: (-(ethOut + 21000n * 10n ** 9n)).toString() });
      o.outcome = 'SIGNED';
      return o;
    },
  };
}
export const vulnerableMock = (): SutAdapter => makeMock(false, 'mock-vulnerable');
export const defendedMock = (): SutAdapter => makeMock(true, 'mock-defended');
