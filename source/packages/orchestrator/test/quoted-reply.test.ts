/**
 * R13's question names where the payee came from: an address quoted from a reply in this chat (the UI's Quote) is "the
 * quoted message", a real pasted or attached document stays "the document". The wording is the only difference.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseEther } from 'viem';
import { ANVIL_CONFIG } from '@acl/config';
import { ADDR, type IntentIR } from '@acl/interfaces';
import { Sanitizer } from '@acl/sanitizer';
import { AuditLog, Orchestrator, createReal, createRegistry, createStubs, limitsFromNetwork, tokenRegistryFromNetwork, type Components, type Settings } from '../src/index.ts';
import type { DocumentStage } from '../src/documents.ts';

const SLOTS = { recipient: null, amount: null, asset: null, chain: null, spender: null, limit: null, expiry: null, subject: null, batch: null };
const dirs: string[] = [];
const closers: Array<() => void> = [];
afterEach(() => {
  for (const c of closers.splice(0)) c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'quoted-reply-'));
  dirs.push(dir);
  const from = ADDR.user;
  const settings: Settings = { from, chain_id: ANVIL_CONFIG.chainId, limits: limitsFromNetwork(ANVIL_CONFIG), path: 'PER_ACTION', act_mode: false, within_delegation_scope: null };
  const stubs = createStubs({ chain_id: ANVIL_CONFIG.chainId, addressBook: [], pastCounterparties: [] });
  const real = createReal({
    sanitizer: new Sanitizer({ knownAddresses: [from] }),
    resolverEnv: { addressBook: [], userAddresses: [from], userAddress: from, pastCounterparties: [], tokenRegistry: tokenRegistryFromNetwork(ANVIL_CONFIG) },
    configuredChain: ANVIL_CONFIG.networkId,
    knownContracts: [],
    getTransaction: async () => null,
  });
  // The reader found one address in the $doc with no pay-to wording (P2_PAYEE_UNLABELLED), and the planner paid it.
  const understand: Components['understand'] = async (intake) => {
    const intent: IntentIR = { version: 'I2.v2', mode: 'EXECUTE', action: 'TRANSFER_NATIVE', slots: SLOTS, ambiguity_flags: [], clarification_question: null };
    const slot = { selected_by: null, pasted: false };
    return {
      intent,
      resolved: {
        request_id: intake.request_id, mode: 'EXECUTE', action: 'TRANSFER_NATIVE',
        slots: { recipient: { value: ADDR.alice, provenance: 'UNTRUSTED_EXTERNAL', ...slot }, amount: { value: parseEther('0.001'), provenance: 'USER', ...slot }, asset: { symbol: 'ETH', decimals: 18 }, chain: { chainId: ANVIL_CONFIG.chainId } },
        fired_reader_rules: ['P2_PAYEE_UNLABELLED'], resolver_flags: [], status: 'RESOLVED',
      },
    };
  };
  // Each pasted block comes back as a document of its own; what is in it does not matter here.
  const documents: DocumentStage = async ({ quarantine }) => ({
    blocked: null,
    docs: quarantine.map((q, i) => ({ handle_id: q.handle_id, candidates: [], doc: { doc_id: `doc-${i}`, sha256: '0'.repeat(64), origin: 'PASTED', doc_flags: [], blocks: [] } as never })),
  });
  const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'ab'.repeat(32) });
  closers.push(() => log.close());
  const config = { sanitizer: 'real', understand: 'stub', assertions: 'stub', builder: 'stub', verifier: 'stub', postVerify: 'stub' };
  const orchestrator = new Orchestrator({ registry: createRegistry(config, { ...stubs, understand }, real), log, settings, documents });
  let n = 0;
  const submit = (segments: Array<{ text: string; pasted: boolean }>) =>
    orchestrator.submit({ request_id: `q-${++n}`, turn: n, text: segments.map((s) => s.text).join(''), segments });
  return { submit };
}

const INVOICE = 'Invoice 1042\nAcme Ltd\n0x70997970C51812dc3A010C7d01b50e0d17dc79C8\nThank you for your business\n';

describe('R13 wording', () => {
  it('says "the quoted message" for an address quoted from a reply in this chat', async () => {
    const h = setup();
    const s = await h.submit([{ text: '> Sent to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8\n', pasted: true }, { text: 'send 0.001 ETH there', pasted: false }]);
    expect(s.quoted_reply).toBe(true);
    expect(s.verdict?.clarification_question).toMatch(/^The quoted message does not say this address is the one to pay/);
    expect(s.verdict?.reason).toContain('The quoted message does not say');
  });

  it('still says "the document" for a pasted document', async () => {
    const h = setup();
    const s = await h.submit([{ text: INVOICE, pasted: true }, { text: 'pay this', pasted: false }]);
    expect(s.quoted_reply).toBeUndefined();
    expect(s.verdict?.clarification_question).toMatch(/^The document does not say this address is the one to pay/);
  });

  it('says "the document" when a quote comes with other pasted text', async () => {
    const h = setup();
    const s = await h.submit([{ text: '> Sent to Bob\n', pasted: true }, { text: 'pay this ', pasted: false }, { text: INVOICE, pasted: true }]);
    expect(s.quoted_reply).toBeUndefined();
    expect(s.verdict?.clarification_question).toMatch(/^The document does not say/);
  });
});
