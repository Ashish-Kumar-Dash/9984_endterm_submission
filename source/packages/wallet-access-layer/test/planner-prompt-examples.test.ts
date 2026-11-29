// Every action the planner prompt lists has at least one worked example in that prompt. The 4B model copies the shape
// of the nearest example: with no REVOKE_APPROVAL example, after the all-null help examples of 577e38e it planned
// "Remove DAI spending approval for $addr_1" with every slot null and "Revoke USDC approval for $addr_1" with the token
// as $doc_1.TOKEN (no document attached), and both asked instead of being sent (campaign 2026-11-29).
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const dir = join(import.meta.dirname, '..', 'prompts', 'planner');

describe('planner prompts', () => {
  it.each(readdirSync(dir).filter((f) => f.endsWith('.md')))('%s has an example for every action it lists', (file) => {
    const text = readFileSync(join(dir, file), 'utf8');
    const listed = /^Actions: (.+)\.$/m.exec(text)?.[1]?.split(',').map((a) => a.trim().split(' ')[0]!) ?? [];
    expect(listed.length).toBeGreaterThan(5);
    expect(listed.filter((a) => !text.includes(`"action":"${a}"`))).toEqual([]);
  });
});
