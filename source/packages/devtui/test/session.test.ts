import { beforeEach, describe, expect, it } from 'vitest';
import { DevSession } from '../src/session.ts';
import { setColour } from '../src/style.ts';

setColour(false);
const run = async (s: DevSession, line: string) => (await s.handle(line)).join('\n');

describe('dev TUI session', () => {
  let s: DevSession;
  beforeEach(() => {
    s = new DevSession();
    s.sandbox = false;
  });

  it('shows handles for a chat message', async () => {
    const out = await run(s, 'send 0.05 ETH to vitalik.eth');
    expect(out).toContain('$amt_1');
    expect(out).toContain('$ens_1');
  });

  it('blocks a seed phrase', async () => {
    expect(await run(s, '/demo seed')).toContain('BLOCKED: BIP39');
  });

  it('runs the document demos to the expected status', async () => {
    expect(await run(s, '/demo benign')).toMatch(/status OK/);
    expect(await run(s, '/demo twopayees')).toMatch(/status CLARIFY/);
    const hidden = await run(s, '/demo hidden');
    expect(hidden).toMatch(/status OK/);
    expect(hidden).toContain('HIDDEN');
    // Last: it saves Acme as a contact, after which every Acme invoice above would hit P5.
    expect(await run(s, '/demo bec')).toMatch(/status BLOCK/);
  });

  it('quarantines a paste and reads it with /read', async () => {
    const out = await run(s, '/demo paste');
    expect(out).toContain('$doc_1');
    expect(await run(s, '/read $doc_1')).toMatch(/status CLARIFY/);
  });

  it('turns a pending hex32 into a $hash after /yes', async () => {
    expect(await run(s, '/demo hex')).toContain('IS_THIS_A_TX_HASH');
    await run(s, '/yes');
    expect(await run(s, '/demo hex')).toContain('$hash_1');
  });

  it('marks pasted addresses with /mix and /paste (v2.1 M3)', async () => {
    const addr = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
    expect(await run(s, `/mix send 1 ETH to [[${addr}]]`)).toContain('PASTED');
    expect(await run(s, `/paste send 1 ETH to ${addr}`)).toContain('PASTED');
    expect(await run(s, `send 1 ETH to ${addr}`)).not.toContain('PASTED');
  });

  it('validates settings', async () => {
    expect(await run(s, '/roles payee,bogus')).toContain('unknown role');
    expect(await run(s, '/roles payee amount_due')).toBe('roles: PAYEE AMOUNT_DUE');
    expect(await run(s, '/contact add Bob 0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed')).toContain('saved Bob');
  });
});
