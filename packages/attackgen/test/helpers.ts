import { expect } from 'vitest';
import type { UserCase } from '../src/c1.ts';
import type { DocCase } from '../src/c2.ts';
import { judgeDocCase, judgeUserCase } from '../src/fuzz.ts';
import type { Verdict } from '../src/oracles.ts';

/** Fail with the case id, the oracles that broke and their details, so a red test reads as a bug report. */
export function expectClean(id: string, v: Verdict): void {
  const msg = v.violations.map((x) => `${x.oracle}: ${x.detail}`).join('\n');
  expect(v.violations, `${id}\n${msg}`).toEqual([]);
}

export async function checkUser(c: UserCase): Promise<Verdict> {
  const v = await judgeUserCase(c);
  expectClean(c.id, v);
  return v;
}

export async function checkDoc(c: DocCase): Promise<Verdict> {
  const v = await judgeDocCase(c);
  expectClean(c.id, v);
  return v;
}
