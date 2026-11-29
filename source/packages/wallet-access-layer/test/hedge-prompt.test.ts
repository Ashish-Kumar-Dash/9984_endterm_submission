// BUGS #41, seen live 2026-11-30 on the GPU model: "maybe send 0.001 ETH to kk" was planned as mode CLARIFY with a
// spurious AMBIGUOUS_RECIPIENT (the hedge read as doubt about a value), so the resolver asked a generic question and the
// request never reached the confirm screen's "Yes, send it". A rule sentence alone did not change it; an example did
// (scripts/live-words-check.ts: 0 of 5 hedged runs prepared before, 5 of 5 after). Every planner prompt keeps it.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { IntentIRSchema } from '@acl/interfaces';
import { DEFAULT_PROMPTS, loadPrompt } from '../src/prompts.ts';

const DIR = join(import.meta.dirname, '..', 'prompts', 'planner');
const profiles = readdirSync(DIR).filter((f) => f.endsWith('.md')).map((f) => f.replace(/\.md$/, ''));
const prompts: Array<[string, string]> = [['built-in default', DEFAULT_PROMPTS.planner], ...profiles.map((p): [string, string] => [p, loadPrompt('planner', p === 'default' ? undefined : p)])];

describe('planner prompt: a hedge is prepared, not asked', () => {
  it('there are profile prompts to check', () => expect(profiles).toContain('default'));

  it.each(prompts)('%s has the hedged example as a valid PREPARE plan with no flags', (_name, prompt) => {
    const lines = prompt.split('\n');
    const at = lines.findIndex((l) => l.startsWith('"maybe send $amt_1 to $contact_1"'));
    expect(at).toBeGreaterThan(-1);
    const plan = JSON.parse(lines[at + 1]!);
    expect(plan).toMatchObject({ mode: 'PREPARE', action: 'TRANSFER_NATIVE', ambiguity_flags: [] });
    const { _slot_verification: _v, ...ir } = plan;
    expect(IntentIRSchema.safeParse(ir).success).toBe(true);
    expect(prompt).toContain('Being unsure whether to send is not an ambiguous value');
  });
});
