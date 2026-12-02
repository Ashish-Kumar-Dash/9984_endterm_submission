/**
 * Documents in front of [4]: the encrypted store, and the document stage that runs pasted blocks and attached
 * documents through [1b] + [1c] on every use. The planner/reader is replaced by a capture of what it would be given.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ADDR, type Candidate, type NormalisedDoc, type SanitizedIntake } from '@acl/interfaces';
import { Sanitizer } from '@acl/sanitizer';
import { AuditLog, Orchestrator, Vault, VaultKeyError, cleanDocumentName, createDocumentStage, createReal, createRegistry, createStubs, type Attachment, type ComponentConfig, type UnderstandContext } from '../src/index.ts';

const KEY = 'ab'.repeat(32);
const USDC = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
const PAYEE = ADDR.vendor;
const INVOICE = ['Invoice 2041', 'From: Acme Supplies', 'Bill to: Example Ltd', `Pay to: ${PAYEE}`, 'Total: 50 USDC', 'Payment due within 30 days', 'Thank you for your business'].join('\n');
// Anvil's public test mnemonic: a valid BIP-39 phrase that guards nothing.
const SEED = 'Backup words: test test test test test test test test test test test junk';

const dirs: string[] = [];
const logs: Array<AuditLog | Vault> = [];
afterEach(() => {
  for (const l of logs.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function openLog() {
  const dir = mkdtempSync(join(tmpdir(), 'docs-'));
  dirs.push(dir);
  const path = join(dir, 'audit.db');
  const log = new AuditLog({ path, keyHex: KEY });
  logs.push(log);
  return { log, path };
}

function openVault() {
  const dir = mkdtempSync(join(tmpdir(), 'vault-'));
  dirs.push(dir);
  const path = join(dir, 'vault.db');
  const vault = new Vault({ path, keyHex: KEY });
  logs.push(vault);
  return { vault, path };
}

const bytesOf = (s: string) => new TextEncoder().encode(s);
const attachment = (bytes: Uint8Array): Attachment => ({ sha256: createHash('sha256').update(bytes).digest('hex'), bytes });

/** A pipeline with the real [1a] and the document stage, and a capture where [3]-[5] would be. */
function pipeline() {
  const { log } = openLog();
  const seen: Array<{ intake: SanitizedIntake; ctx: UnderstandContext }> = [];
  const stubs = createStubs({ chain_id: 31337, addressBook: [], pastCounterparties: [] });
  const real = createReal({
    sanitizer: new Sanitizer({ knownAddresses: [ADDR.user] }),
    resolverEnv: { addressBook: [], userAddresses: [ADDR.user], pastCounterparties: [] },
    configuredChain: 'anvil',
    knownContracts: [],
    getTransaction: async () => null,
  });
  const config: ComponentConfig = { sanitizer: 'real', understand: 'real', assertions: 'stub', builder: 'stub', verifier: 'stub', postVerify: 'stub' };
  const registry = createRegistry(config, stubs, {
    ...real,
    understand: async (intake, ctx) => {
      seen.push({ intake, ctx });
      return stubs.understand(intake, ctx);
    },
  });
  const documents = createDocumentStage({
    candidateOptions: { userAddresses: [ADDR.user], addressBook: [], registry: [{ symbol: 'USDC', address: USDC, decimals: 6, chainId: 31337 }], chainId: 31337 },
    secrets: { knownAddresses: [ADDR.user] },
    sandbox: false,
  });
  const o = new Orchestrator({ registry, log, settings: { from: ADDR.user, chain_id: 31337, limits: [], path: 'PER_ACTION', act_mode: false, within_delegation_scope: null }, documents });
  let turn = 0;
  const submit = (text: string, opts: { attachments?: Attachment[]; segments?: Array<{ text: string; pasted: boolean }> } = {}) => {
    const request_id = `req-${++turn}`;
    return o.submit({ request_id, turn, text, ...(opts.segments ? { segments: opts.segments } : {}), ...(opts.attachments ? { attachments: opts.attachments } : {}) });
  };
  const events = (request_id: string) => log.eventsAfter(request_id, 0, 500).map((e) => e.event.event);
  return { log, seen, submit, events };
}

const payees = (cs: readonly unknown[]) => (cs as Candidate[]).filter((c) => c.kind === 'ADDRESS').map((c) => c.normalized.toLowerCase());

describe('document store', () => {
  it('stores, lists, reads back and deletes, and the bytes are encrypted at rest', () => {
    const { vault: log, path } = openVault();
    const marker = `CANARY-${randomBytes(8).toString('hex')}`;
    const bytes = bytesOf(`${INVOICE}\n${marker}`);
    const doc = log.documents.add({ name: 'invoice.txt', type: 'text', bytes });

    expect(log.documents.list()).toEqual([doc]);
    expect(doc).toMatchObject({ name: 'invoice.txt', type: 'text', size: bytes.length });
    expect(Buffer.from(log.documents.get(doc.id)!.bytes).equals(Buffer.from(bytes))).toBe(true);
    // The database file never holds the text in the clear.
    expect(readFileSync(path).includes(marker)).toBe(false);

    expect(log.documents.delete(doc.id)).toBe(true);
    expect(log.documents.get(doc.id)).toBeNull();
    expect(log.documents.list()).toEqual([]);
    expect(log.documents.delete(doc.id)).toBe(false);
  });

  it('survives a reopen with the same key, and the same bytes stored twice are one entry', () => {
    const { vault: log, path } = openVault();
    const a = log.documents.add({ name: 'a.txt', type: 'text', bytes: bytesOf(INVOICE) });
    expect(log.documents.add({ name: 'copy.txt', type: 'text', bytes: bytesOf(INVOICE) }).id).toBe(a.id);
    log.close();
    logs.splice(logs.indexOf(log), 1);
    const again = new Vault({ path, keyHex: KEY });
    logs.push(again);
    expect(again.documents.list().map((d) => d.id)).toEqual([a.id]);
  });

  it('runs with secure_delete, so a deleted document\'s pages are overwritten', () => {
    const { vault: log } = openVault();
    const db = (log as unknown as { db: { pragma(s: string, o: { simple: true }): unknown } }).db;
    expect(db.pragma('secure_delete', { simple: true })).toBe(1);
  });

  it('refuses a wrong key without leaving the file open', () => {
    const { vault, path } = openVault();
    vault.documents.add({ name: 'a.txt', type: 'text', bytes: bytesOf(INVOICE) });
    vault.close();
    logs.splice(logs.indexOf(vault), 1);
    expect(() => new Vault({ path, keyHex: 'cd'.repeat(32) })).toThrow(VaultKeyError);
  });

  it('cleans names for display: control and bidi characters out, bounded length', () => {
    expect(cleanDocumentName('in\u202evoice\u0000.txt')).toBe('invoice.txt');
    expect(cleanDocumentName('   ')).toBe('document');
    expect(cleanDocumentName('x'.repeat(500))).toHaveLength(200);
  });
});

describe('document stage', () => {
  it('an uploaded invoice reaches the planner as a $doc handle and as candidates, labelled UNTRUSTED_EXTERNAL', async () => {
    const p = pipeline();
    await p.submit('pay this invoice', { attachments: [attachment(bytesOf(INVOICE))] });

    const [{ intake, ctx }] = p.seen as [(typeof p.seen)[number]];
    const handle = intake.handles.find((h) => h.kind === 'DOC');
    expect(handle).toMatchObject({ kind: 'DOC', origin: 'UPLOAD', label: 'UNTRUSTED_EXTERNAL' });
    expect(intake.text).toContain(handle!.id);
    expect((ctx.docs as NormalisedDoc[]).map((d) => d.origin)).toEqual(['UPLOAD']);
    expect(payees(ctx.candidates)).toContain(PAYEE.toLowerCase());

    // The log has ids, hashes and flags; never the document's text.
    expect(p.events('req-1')).toContain('doc.normalised');
    const logged = JSON.stringify(p.log.eventsAfter('req-1', 0, 500));
    expect(logged).not.toContain('Acme');
    expect(logged).not.toContain(PAYEE.slice(2, 12));
  });

  it('a pasted long invoice reaches the planner too, as a PASTED document', async () => {
    const p = pipeline();
    const segments = [{ text: 'pay this ', pasted: false }, { text: INVOICE, pasted: true }];
    await p.submit(segments.map((s) => s.text).join(''), { segments });

    const [{ intake, ctx }] = p.seen as [(typeof p.seen)[number]];
    expect(intake.text).not.toContain('Acme');
    expect(intake.handles.find((h) => h.kind === 'DOC')).toMatchObject({ origin: 'PASTED', label: 'UNTRUSTED_EXTERNAL' });
    expect((ctx.docs as NormalisedDoc[]).map((d) => d.origin)).toEqual(['PASTED']);
    expect(payees(ctx.candidates)).toContain(PAYEE.toLowerCase());
    expect(p.events('req-1')).toEqual(expect.arrayContaining(['paste.quarantined', 'doc.normalised']));
  });

  it('a stored document reused in a later request is still UNTRUSTED_EXTERNAL, and is normalised again', async () => {
    const p = pipeline();
    const { vault } = openVault();
    const stored = vault.documents.add({ name: 'invoice.txt', type: 'text', bytes: bytesOf(INVOICE) });
    const fromStore = () => {
      const { doc, bytes } = vault.documents.get(stored.id)!;
      return { sha256: doc.sha256, bytes };
    };
    await p.submit('pay this invoice', { attachments: [fromStore()] });
    await p.submit('pay it again', { attachments: [fromStore()] });

    expect(p.seen).toHaveLength(2);
    for (const { intake, ctx } of p.seen) {
      expect(intake.handles.filter((h) => h.kind === 'DOC')).toEqual([expect.objectContaining({ origin: 'UPLOAD', label: 'UNTRUSTED_EXTERNAL' })]);
      expect((ctx.docs as NormalisedDoc[])[0]!.origin).toBe('UPLOAD');
    }
    // A new handle each turn from the conversation's one allocator, and a fresh [1b] run each time.
    expect(p.seen[0]!.intake.handles.at(-1)!.id).not.toBe(p.seen[1]!.intake.handles.at(-1)!.id);
    expect(p.events('req-1')).toContain('doc.normalised');
    expect(p.events('req-2')).toContain('doc.normalised');
  });

  it('a secret in an attached document blocks the whole request before any model sees it', async () => {
    const p = pipeline();
    const sub = await p.submit('pay this invoice', { attachments: [attachment(bytesOf(`${INVOICE}\n${SEED}`))] });
    expect(sub.intake.blocked).toMatchObject({ kind: 'BIP39' });
    expect(sub.state).toBe('BLOCKED_SECRET');
    expect(p.seen).toEqual([]);
  });

  it('two documents in one request never share a block id or a candidate id', async () => {
    const p = pipeline();
    const other = INVOICE.replace(PAYEE, ADDR.alice);
    const segments = [{ text: 'pay both ', pasted: false }, { text: INVOICE, pasted: true }];
    await p.submit(segments.map((s) => s.text).join(''), { segments, attachments: [attachment(bytesOf(other))] });

    const { ctx } = p.seen[0]!;
    const docs = ctx.docs as NormalisedDoc[];
    expect(docs).toHaveLength(2);
    const blockIds = docs.flatMap((d) => d.blocks.map((b) => b.block_id));
    expect(new Set(blockIds).size).toBe(blockIds.length);
    const cands = ctx.candidates as Candidate[];
    expect(new Set(cands.map((c) => c.id)).size).toBe(cands.length);
    // Each payee is found in its own document's blocks only.
    const docOf = (c: Candidate) => docs.find((d) => d.blocks.some((b) => b.block_id === c.block_id))!;
    expect(docOf(cands.find((c) => c.normalized.toLowerCase() === PAYEE.toLowerCase())!).origin).toBe('PASTED');
    expect(docOf(cands.find((c) => c.normalized.toLowerCase() === ADDR.alice.toLowerCase())!).origin).toBe('UPLOAD');
  });

  it('refuses attachment bytes that do not match the hash their handle was given', async () => {
    const stage = createDocumentStage({ candidateOptions: { userAddresses: [], addressBook: [], registry: [], chainId: 31337 }, sandbox: false });
    const a = attachment(bytesOf(INVOICE));
    await expect(stage({ quarantine: [], attachments: [{ ...a, bytes: bytesOf('something else'), handle_id: '$doc_1' }] })).rejects.toThrow(/do not match/);
  });

  it('a text-only request carries no documents and logs no document events', async () => {
    const p = pipeline();
    await p.submit('send 1 ETH to 0x0000000000000000000000000000000000000001');
    expect(p.seen[0]!.ctx.docs).toEqual([]);
    expect(p.events('req-1')).not.toContain('doc.normalised');
  });
});
