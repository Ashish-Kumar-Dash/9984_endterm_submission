import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { EDGES, type State } from '../src/machine.ts';

/** The README's Mermaid diagram is documentation people trust; it must show exactly the edges the code allows. */
describe('README state diagram', () => {
  it('has exactly the edges in EDGES', () => {
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
    const block = readme.match(/```mermaid\r?\n([\s\S]*?)```/)?.[1] ?? '';
    const drawn = [...block.matchAll(/^\s*([A-Z_]+)\s*-->\s*([A-Z_]+)/gm)].map((m) => `${m[1]} -> ${m[2]}`);
    const coded = (Object.entries(EDGES) as Array<[State, readonly State[]]>).flatMap(([from, tos]) => tos.map((to) => `${from} -> ${to}`));
    expect(drawn.sort()).toEqual(coded.sort());
  });
});
