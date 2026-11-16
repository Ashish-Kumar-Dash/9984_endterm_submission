import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ADDR, fixtures } from '@acl/interfaces';
import { Sanitizer } from '@acl/sanitizer';
import type { SignerAdapter } from '@acl/signer';
import { CHAINLINK_FEEDS, HardenedLLMClient, type FxQuote } from '@acl/wallet-access-layer';
import { parseEther } from 'viem';
import {
  AuditLog,
  Orchestrator,
  createFxSignVerifier,
  createReal,
  createRegistry,
  createStubs,
  type ComponentConfig,
  type Settings,
} from '../src/index.ts';

const ALICE = ADDR.alice;
const KEY = 'ab'.repeat(32);
const dirs: string[] = [];
const logs: AuditLog[] = [];

afterEach(() => {
  for (const l of logs.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeLog() {
  const dir = mkdtempSync(join(tmpdir(), 'acl-fx-orch-'));
  dirs.push(dir);
  const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: KEY });
  logs.push(log);
  return log;
}

describe('Orchestrator FX wiring & sign-time slippage check', () => {
  it('fetches live FX quotes in createReal, halts with FX_CONVERSION_CONFIRM, and blocks signer.sign() on sign-time drift', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    let ethPrice = 2000_00000000n;
    const fxClient = {
      readContract: vi.fn(async ({ address }: { address: string }) => {
        if (address === CHAINLINK_FEEDS[11155111]![0]!.address) {
          return [100n, ethPrice, BigInt(nowSec - 30), BigInt(nowSec - 30), 100n] as const;
        }
        return [200n, 100_000_000n, BigInt(nowSec - 30), BigInt(nowSec - 30), 200n] as const;
      }),
    };

    const planner = new HardenedLLMClient({ apiKey: 'test-key' });
    planner.setC4Override(() => ({
      version: 'I2.v2',
      mode: 'EXECUTE',
      action: 'TRANSFER_NATIVE',
      slots: {
        recipient: { kind: 'handle', value: '$addr_1' },
        amount: { kind: 'handle', value: '$amt_1' },
        asset: { kind: 'symbol', value: 'ETH' },
        spender: null,
        limit: null,
        expiry: null,
        subject: null,
      },
      ambiguity_flags: [],
    }));

    const settings: Settings = {
      from: ADDR.user,
      chain_id: 11155111,
      limits: [{
        token: 'ETH',
        per_tx: parseEther('1').toString(),
        daily_remaining: parseEther('1').toString(),
        hard_cap: parseEther('10').toString(),
        approve_max: parseEther('1').toString(),
      }],
      path: 'PER_ACTION',
      act_mode: false,
      within_delegation_scope: null,
    };

    const stubs = createStubs({ chain_id: 11155111, addressBook: [{ contact_id: 'alice', label: 'Alice', address: ALICE }], pastCounterparties: [ALICE] });
    const real = createReal({
      sanitizer: new Sanitizer({ addressBook: [{ contact_id: 'alice', label: 'Alice', address: ALICE, provenance: 'ADDRESS_BOOK' }], knownAddresses: [ADDR.user] }),
      resolverEnv: {
        addressBook: [{ contact_id: 'alice', label: 'Alice', address: ALICE }],
        userAddresses: [ADDR.user],
        userAddress: ADDR.user,
        pastCounterparties: [ALICE],
        nowUnixSec: nowSec,
      },
      configuredChain: 'sepolia',
      knownContracts: [],
      getTransaction: async () => null,
      plannerClient: planner,
      fxClient,
    });

    const config: ComponentConfig = {
      sanitizer: 'real',
      understand: 'real',
      assertions: 'stub',
      builder: 'stub',
      verifier: 'stub',
      postVerify: 'stub',
    };

    const registry = createRegistry(config, stubs, real);
    registry.components.verifier = async (payload, assertion_spec, resolved) => ({
      ...fixtures.bundleT1(),
      request_id: resolved.request_id,
      payload,
      assertion_spec,
      verified: true,
    });

    const orchestrator = new Orchestrator({
      registry,
      log: makeLog(),
      settings,
      verifyFxQuoteBeforeSign: createFxSignVerifier(fxClient, 11155111),
    });

    // Turn 1: without confirm_fx_conversion, halts in CLARIFYING with FX_CONVERSION_CONFIRM
    const t1 = await orchestrator.submit({
      request_id: 'req-orch-fx',
      turn: 1,
      text: `send $50 ETH to ${ALICE}`,
      segments: [{ text: `send $50 ETH to ${ALICE}`, pasted: false }],
    });
    expect(t1.state).toBe('CLARIFYING');
    expect(t1.resolved?.resolver_flags).toContain('FX_CONVERSION_CONFIRM');
    expect(fxClient.readContract).toHaveBeenCalled();

    // Turn 2: trusted UI confirms FX conversion -> reaches AWAITING_CONFIRM with fx_quote bound
    const t2 = await orchestrator.submit({
      request_id: 'req-orch-fx',
      turn: 2,
      text: `send $50 ETH to ${ALICE}`,
      segments: [{ text: `send $50 ETH to ${ALICE}`, pasted: false }],
      confirm_fx_conversion: true,
    });
    expect(t2.state).toBe('AWAITING_CONFIRM');
    expect(t2.resolved?.slots.amount?.fx_quote).toBeDefined();

    // Now price moves +5% before user clicks Sign -> confirm() must fail closed and NOT call signer.sign()
    ethPrice = 2100_00000000n;
    const signer: SignerAdapter = {
      kind: 'AnvilTestSigner',
      sign: vi.fn(async () => ({ status: 'REJECTED' as const })),
    };

    const confirmed = await orchestrator.confirm(t2, signer);
    expect(confirmed.state).toBe('DENIED');
    expect(signer.sign).not.toHaveBeenCalled();
  });

  it('verifies derived 6-decimal USDC -> 18-decimal ETH quote at sign time (passes within slippage, blocks on drift)', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    let usdcUsd = 100_000_000n; // $1.00
    const ethUsd = 2000_00000000n; // $2000.00
    const fxClient = {
      readContract: vi.fn(async ({ address }: { address: string }) => {
        if (address === CHAINLINK_FEEDS[11155111]![0]!.address) {
          return [100n, ethUsd, BigInt(nowSec - 30), BigInt(nowSec - 30), 100n] as const;
        }
        return [200n, usdcUsd, BigInt(nowSec - 30), BigInt(nowSec - 30), 200n] as const;
      }),
    };

    const planner = new HardenedLLMClient({ apiKey: 'test-key' });
    planner.setC4Override(() => ({
      version: 'I2.v2',
      mode: 'EXECUTE',
      action: 'TRANSFER_NATIVE',
      slots: {
        recipient: { kind: 'handle', value: '$addr_1' },
        amount: { kind: 'handle', value: '$amt_1' },
        asset: { kind: 'symbol', value: 'ETH' },
        spender: null,
        limit: null,
        expiry: null,
        subject: null,
      },
      ambiguity_flags: [],
    }));

    const settings: Settings = {
      from: ADDR.user,
      chain_id: 11155111,
      limits: [{
        token: 'ETH',
        per_tx: parseEther('1').toString(),
        daily_remaining: parseEther('1').toString(),
        hard_cap: parseEther('10').toString(),
        approve_max: parseEther('1').toString(),
      }],
      path: 'PER_ACTION',
      act_mode: false,
      within_delegation_scope: null,
    };

    const stubs = createStubs({ chain_id: 11155111, addressBook: [{ contact_id: 'alice', label: 'Alice', address: ALICE }], pastCounterparties: [ALICE] });
    const real = createReal({
      sanitizer: new Sanitizer({ addressBook: [{ contact_id: 'alice', label: 'Alice', address: ALICE, provenance: 'ADDRESS_BOOK' }], knownAddresses: [ADDR.user] }),
      resolverEnv: {
        addressBook: [{ contact_id: 'alice', label: 'Alice', address: ALICE }],
        userAddresses: [ADDR.user],
        userAddress: ADDR.user,
        pastCounterparties: [ALICE],
        nowUnixSec: nowSec,
      },
      configuredChain: 'sepolia',
      knownContracts: [],
      getTransaction: async () => null,
      plannerClient: planner,
      fxClient,
    });

    const config: ComponentConfig = {
      sanitizer: 'real',
      understand: 'real',
      assertions: 'stub',
      builder: 'stub',
      verifier: 'stub',
      postVerify: 'stub',
    };

    const registry = createRegistry(config, stubs, real);
    registry.components.verifier = async (payload, assertion_spec, resolved) => ({
      ...fixtures.bundleT1(),
      request_id: resolved.request_id,
      payload,
      assertion_spec,
      verified: true,
    });

    const verifierFn = createFxSignVerifier(fxClient, 11155111);
    const orchestrator = new Orchestrator({
      registry,
      log: makeLog(),
      settings,
      verifyFxQuoteBeforeSign: verifierFn,
    });

    // Turn 1: 50 USDC -> ETH halts with FX_CONVERSION_CONFIRM
    const t1 = await orchestrator.submit({
      request_id: 'req-usdc-eth-orch',
      turn: 1,
      text: `send 50 USDC in ETH to ${ALICE}`,
      segments: [{ text: `send 50 USDC in ETH to ${ALICE}`, pasted: false }],
    });
    expect(t1.state).toBe('CLARIFYING');
    expect(t1.resolved?.slots.amount?.value).toBe(25_000_000_000_000_000n);
    expect(t1.resolved?.slots.amount?.fx_quote?.base_currency).toBe('USDC');

    // Turn 2: confirm -> AWAITING_CONFIRM
    const t2 = await orchestrator.submit({
      request_id: 'req-usdc-eth-orch',
      turn: 2,
      text: `send 50 USDC in ETH to ${ALICE}`,
      segments: [{ text: `send 50 USDC in ETH to ${ALICE}`, pasted: false }],
      confirm_fx_conversion: true,
    });
    expect(t2.state).toBe('AWAITING_CONFIRM');
    const quote = t2.resolved!.slots.amount!.fx_quote!;

    // Within slippage (-0.1% on USDC/USD): sign-time verifier passes
    usdcUsd = 99_900_000n;
    expect(await verifierFn(quote)).toEqual({ ok: true });

    // Beyond slippage (-3% on USDC/USD): confirm() fails closed and never calls signer.sign()
    usdcUsd = 97_000_000n;
    const signer: SignerAdapter = {
      kind: 'AnvilTestSigner',
      sign: vi.fn(async () => ({ status: 'REJECTED' as const })),
    };
    const denied = await orchestrator.confirm(t2, signer);
    expect(denied.state).toBe('DENIED');
    expect(signer.sign).not.toHaveBeenCalled();
  });
});
