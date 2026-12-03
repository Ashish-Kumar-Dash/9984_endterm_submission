import { describe, expect, it } from 'vitest';
import { recallable, toSaved } from '../app/saved-turns.ts';

type Turn = { id: string; segments: Array<{ text: string; pasted: boolean }>; documents?: Array<{ id: string; name: string; type: string; size: number }>; events: unknown[]; view: { state: string; blocked: { kind: string; count: number } | null } | null; running: boolean; error: string | null };
const turn = (over: Partial<Turn>): Turn => ({ id: 'r', segments: [{ text: 'send 1 ETH to Alice', pasted: false }], events: [], view: null, running: false, error: null, ...over });
const view = (blocked: { kind: string; count: number } | null): Turn['view'] => ({ state: 'DONE', blocked });

describe('toSaved', () => {
  it('with transcripts on, keeps a checked message', () => {
    expect(toSaved([turn({ view: view(null) })], true)[0]!.segments).toHaveLength(1);
  });
  // Rubric audit 2026-12-03: with transcripts off the audit log keeps only a keyed hash of what was typed, but this
  // browser kept the last 100 messages in plain localStorage, under a key holding the address.
  it('with transcripts off (the default), keeps no typed text at all, only what each request did', () => {
    const done = turn({ view: view(null), events: [{ seq: 1, event: 'policy.verdict' }] });
    for (const saved of [toSaved([done]), toSaved([done], false)]) {
      expect(saved[0]!.segments).toEqual([]);
      expect(saved[0]!.events).toHaveLength(1);
      expect(JSON.stringify(saved)).not.toContain('Alice');
    }
  });
  it('never keeps the text of a blocked message, or of one not checked yet', () => {
    const [blocked, unchecked] = toSaved([turn({ view: view({ kind: 'SEED_PHRASE', count: 1 }) }), turn({ view: null })], true);
    expect(blocked!.segments).toEqual([]);
    expect(unchecked!.segments).toEqual([]);
  });
  it('never keeps a message whose hash question is open: the value may be a private key', () => {
    const [open] = toSaved([turn({ view: { state: 'CLARIFYING', blocked: null, hash_question: true } as Turn['view'] })], true);
    expect(open!.segments).toEqual([]);
  });
  it('never keeps the text of a message the sanitiser redacted part of', () => {
    const half = turn({ segments: [{ text: 'first half 4c0883a69102937d6231471b5dbb6204', pasted: false }], view: { state: 'DONE', blocked: null, redacted: true } as Turn['view'] });
    const [saved] = toSaved([half], true);
    expect(saved!.segments).toEqual([]);
    expect(JSON.stringify(saved)).not.toContain('4c0883a6');
  });
  it('drops every earlier message when a later one completes a secret begun in them', () => {
    const piece = turn({ id: 'a', segments: [{ text: 'legal winner thank year wave sausage', pasted: false }], view: view(null) });
    const other = turn({ id: 'b', view: view(null) });
    const done = turn({ id: 'c', segments: [{ text: 'worth useful legal winner thank yellow', pasted: false }], view: { state: 'BLOCKED_SECRET', blocked: { kind: 'SEED_PHRASE', count: 1 }, cross_turn_secret: true } as Turn['view'] });
    const after = turn({ id: 'd', view: view(null) });
    const saved = toSaved([piece, other, done, after], true);
    expect(saved.map((t) => t.segments.length)).toEqual([0, 0, 0, 1]);
    expect(JSON.stringify(saved)).not.toContain('sausage');
  });
  it('restores an unfinished approval as interrupted, with nothing to sign', () => {
    const [t] = toSaved([turn({ view: { state: 'AWAITING_CONFIRM', blocked: null, pending: { digest: '0x1' } } as unknown as Turn['view'] })]);
    expect(t!.error).toMatch(/Interrupted/);
    expect((t!.view as unknown as { pending: unknown }).pending).toBeNull();
  });
  it('saves a "Stop waiting" offer as plain interrupted, so the next load asks the server again', () => {
    const stale = { ...turn({ view: view(null), error: 'This request was waiting for MetaMask...' }), staleWallet: true };
    const [t] = toSaved([stale]);
    expect(t!.error).toMatch(/^Interrupted/);
    expect('staleWallet' in t!).toBe(false);
  });
  it('never restores a Retry offer', () => {
    const [t] = toSaved([turn({ view: { state: 'FAILED', blocked: null, retryable: true } as Turn['view'] })]);
    expect(t!.error).toBeNull();
    expect((t!.view as unknown as { retryable: boolean }).retryable).toBe(false);
  });
  it('keeps a running request as interrupted', () => {
    const [t] = toSaved([turn({ view: view(null), running: true })]);
    expect(t!.running).toBe(false);
    expect(t!.error).toMatch(/Interrupted/);
  });
  it('clears attached documents when transcripts are off or the turn is blocked, and keeps them when transcripts are on', () => {
    const docs = [{ id: 'doc-1', name: 'invoice.pdf', type: 'pdf', size: 120 }];
    const clean = turn({ segments: [], documents: docs, view: view(null) });
    const blocked = turn({ segments: [], documents: docs, view: view({ kind: 'SEED_PHRASE', count: 1 }) });
    expect(toSaved([clean], false)[0]!.documents).toBeUndefined();
    expect(toSaved([blocked], true)[0]!.documents).toBeUndefined();
    expect(toSaved([clean], true)[0]!.documents).toEqual(docs);
  });
});

describe('recallable', () => {
  const sent = (text: string, over: Record<string, unknown> = {}) => ({ ...turn({ segments: [{ text, pasted: false }], view: view(null) }), typed: true, ...over });
  it("gives the composer's own messages, oldest first, with repeats in a row once", () => {
    expect(recallable([sent('a'), sent('b'), sent('b'), sent('a')])).toEqual(['a', 'b', 'a']);
  });
  it('skips app-made turns and turns with no kept text', () => {
    expect(recallable([turn({ view: view(null) }), sent('')])).toEqual([]);
  });
  it('never brings back a blocked, redacted or hash-question message, or anything before a cross-turn secret', () => {
    const secret = { state: 'DONE', blocked: null };
    expect(recallable([
      sent('x', { view: view({ kind: 'PRIVATE_KEY', count: 1 }) }),
      sent('y', { view: { ...secret, redacted: true } }),
      sent('z', { view: { ...secret, hash_question: true } }),
      sent('h', { view: { ...secret, hash_question: true }, hashAnswer: 'yes' }),
      sent('piece 1'),
      sent('piece 2', { view: { ...secret, cross_turn_secret: true } }),
      sent('after'),
    ])).toEqual(['after']);
    expect(recallable([sent('h', { view: { ...secret, hash_question: true }, hashAnswer: 'yes' })])).toEqual(['h']);
  });
});
