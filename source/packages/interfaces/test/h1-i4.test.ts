import { describe, expect, it } from 'vitest';
import { PolicyVerdict, combineOutcomes, fixtures } from '../src/index.ts';
import { bad, ok } from './h1-helpers.ts';

describe('I4 PolicyVerdict', () => {
  it('accepts confirm, taint, auto and clarify examples', () => {
    for (const f of [fixtures.verdictConfirm(), fixtures.verdictTaint(), fixtures.verdictAuto(), fixtures.verdictClarify()]) ok(PolicyVerdict, f);
  });
  it('combination: baseline REQUIRE_CONFIRM, escalation by max, only R9 lowers to ALLOW_AUTO', () => {
    expect(combineOutcomes([])).toBe('REQUIRE_CONFIRM');
    expect(combineOutcomes([{ rule_id: 'R9', status: 'ALLOW_AUTO' }])).toBe('ALLOW_AUTO');
    expect(combineOutcomes([{ rule_id: 'R9', status: 'ALLOW_AUTO' }, { rule_id: 'R3', status: 'REQUIRE_EXPLICIT_TAINT_CONFIRM' }])).toBe('REQUIRE_EXPLICIT_TAINT_CONFIRM');
    expect(combineOutcomes([{ rule_id: 'R13', status: 'HALT_CLARIFY' }, { rule_id: 'R15', status: 'BLOCK_VIOLATION' }])).toBe('BLOCK_VIOLATION');
  });
  it('status must match the outcomes', () => {
    const x = fixtures.verdictTaint(); x.status = 'REQUIRE_CONFIRM';
    bad(PolicyVerdict, x, 'combineOutcomes');
    const y = fixtures.verdictConfirm(); y.status = 'ALLOW_AUTO';
    bad(PolicyVerdict, y, 'ALLOW_AUTO only via R9');
  });
  it('a rule can only contribute its allowed outcomes', () => {
    const x = fixtures.verdictConfirm(); x.outcomes[0] = { rule_id: 'R3', status: 'ALLOW_AUTO' }; x.status = 'REQUIRE_CONFIRM';
    bad(PolicyVerdict, x, 'R3 cannot produce ALLOW_AUTO');
    const y = fixtures.verdictConfirm(); y.outcomes.push({ rule_id: 'R11', status: 'REQUIRE_CONFIRM' }); y.rule_ids.push('R11');
    bad(PolicyVerdict, y, 'R11 cannot produce');
    const z = fixtures.verdictClarify(); z.outcomes = [{ rule_id: 'R14', status: 'HALT_CLARIFY' }]; z.rule_ids = ['R14'];
    bad(PolicyVerdict, z, 'R14 cannot produce HALT_CLARIFY');
  });
  it('rule_ids equals the fired set; clarification question iff HALT_CLARIFY', () => {
    const x = fixtures.verdictConfirm(); x.rule_ids = ['R3'];
    bad(PolicyVerdict, x, 'rule_ids must equal');
    const y = fixtures.verdictClarify(); delete y.clarification_question;
    bad(PolicyVerdict, y, 'clarification_question');
    const z = fixtures.verdictConfirm(); z.clarification_question = '?';
    bad(PolicyVerdict, z, 'clarification_question');
  });
});
