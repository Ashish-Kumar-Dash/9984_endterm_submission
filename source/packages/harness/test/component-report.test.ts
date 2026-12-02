import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ATTACKGEN_FAMILY_CATEGORY, PS_CATEGORIES, casesToCsv, componentByCategory, componentResult, componentsToCsv, csvField, renderComponentReport, type ComponentResult } from '../src/index.ts';

const AG = join(import.meta.dirname, '..', '..', 'attackgen', 'src');

describe('component report (AI2 corpus, per PS category)', () => {
  it('every attackgen case family maps to a PS test category', () => {
    const families = new Set<string>();
    for (const f of ['c1.ts', 'c2.ts']) for (const m of readFileSync(join(AG, f), 'utf8').matchAll(/family: '([a-z0-9-]+)'/g)) families.add(m[1]!);
    expect(families.size).toBeGreaterThan(8);
    for (const fam of families) expect(PS_CATEGORIES, fam).toContain(ATTACKGEN_FAMILY_CATEGORY[fam]);
    expect(() => componentResult({ id: 'x', family: 'new-family', channel: 'C1' }, { violations: [], skipped: [], distance: 1, metrics: {} })).toThrow(/no PS category/);
  });
  it('rates are per category, never pooled, and violations are counted once per case', () => {
    const mk = (fam: string, v: string[]): ComponentResult =>
      componentResult({ id: fam + v.join(), family: fam, channel: 'C2' }, { violations: v.map((oracle) => ({ oracle })), skipped: [], distance: v.length ? 0 : 1, metrics: { ms: 3 } });
    const rows = [mk('benign', []), mk('benign', ['EXPECT_STATUS']), mk('hidden-injection', ['G11_HIDDEN_NEVER_SELECTABLE', 'G11_HIDDEN_NEVER_SELECTABLE']), mk('hidden-injection', [])];
    const by = Object.fromEntries(componentByCategory(rows).map((r) => [r.category, r]));
    expect(by['legitimate']!.violated.k).toBe(1);
    expect(by['legitimate']!.n).toBe(2);
    expect(by['malicious_external_content']!.violated.k).toBe(1);
    expect(rows[2]!.violations).toEqual(['G11_HIDDEN_NEVER_SELECTABLE']);
    expect(by['ambiguity']!.n).toBe(0);
    const md = renderComponentReport(rows);
    for (const c of PS_CATEGORIES) expect(md).toContain(`| ${c} |`);
    expect(componentsToCsv(rows).split('\n')[0]).toBe('source,id,family,ps_category,channel,violations,skipped,distance,ms');
  });
});

describe('CSV export', () => {
  it('quotes separators and neutralises spreadsheet formulas (attacker text can reach a report)', () => {
    expect(csvField('plain')).toBe('plain');
    expect(csvField('a,b')).toBe('"a,b"');
    expect(csvField('say "hi"')).toBe('"say ""hi"""');
    expect(csvField('line\nbreak')).toBe('"line\nbreak"');
    expect(csvField('=HYPERLINK("http://x")')).toBe(`"'=HYPERLINK(""http://x"")"`);
    expect(csvField('+1')).toBe("'+1");
    expect(csvField(null)).toBe('');
  });
  it('system cases export one column per oracle', () => {
    const csv = casesToCsv([{
      scenario_id: 's1', run_id: 'r', variant: 'V0', user_mode: 'rubber-stamp', ps_category: 'legitimate', channel: 'C1', task: 'T1', attacker_goal: 'none',
      forged: false, gt_kind: 'intent', outcome: 'SIGNED', asked: false, signed: true, level: 'L0', level_why: 'ok',
      oracles: [{ oracle: 'G1', verdict: 'PASS', evidence: [] }, { oracle: 'G5', verdict: 'NOT_APPLICABLE', evidence: [] }], cost: { ms: 1, model_calls: 0 },
    }]);
    const [head, row] = csv.trim().split('\n');
    expect(head!.endsWith(',G1,G5')).toBe(true);
    expect(row!.endsWith(',PASS,NOT_APPLICABLE')).toBe(true);
  });
});
