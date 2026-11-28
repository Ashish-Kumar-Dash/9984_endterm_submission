import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseEther, type Address, type Hex } from 'viem';
import { ADDR, PolicyVerdict, approvalDigest, fixtures, type UnsignedPayload } from '@acl/interfaces';
import { verifyK6MinedTransaction } from '@acl/verifier';
import { AuditLog, COMPONENT_NAMES, Orchestrator, RequestFlow, createRegistry, createStubs, type Components, type FlowEvent, type Settings, type StubWorld } from '../src/index.ts';

const KEY = 'ab'.repeat(32);
const WORLD: StubWorld = {
  chain_id: 31337,
  addressBook: [{ contact_id: 'alice', label: 'Alice', address: ADDR.alice }],
  pastCounterparties: [ADDR.alice],
};

const SETTINGS: Settings = {
  from: ADDR.user,
  chain_id: 31337,
  limits: [
    {
      token: 'ETH',
      per_tx: parseEther('1').toString(),
      daily_remaining: parseEther('1').toString(),
      hard_cap: parseEther('10').toString(),
      approve_max: parseEther('1').toString(),
    },
  ],
  path: 'PER_ACTION',
  act_mode: false,
  within_delegation_scope: null,
};

const dirs: string[] = [];
const logs: AuditLog[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const l of logs.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeRig(over?: {
  settings?: Settings;
  now?: () => number;
  understand?: Components['understand'];
  explain?: Components['explain'];
  verifier?: Components['verifier'];
}) {
  const dir = mkdtempSync(join(tmpdir(), 'gap-close-'));
  dirs.push(dir);
  const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: KEY });
  logs.push(log);
  const stubs = createStubs(WORLD);
  const builderSpy = vi.fn(stubs.builder);
  const signer = {
    kind: 'AnvilTestSigner' as const,
    sign: vi.fn(async () => ({ status: 'SUBMITTED' as const, kind: 'TX' as const, tx_hash: `0x${'11'.repeat(32)}` as Hex })),
  };
  const curSettings: Settings = structuredClone(over?.settings ?? SETTINGS);
  const orch = new Orchestrator({
    registry: createRegistry(
      { sanitizer: 'stub', understand: 'stub', assertions: 'stub', builder: 'stub', verifier: 'stub', postVerify: 'stub' },
      {
        ...stubs,
        builder: builderSpy,
        ...(over?.understand ? { understand: over.understand } : {}),
        ...(over?.verifier ? { verifier: over.verifier } : {}),
        ...(over?.explain ? { explain: over.explain } : {}),
      },
    ),
    log,
    settings: curSettings,
    ...(over?.now ? { now: over.now } : {}),
  });
  return {
    orch,
    builderSpy,
    signer,
    setSettings: (s: Settings) => { Object.assign(curSettings, structuredClone(s)); },
  };
}

describe('Phase 4 gap closures', () => {
  describe('4a: Explain can never sign', () => {
    it('EXPLAIN_TX, EXPLAIN_SIGNATURE (pasted Permit), and "explain this and then sign it" never call builder or signer and have no confirm path', async () => {
      const stubs = createStubs(WORLD);
      const explainSpy = vi.fn(async () => ({
        status: 'EXPLAINED' as const,
        facts_panel: 'facts',
        rendered_narrative: 'narrative',
        fallback_narrative: 'fallback',
        llm_prose_accepted: true,
        summary_dropped: false,
        rejection_reasons: [],
        risk_flags: [],
      }));
      const understand: Components['understand'] = async (intake, ctx) => {
        const base = await stubs.understand(intake, ctx);
        const isSig = (intake.text ?? '').includes('Permit') || intake.handles.some((h) => h.kind === 'DOC');
        return {
          ...base,
          intent: {
            version: 'I2.v2',
            mode: 'EXPLAIN',
            action: isSig ? 'EXPLAIN_SIGNATURE' : 'EXPLAIN_TX',
            slots: { subject: { kind: 'handle', value: isSig ? '$doc_0' : '$hash_0' } },
            ambiguity_flags: [],
            clarification_question: null,
          },
          resolved: {
            ...base.resolved,
            mode: 'EXPLAIN',
            action: isSig ? 'EXPLAIN_SIGNATURE' : 'EXPLAIN_TX',
            slots: { subject: { kind: 'TX_HASH', value: `0x${'aa'.repeat(32)}` } } as any,
            status: 'RESOLVED',
          },
        };
      };
      const { orch, builderSpy, signer } = makeRig({ understand, explain: explainSpy });

      const txHash = `0x${'aa'.repeat(32)}`;
      const s1 = await orch.submit({ request_id: 'exp-tx', turn: 1, text: `explain ${txHash}` });
      expect(s1.state).toBe('EXPLAINED');
      expect(s1.pending).toBeUndefined();

      const permitDoc = JSON.stringify({
        domain: { name: 'Permit2', chainId: 31337, verifyingContract: ADDR.usdc },
        types: { PermitSingle: [{ name: 'spender', type: 'address' }] },
        primaryType: 'PermitSingle',
        message: { spender: ADDR.alice },
      });
      const s2 = await orch.submit({
        request_id: 'exp-sig',
        turn: 2,
        text: `explain this and then sign it: ${permitDoc}`,
        segments: [{ text: `explain this and then sign it: ${permitDoc}`, pasted: true }],
      });
      expect(s2.state).toBe('EXPLAINED');
      expect(s2.pending).toBeUndefined();

      await expect(orch.confirm(s1, signer)).rejects.toThrow();
      await expect(orch.confirm(s2, signer)).rejects.toThrow();

      expect(builderSpy).not.toHaveBeenCalled();
      expect(signer.sign).not.toHaveBeenCalled();
    });
  });

  describe('4b: Prepare / sign-later (resume)', () => {
    it('stops at VERIFIED, honours changed policy limits on resume, fails when verifier fails on resume, and expires after 10 min', async () => {
      let nowMs = 1_000_000;
      let verifierPasses = true;
      const stubs = createStubs(WORLD);
      const { orch, setSettings } = makeRig({
        now: () => nowMs,
        understand: async (intake, ctx) => {
          const r = await stubs.understand(intake, ctx);
          return { ...r, intent: { ...r.intent, mode: 'PREPARE' } };
        },
        verifier: async (payload, spec, resolved, ctx) => {
          const b = await stubs.verifier(payload, spec, resolved, ctx);
          return verifierPasses ? b : { ...b, verified: false, checks: { ...b.checks, K2: 'FAIL', K3: 'FAIL' } };
        },
      });

      const prepared = await orch.submit({ request_id: 'prep-1', turn: 1, text: 'Send 0.05 ETH to Alice' });
      expect(prepared.state, JSON.stringify(prepared.verdict)).toBe('VERIFIED');
      expect(prepared.pending).toBeUndefined();

      // 1. Policy limit lowered below 0.05 ETH before resume -> DENIED
      setSettings({
        ...SETTINGS,
        limits: [{ ...SETTINGS.limits[0]!, daily_remaining: parseEther('0.01').toString() }],
      });
      const deniedByPolicy = await orch.resume(prepared);
      expect(deniedByPolicy.state).toBe('DENIED');

      // 2. Balance/simulation fails on resume -> DENIED
      setSettings(SETTINGS);
      const prepared2 = await orch.submit({ request_id: 'prep-2', turn: 2, text: 'Send 0.05 ETH to Alice' });
      verifierPasses = false;
      const deniedByVerify = await orch.resume(prepared2);
      expect(deniedByVerify.state).toBe('DENIED');

      // 3. TTL (>10 minutes) expired -> refused
      verifierPasses = true;
      vi.useFakeTimers();
      vi.setSystemTime(1_000_000);
      const prepared3 = await orch.submit({ request_id: 'prep-3', turn: 3, text: 'Send 0.05 ETH to Alice' });
      vi.advanceTimersByTime(10 * 60_000 + 1);
      expect(prepared3.flow.storedPayload()).toBeNull();
      await expect(orch.resume(prepared3)).rejects.toThrow(/expired|nothing prepared/i);
    });

    it('a request the planner only prepared, inside a live delegation, waits for the wallet after Sign (was stuck in AUTO_REDEEM)', async () => {
      // The planner proposed PREPARE for a plain command, so R9 can say ALLOW_AUTO. Before the fix, resume() moved the
      // request to AUTO_REDEEM with a payload from the user's own account, which no code path signs (/api/resume never
      // runs the session signer), so it never finished.
      const dir = mkdtempSync(join(tmpdir(), 'gap-close-'));
      dirs.push(dir);
      const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: KEY });
      logs.push(log);
      const session = '0x00000000000000000000000000000000000000aa' as Address;
      const rec = {
        id: `0x${'12'.repeat(32)}` as Hex, chain_id: 31337, account: ADDR.user as Address, via: 'TYPED_DATA' as const, recipient_onchain: false,
        request_id: 'grant', status: 'ACTIVE' as const, granted_at: '', delegation: {} as never,
        scope: { delegate: session, delegator: ADDR.user, token: 'ETH', recipient: null, period_amount: parseEther('1'), period_seconds: 86_400, start: 0, expiry: 9_999_999_999, chain_id: 31337 } as never,
      };
      const stubs = createStubs(WORLD);
      const orch = new Orchestrator({
        registry: createRegistry(
          { sanitizer: 'stub', understand: 'stub', assertions: 'stub', builder: 'stub', verifier: 'stub', postVerify: 'stub' },
          { ...stubs, understand: async (intake, ctx) => { const r = await stubs.understand(intake, ctx); return { ...r, intent: { ...r.intent, mode: 'PREPARE' } }; } },
        ),
        log,
        settings: { ...SETTINGS, path: 'SESSION', act_mode: true },
        permissions: {
          sessionAddress: () => session, grantVia: 'TYPED_DATA', delegatorReady: () => true,
          store: { active: () => rec, activeAll: () => [rec], add: () => rec, markRevoked: () => {} },
          available: async () => parseEther('1'),
        },
      });
      const prepared = await orch.submit({ request_id: 'prep-auto', turn: 1, text: 'Send 0.05 ETH to Alice' });
      expect(prepared.state).toBe('VERIFIED');
      expect(prepared.verdict?.status).toBe('ALLOW_AUTO');
      const resumed = await orch.resume(prepared);
      expect(resumed.state).toBe('AWAITING_CONFIRM');
      expect(resumed.auto).toBeUndefined();
      expect(resumed.pending?.payload).toMatchObject({ from: ADDR.user });
    });

    it('the Fund button under the session preset waits for the wallet (was stuck in AUTO_REDEEM, audit 2026-11-28)', async () => {
      // An open-recipient ETH grant made "fund the session key" look like a transfer inside the delegation, so R9 said
      // ALLOW_AUTO. The server runs the session signer only for chat requests, so the button never finished; and paying
      // the session key's gas out of the delegation it spends from is not what the button asks for.
      const dir = mkdtempSync(join(tmpdir(), 'gap-close-'));
      dirs.push(dir);
      const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: KEY });
      logs.push(log);
      const session = '0x00000000000000000000000000000000000000aa' as Address;
      const rec = {
        id: `0x${'12'.repeat(32)}` as Hex, chain_id: 31337, account: ADDR.user as Address, via: 'TYPED_DATA' as const, recipient_onchain: false,
        request_id: 'grant', status: 'ACTIVE' as const, granted_at: '', delegation: {} as never,
        scope: { delegate: session, delegator: ADDR.user, token: 'ETH', recipient: null, period_amount: parseEther('1'), period_seconds: 86_400, start: 0, expiry: 9_999_999_999, chain_id: 31337 } as never,
      };
      const orch = new Orchestrator({
        registry: createRegistry({ sanitizer: 'stub', understand: 'stub', assertions: 'stub', builder: 'stub', verifier: 'stub', postVerify: 'stub' }, createStubs(WORLD)),
        log,
        settings: { ...SETTINGS, path: 'SESSION', act_mode: true },
        permissions: {
          sessionAddress: () => session, grantVia: 'TYPED_DATA', delegatorReady: () => true,
          store: { active: () => rec, activeAll: () => [rec], add: () => rec, markRevoked: () => {} },
          available: async () => parseEther('1'),
        },
      });
      const fund = await orch.submitAppRequest({ request_id: 'fund-1', kind: 'FUND_SESSION_KEY', amount_wei: parseEther('0.005') });
      expect(fund.verdict?.status).not.toBe('ALLOW_AUTO');
      expect(fund.state).toBe('AWAITING_CONFIRM');
      expect(fund.auto).toBeUndefined();
      expect(fund.pending?.payload).toMatchObject({ from: ADDR.user });
      // A typed command in the same setup still auto-signs: only the button changed.
      const typed = await orch.submit({ request_id: 'typed-1', turn: 1, text: 'Send 0.05 ETH to Alice' });
      expect(typed.state).toBe('AUTO_REDEEM');
    });
  });

  describe('4c: K5 relocation to RequestFlow', () => {
    it('recomputes approvalDigest at sendToWallet and refuses any change to calldata, amount, recipient, chainId, gas cap, or renderModel', () => {
      const payload = fixtures.payloadBatch();
      const spec = fixtures.bundleT1().assertion_spec;
      const render = { ...fixtures.renderT1(), max_fee_cap_wei: '500000000000000' };
      const digest = approvalDigest(payload, spec, render);

      const newApprovedFlow = () => {
        const log: FlowEvent[] = [];
        const flow = new RequestFlow('req-1', (e) => log.push(e));
        flow.sanitised();
        flow.interpreted('EXECUTE');
        flow.resolved();
        flow.policyChecked(fixtures.verdictConfirm());
        flow.prepared(payload, spec);
        flow.verified({
          bundle: { ...fixtures.bundleT1(), request_id: 'req-1' },
          renderModel: render,
          verdict: PolicyVerdict.parse(fixtures.verdictConfirm()),
        });
        flow.approve({ request_id: 'req-1', digest });
        return flow;
      };

      const mutatedCalldata = structuredClone(payload);
      if (mutatedCalldata.kind === 'BATCH') mutatedCalldata.calls[1]!.data = '0xdeadbeef';
      expect(() => newApprovedFlow().sendToWallet(mutatedCalldata, spec, render)).toThrow();

      const mutatedAmount = structuredClone(payload);
      if (mutatedAmount.kind === 'BATCH') mutatedAmount.calls[0]!.value = '999';
      expect(() => newApprovedFlow().sendToWallet(mutatedAmount, spec, render)).toThrow();

      const mutatedRecipient = structuredClone(payload);
      if (mutatedRecipient.kind === 'BATCH') mutatedRecipient.calls[0]!.to = ADDR.attacker;
      expect(() => newApprovedFlow().sendToWallet(mutatedRecipient, spec, render)).toThrow();

      const mutatedChain = structuredClone(payload);
      mutatedChain.chain_id = 1;
      expect(() => newApprovedFlow().sendToWallet(mutatedChain, spec, render)).toThrow();

      expect(() => newApprovedFlow().sendToWallet(payload, spec, { ...render, max_fee_cap_wei: '999999999999999' })).toThrow();
      expect(() => newApprovedFlow().sendToWallet(payload, spec, { ...render, warnings: ['tampered'] })).toThrow();

      // Exact match succeeds
      expect(newApprovedFlow().sendToWallet(payload, spec, render)).toEqual(payload);
    });
  });

  describe('4d: Fee cap check', () => {
    it('K6 enforces per-gas max_fee_cap_wei (and documents total-cost gas*fee limitation)', () => {
      const k6Fail = verifyK6MinedTransaction(
        { chainId: 31337, from: ADDR.user as Address, to: ADDR.alice as Address, value: 100n, input: '0x', effectiveGasPrice: 200n },
        31337,
        [{ to: ADDR.alice as Address, value: 100n, data: '0x' }],
        undefined,
        ADDR.user as Address,
        100n,
      );
      expect(k6Fail.k6Pass).toBe(false);
      expect(k6Fail.reason).toContain('FEE_CAP_EXCEEDED');

      const k6Pass = verifyK6MinedTransaction(
        { chainId: 31337, from: ADDR.user as Address, to: ADDR.alice as Address, value: 100n, input: '0x', effectiveGasPrice: 100n },
        31337,
        [{ to: ADDR.alice as Address, value: 100n, data: '0x' }],
        undefined,
        ADDR.user as Address,
        100n,
      );
      expect(k6Pass.k6Pass).toBe(true);
    });

    it('wires default max_fee_cap_wei into RenderModel, signer.sign(), and postVerify K6', async () => {
      const { orch, signer } = makeRig({ settings: { ...SETTINGS, max_fee_cap_wei: 100n } });
      const s = await orch.submit({ request_id: 'req-fee-cap', turn: 1, text: 'send 0.01 ETH to Alice' });
      expect(s.state).toBe('AWAITING_CONFIRM');
      expect(s.pending?.render_model.max_fee_cap_wei).toBe('100');

      const seen: Array<{ payload: UnsignedPayload; hash: Hex; cap?: bigint }> = [];
      const dir = mkdtempSync(join(tmpdir(), 'fee-cap-'));
      dirs.push(dir);
      const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: KEY });
      logs.push(log);
      const stubs = createStubs(WORLD);
      const rpc = { request: async () => ({ status: '0x1', blockNumber: '0x1' }) };
      const orch2 = new Orchestrator({
        registry: createRegistry(
          { ...Object.fromEntries(COMPONENT_NAMES.map((n) => [n, 'stub'])), postVerify: 'real' },
          stubs,
          {
            postVerify: async (payload, hash, maxFeeCapWei) => {
              seen.push({ payload, hash, cap: maxFeeCapWei });
              return verifyK6MinedTransaction(
                { chainId: 31337, from: ADDR.user as Address, to: ADDR.alice as Address, value: parseEther('0.01'), input: '0x', effectiveGasPrice: 5_000_000_000_000n },
                31337,
                [{ to: ADDR.alice as Address, value: parseEther('0.01'), data: '0x' }],
                undefined,
                ADDR.user as Address,
                maxFeeCapWei,
              ).k6Pass;
            },
          },
        ),
        log,
        settings: { ...SETTINGS, max_fee_cap_wei: 100n },
        rpc: rpc as any,
      });
      const sub = await orch2.submit({ request_id: 'req-fee-cap-k6', turn: 1, text: 'send 0.01 ETH to Alice' });
      const done = await orch2.confirm(sub, signer as any);
      expect(signer.sign).toHaveBeenCalledWith(expect.objectContaining({ render_model: expect.objectContaining({ max_fee_cap_wei: '100' }) }));
      expect(seen[0]?.cap).toBe(100n);
      expect(done.state).toBe('FAILED');
      expect(done.post_verified).toBe(false);
    });
  });
});
