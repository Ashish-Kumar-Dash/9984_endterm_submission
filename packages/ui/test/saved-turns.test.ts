import { describe, expect, it } from 'vitest';
import { toSaved } from '../app/saved-turns.ts';

type Turn = { id: string; segments: Array<{ text: string; pasted: boolean }>; events: unknown[]; view: { state: string; blocked: { kind: string; count: number } | null } | null; running: boolean; error: string | null };
const turn = (over: Partial<Turn>): Turn => ({ id: 'r', segments: [{ text: 'send 1 ETH to Alice', pasted: false }], events: [], view: null, running: false, error: null, ...over });
const view = (blocked: { kind: string; count: number } | null): Turn['view'] => ({ state: 'DONE', blocked });

describe('toSaved', () => {
  it('keeps a checked message', () => {
    expect(toSaved([turn({ view: view(null) })])[0]!.segments).toHaveLength(1);
  });
  it('never keeps the text of a blocked message, or of one not checked yet', () => {
    const [blocked, unchecked] = toSaved([turn({ view: view({ kind: 'SEED_PHRASE', count: 1 }) }), turn({ view: null })]);
    expect(blocked!.segments).toEqual([]);
    expect(unchecked!.segments).toEqual([]);
  });
  it('never keeps a message whose hash question is open: the value may be a private key', () => {
    const [open] = toSaved([turn({ view: { state: 'CLARIFYING', blocked: null, hash_question: true } as Turn['view'] })]);
    expect(open!.segments).toEqual([]);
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
  it('keeps a running request as interrupted', () => {
    const [t] = toSaved([turn({ view: view(null), running: true })]);
    expect(t!.running).toBe(false);
    expect(t!.error).toMatch(/Interrupted/);
  });
});
