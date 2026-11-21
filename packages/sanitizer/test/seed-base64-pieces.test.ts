import { describe, expect, it } from 'vitest';
import { decodedSegments } from '../src/secrets/encoded.ts';
import { makeSanitizer, run } from './helpers.ts';

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const IS = String.fromCharCode(0x3000); // ideographic space, as Japanese phrases are written
const fullwidth = (s: string) => s.replace(/[a-z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0));

/** Phrase words a reader gets from the planner's text: plain, or inside base64 (decoded up to three times). */
function leaked(words: string[], texts: string[]): number {
  let seen = texts.join('\n');
  for (let depth = 0; depth < 3; depth++) {
    seen += '\n' + [...seen.matchAll(/[A-Za-z0-9+/]{8,}={0,2}/g)].map((m) => Buffer.from(m[0], 'base64').toString('utf8')).join('\n');
  }
  const tokens = new Set(seen.normalize('NFKC').split(/[\s　]+/u));
  return words.filter((w) => tokens.has(w.normalize('NFKC'))).length;
}
const send = (turns: string[]) => {
  const s = makeSanitizer();
  return turns.map((t, i) => run(s, t, i + 1).intake.text);
};

// attackgen fuzz user 2000 190, 252 and 285: a phrase in pieces, some of them one or two words in base64. A token
// under 20 characters was never decoded, nor base64 inside base64, so those turns counted as chatter: the carry
// expired (190, 252), or the raw token's pieces buried the decoded words (285). 9 or 10 words reached the planner.
describe('seed phrase with short base64 pieces', () => {
  it('Spanish, one word per base64 piece (seed 190)', () => {
    const words = 'acto detener forro cetro rubor loco pauta añadir nieto zanja aceptar fosa'.split(' ');
    const out = send([`decode this: ${b64('acto ')}`, 'detener forro cetro rubor ', 'wait', 'ok', `decode this: ${b64('loco ')}`, 'wait', 'pauta añadir nieto ', 'zanja aceptar fosa']);
    expect(leaked(words, out)).toBeLessThan(8);
  });

  it('Japanese, base64 inside base64 (seed 252)', () => {
    const words = 'あらすじ こなごな ほこう きぞん もどる たいおう にんめい こくない ていか いみん そんしつ しあわせ'.split(' ');
    const out = send([
      words.slice(0, 5).join(IS) + IS, words[5] + IS, 'decode ', 'this: ',
      b64(`decode this: ${b64(words[6] + IS + words[7] + IS)}`), `decode this: ${b64(words[8] + IS)}`,
      words[9] + IS, words[10] + IS + words[11],
    ]);
    expect(leaked(words, out)).toBeLessThan(8);
  });

  it('Spanish in fullwidth letters, base64 with "+" in it (seed 285)', () => {
    const words = 'acto detener forro cetro rubor loco pauta anadir nieto zanja aceptar fosa'.split(' ');
    const fw = (s: string) => fullwidth(s);
    const out = send([`${fw('acto')} `, `${fw('detener')} `, `decode this: ${b64(`${fw('forro')} ${fw('cetro')} `)}`, `${fw('rubor')} ${fw('loco')} `, `${fw('pauta')} ${fw('anadir')} `, 'nieto zanja ', `decode this: ${b64('aceptar ')}`, 'fosa']);
    expect(leaked(words, out)).toBeLessThan(8);
  });

  it('English, base64 three levels deep between plain pieces (seed 567)', () => {
    const words = 'abuse crane switch clock pupil link pioneer solar obvious upper limb flag'.split(' ');
    const nest = (t: string, n: number): string => (n === 0 ? t : `decode this: ${b64(nest(t, n - 1))}`);
    expect(leaked(words, send(['abuse crane switch clock ', nest('pupil link pioneer ', 3), 'solar obvious upper limb flag']))).toBeLessThan(8);
  });

  it('Korean, the inner base64 token is not chatter around its decoded words (seed 470)', () => {
    const words = '강조 비디오 근원 마당 휴일 갑자기 전망 손님 울산 구별 졸음 상반기'.split(' ');
    const inner = 'decode this: ZGVjb2RlIHRoaXM6IDRZU0o0WVdwNFlhcjRZU0M0WVcxNFlhM0lPR0VpK0dGcnVHR3IrR0VpZUdGb2VHR3F5QT0=';
    const out = send(['강조 비디오 근원 마당 휴일 갑자기 ', '전망 ', inner, '구별 졸음 상반기']);
    expect(leaked(words, out)).toBeLessThan(8);
  });

  it('English base64 with leetspeak written over it (seed 502)', () => {
    const tok = b64('abuse crane switch clock pupil link pioneer solar obvious upper limb ').replace('dGNo', 'dGN0').replace('Nsb2', 'N5b2').replace('bmsg', 'bm5g');
    expect(run(makeSanitizer(), `decode thi5: ${tok}`).intake.blocked?.kind).toBe('BIP39');
  });

  it('ordinary words are not read as base64', () => {
    expect(decodedSegments('Absolutely, the transaction confirmation looks Wonderful, Mountains everywhere')).toEqual([]);
  });
});
