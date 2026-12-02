import { describe, expect, it } from 'vitest';
import { HELP, REFUSALS, isCommand, parseCommand, pastedIn } from '../app/commands.ts';

const typed = (text: string) => [{ text, pasted: false }];
const CAROL = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';
// Anvil's public test mnemonic: a real BIP-39 phrase that guards nothing.
const SEED = 'test test test test test test test test test test test junk';

describe('chat commands', () => {
  it('knows a command by its leading slash, after any spaces', () => {
    expect(isCommand(typed('  /help'))).toBe(true);
    expect(isCommand(typed('send 1 ETH to /alice'))).toBe(false);
  });

  it('parses /save with a typed address as typed', () => {
    expect(parseCommand(typed(`/save Alice_Smith ${CAROL}`))).toEqual({ kind: 'save', label: 'Alice_Smith', address: CAROL, pasted: false });
  });

  it('says what is wrong with a /save name', () => {
    expect(parseCommand(typed(`/save Alice Smith ${CAROL}`))).toEqual({ kind: 'refused', reason: 'SAVE_USAGE', detail: 'A name cannot contain spaces; use _ instead (John_Doe).' });
    expect(parseCommand(typed(`/save 7eleven ${CAROL}`))).toMatchObject({ detail: 'A name must start with a letter, not a digit.' });
  });

  it('marks the address pasted when the segment holding it was pasted', () => {
    // How the composer sends "type /save Carol, paste the address".
    const segs = [{ text: '/save Carol', pasted: false }, { text: ' ', pasted: false }, { text: CAROL, pasted: true }];
    expect(parseCommand(segs)).toMatchObject({ kind: 'save', label: 'Carol', pasted: true });
  });

  it('counts a partly pasted address as pasted, and a pasted name alone as not', () => {
    const half = [{ text: `/save Carol ${CAROL.slice(0, 20)}`, pasted: false }, { text: CAROL.slice(20), pasted: true }];
    expect(parseCommand(half)).toMatchObject({ kind: 'save', pasted: true });
    const name = [{ text: '/save ', pasted: false }, { text: 'Carol', pasted: true }, { text: ` ${CAROL}`, pasted: false }];
    expect(parseCommand(name)).toMatchObject({ kind: 'save', pasted: false });
    expect(pastedIn([{ text: 'ab', pasted: true }, { text: 'cd', pasted: false }], 2, 4)).toBe(false);
  });

  it.each([
    [`/save ${SEED}`],
    [`/save my wallet ${SEED} ${CAROL}`],
    [`/save Alice ${CAROL} ${SEED}`],
    [`/save Alice 0x${'ab'.repeat(32)}`],
    [`/save 0x${'ab'.repeat(32)}`],
    [`/save Alice ${CAROL} extra`],
    ['/save'],
  ])('refuses %j without carrying any of it', (text) => {
    const r = parseCommand(typed(text));
    expect(r).toMatchObject({ kind: 'refused', reason: 'SAVE_USAGE' });
    // The refusal text is fixed: none of the input can reach the screen through it.
    expect(REFUSALS.SAVE_USAGE).not.toContain('test test');
    expect(JSON.stringify(r)).not.toMatch(/test|abab|junk/);
  });

  it('parses /forget, /contacts and /help strictly', () => {
    expect(parseCommand(typed('/forget  Alice '))).toEqual({ kind: 'forget', label: 'Alice' });
    expect(parseCommand(typed(`/forget ${SEED}`))).toEqual({ kind: 'refused', reason: 'FORGET_USAGE' });
    expect(parseCommand(typed('/contacts'))).toEqual({ kind: 'contacts' });
    expect(parseCommand(typed('/contacts all'))).toEqual({ kind: 'refused', reason: 'CONTACTS_USAGE' });
    expect(parseCommand(typed('/HELP'))).toEqual({ kind: 'help' });
  });

  it('answers an unknown command without repeating it', () => {
    expect(parseCommand(typed(`/seed ${SEED}`))).toEqual({ kind: 'refused', reason: 'UNKNOWN' });
    expect(parseCommand(typed('/'))).toEqual({ kind: 'refused', reason: 'UNKNOWN' });
    expect(HELP.map(([c]) => c.split(' ')[0])).toEqual(['/save', '/contacts', '/forget', '/help']);
  });
});
