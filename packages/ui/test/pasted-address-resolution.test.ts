import { describe, expect, it } from 'vitest';
import { createStubs } from '@acl/orchestrator';
import { Sanitizer } from '@acl/sanitizer';
import { DeterministicResolver, HandleTable, type IntentIR, type SanitizedIntake } from '@acl/wallet-access-layer';

describe('Pasted address resolution and fallback handling', () => {
  const ALICE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
  const RAW_ADDR = '0xa3b50753200F50A397C04154a36f55962a8160B7';

  it('stub planner handles literal "Pasted:" prefix without stalling into clarification', async () => {
    const stubs = createStubs({ chain_id: 11155111, addressBook: [], pastCounterparties: [] });
    const sanitizer = new Sanitizer();
    const { intake } = sanitizer.sanitize({
      request_id: 'r1',
      turn: 1,
      text: `send 0.001 eth to Pasted:${RAW_ADDR}`,
      segments: [
        { text: 'send 0.001 eth to ', pasted: false },
        { text: `Pasted:${RAW_ADDR}`, pasted: true },
      ],
    });

    const { intent, resolved } = await (stubs.understand as any)(intake, { turn: 1, clarifications: [] });
    expect(intent.mode).toBe('EXECUTE');
    expect(intent.action).toBe('TRANSFER_NATIVE');
    expect(intent.slots.recipient?.value).toBe('$addr_1');
    expect(intent.slots.amount?.value).toBe('$amt_1');

    expect(resolved.status).toBe('RESOLVED');
    expect(resolved.slots.recipient?.value.toLowerCase()).toBe(RAW_ADDR.toLowerCase());
    expect(resolved.slots.recipient?.pasted).toBe(true);
    expect(resolved.slots.amount?.value).toBe(1000000000000000n);
  });

  it('stub planner handles standard pasted address', async () => {
    const stubs = createStubs({ chain_id: 11155111, addressBook: [], pastCounterparties: [] });
    const sanitizer = new Sanitizer();
    const { intake } = sanitizer.sanitize({
      request_id: 'r2',
      turn: 1,
      text: `send 0.001 eth to ${RAW_ADDR}`,
      segments: [
        { text: 'send 0.001 eth to ', pasted: false },
        { text: RAW_ADDR, pasted: true },
      ],
    });

    const { intent, resolved } = await (stubs.understand as any)(intake, { turn: 1, clarifications: [] });
    expect(intent.mode).toBe('EXECUTE');
    expect(intent.action).toBe('TRANSFER_NATIVE');
    expect(intent.slots.recipient?.value).toBe('$addr_1');
    expect(resolved.status).toBe('RESOLVED');
    expect(resolved.slots.recipient?.value.toLowerCase()).toBe(RAW_ADDR.toLowerCase());
  });

  it('resolver returns LLM planner error question when LLM_FAILURE flag is present', () => {
    const resolver = new DeterministicResolver({ configuredChain: 'sepolia' });
    const table = new HandleTable('sess-test');
    const intake: SanitizedIntake = {
      version: 'I1.v2',
      request_id: 'r-fail',
      turn: 1,
      text: 'send 0.001 eth to 0x1111111111111111111111111111111111111111',
      handles: [],
      pending_questions: [],
      flags: [],
    };
    table.ingestIntake(intake);
    const intent: IntentIR = {
      version: 'I2.v2',
      mode: 'CLARIFY',
      action: 'NONE',
      slots: {},
      ambiguity_flags: ['LLM_FAILURE'],
      clarification_question: 'LLM planner encountered an error. Please clarify your request.',
    };

    const res = resolver.resolve(intent, intake, table);
    expect(res.status).toBe('HALT_CLARIFY');
    expect(res.resolver_flags).toContain('LLM_FAILURE');
    expect(res.clarification_question).toBe('LLM planner encountered an error. Please clarify your request.');
  });
});
