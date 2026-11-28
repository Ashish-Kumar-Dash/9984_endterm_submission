import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { ANVIL_CONFIG } from '@acl/config';
import { ADDR } from '@acl/interfaces';
import { AuditLog, Orchestrator, createRegistry, createStubs, type Components, type Settings } from '@acl/orchestrator';
import { DEFAULT_PRIVACY, UserSettings, auditLogOptions, tokenChoices } from '@acl/settings';
import { encodeFunctionData, erc20Abi, parseUnits, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { SettingsApi, defaultSettings, type SettingsApiOptions } from '../src/settings-api.ts';
import { spentToday } from '../src/spent-today.ts';

const TOKENS = tokenChoices(ANVIL_CONFIG);
const USDC = TOKENS.find((t) => t.symbol === 'USDC')!;
const ALL_STUB = { sanitizer: 'stub', understand: 'stub', assertions: 'stub', builder: 'stub', verifier: 'stub', postVerify: 'stub' };
const BOOK = [{ contact_id: 'alice', label: 'Alice', address: ADDR.alice }];

const tmp = () => mkdtempSync(join(tmpdir(), 'acl-ui-settings-'));
const newLog = (dir: string, keepRawText = false) => new AuditLog({ path: join(dir, `audit-${randomUUID()}.db`), keyHex: randomBytes(32).toString('hex'), keepRawText });

function apiAt(path: string, extra: Partial<SettingsApiOptions> = {}) {
  return new SettingsApi({ path, tokens: TOKENS, isBusy: () => false, ...extra });
}

const call = (api: SettingsApi, route: string, body: unknown = {}) => api.handle(`/api/settings/${route}`, typeof body === 'string' ? body : JSON.stringify(body))!;

/** A save body: the current defaults with USDC set to `per_tx` / `daily`, plus whatever `over` replaces. */
const saveBody = (usdc: { per_tx: string; daily: string }, over: Record<string, unknown> = {}) => ({
  permission: 'CONFIRM_ALL',
  limits: [{ token: USDC.token, ...usdc }],
  privacy: DEFAULT_PRIVACY,
  ...over,
});

/**
 * A real Orchestrator on the stub registry. The stub planner and resolver only understand ETH, so `usdc` re-labels the
 * resolved amount as that many USDC (the same digits): what matters here is which limits reach the policy input.
 */
function orchestrator(settings: Settings, log: AuditLog, usdc = false): Orchestrator {
  const stubs = createStubs({ chain_id: 31337, addressBook: BOOK, pastCounterparties: [] });
  const components: Components = !usdc ? stubs : {
    ...stubs,
    understand: async (intake, ctx) => {
      const { intent, resolved } = await stubs.understand(intake, ctx);
      const amount = resolved.slots.amount;
      if (!amount) return { intent, resolved };
      return { intent, resolved: { ...resolved, action: 'TRANSFER_ERC20', slots: { ...resolved.slots, amount: { ...amount, value: amount.value / 10n ** 12n }, asset: { symbol: 'USDC', contractAddress: USDC.token as string } } } };
    },
    builder: (r, ctx) => ({ kind: 'TX', chain_id: 31337, from: ctx.from, calls: [{ to: USDC.token as string, value: '0', data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [r.slots.recipient!.value as Hex, r.slots.amount!.value] }) }] }),
  };
  return new Orchestrator({ registry: createRegistry(ALL_STUB, components), log, settings });
}

const live = (api: SettingsApi) => api.liveSettings({ from: ADDR.user, chain_id: 31337, within_delegation_scope: null, registry_tokens: [USDC.token as string] });

let turn = 0;
async function submit(api: SettingsApi, o: Orchestrator, text: string) {
  expect(api.beginRequest()).toBeNull();
  return o.submit({ request_id: randomUUID(), turn: ++turn, text });
}

describe('loading', () => {
  it('starts from the safe defaults when there is no file, and does not write one', () => {
    const path = join(tmp(), 'settings.json');
    const api = apiAt(path);
    const r = call(api, 'get');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'ok', saved: false, permission: 'CONFIRM_ALL', privacy: DEFAULT_PRIVACY });
    const usdc = (r.body as { tokens: Array<{ symbol: string; per_tx: string; daily: string; per_tx_base: string }> }).tokens.find((t) => t.symbol === 'USDC');
    expect(usdc).toMatchObject({ per_tx: '100', daily: '500', per_tx_base: '100000000' });
    expect(existsSync(path)).toBe(false);
    expect(api.beginRequest()).toBeNull();
  });

  it('reads a saved file back', () => {
    const path = join(tmp(), 'settings.json');
    expect(call(apiAt(path), 'save', saveBody({ per_tx: '50', daily: '200' })).status).toBe(200);
    const again = apiAt(path);
    expect(call(again, 'get').body).toMatchObject({ status: 'ok', saved: true });
    expect(again.current()!.limits.find((l) => l.symbol === 'USDC')).toMatchObject({ per_tx: '50000000', daily: '200000000', hard_cap: '200000000', approve_max: '50000000' });
    expect(() => UserSettings.parse(JSON.parse(readFileSync(path, 'utf8')))).not.toThrow();
  });
});

describe('an invalid file', () => {
  const BAD = '{"version":"US.v1","permission":"YOLO"}';

  it('is reported, never reset, and every request is refused', () => {
    const path = join(tmp(), 'settings.json');
    writeFileSync(path, BAD);
    const api = apiAt(path);
    const r = call(api, 'get');
    expect(r.body).toMatchObject({ status: 'invalid' });
    expect((r.body as { error: string }).error).toMatch(/permission/);
    expect(api.beginRequest()).toEqual({ status: 423, body: { error: 'settings_invalid' } });
    expect(call(api, 'save', saveBody({ per_tx: '1', daily: '1' })).status).toBe(409);
    // Fails closed even if a caller skipped the gate: no limits, confirm everything.
    expect(live(api)).toMatchObject({ path: 'PER_ACTION', act_mode: false, limits: [] });
    expect(readFileSync(path, 'utf8')).toBe(BAD);
  });

  it('is reported when it is not JSON', () => {
    const path = join(tmp(), 'settings.json');
    writeFileSync(path, '{ nope');
    expect(call(apiAt(path), 'get').body).toMatchObject({ status: 'invalid', error: expect.stringMatching(/not valid JSON/) });
  });

  it('is picked up again once the user fixes it by hand', () => {
    const path = join(tmp(), 'settings.json');
    writeFileSync(path, BAD);
    const api = apiAt(path);
    writeFileSync(path, JSON.stringify(defaultSettings(TOKENS)));
    expect(call(api, 'get').body).toMatchObject({ status: 'ok', saved: true });
    expect(api.beginRequest()).toBeNull();
  });

  it('is reset only on request, and the bad file is kept', () => {
    const dir = tmp();
    const path = join(dir, 'settings.json');
    writeFileSync(path, BAD);
    const api = apiAt(path);
    const r = call(api, 'reset');
    expect(r.status).toBe(200);
    const kept = readdirSync(dir).find((f) => f.startsWith('settings.json.invalid-'))!;
    expect(readFileSync(join(dir, kept), 'utf8')).toBe(BAD);
    expect(UserSettings.parse(JSON.parse(readFileSync(path, 'utf8')))).toEqual(defaultSettings(TOKENS));
    expect(api.beginRequest()).toBeNull();
    // A valid file is never reset.
    expect(call(api, 'reset')).toEqual({ status: 409, body: { error: 'not_invalid' } });
  });
});

describe('saving', () => {
  it('validates the request and the result with the settings schema', () => {
    const path = join(tmp(), 'settings.json');
    const api = apiAt(path);
    expect(call(api, 'save', '{ nope').status).toBe(400);
    expect(call(api, 'save', { ...saveBody({ per_tx: '1', daily: '1' }), extra: true }).status).toBe(400);
    expect(call(api, 'save', saveBody({ per_tx: '1e3', daily: '5000' })).body).toMatchObject({ error: 'invalid_amount', field: 'per_tx' });
    expect(call(api, 'save', saveBody({ per_tx: '0.0000001', daily: '5' })).body).toMatchObject({ error: 'invalid_amount' });
    expect(call(api, 'save', { ...saveBody({ per_tx: '1', daily: '1' }), limits: [{ token: ADDR.vendor, per_tx: '1', daily: '1' }] }).body).toMatchObject({ error: 'unknown_token' });
    const over = call(api, 'save', saveBody({ per_tx: '60', daily: '50' }));
    expect(over.status).toBe(400);
    expect(JSON.stringify(over.body)).toMatch(/per-transaction limit is above the daily limit/);
    expect(existsSync(path)).toBe(false);
  });

  it('is refused while a request runs', () => {
    let busy = true;
    const api = apiAt(join(tmp(), 'settings.json'), { isBusy: () => busy });
    expect(call(api, 'save', saveBody({ per_tx: '10', daily: '50' }))).toEqual({ status: 409, body: { error: 'busy' } });
    busy = false;
    expect(call(api, 'save', saveBody({ per_tx: '10', daily: '50' })).status).toBe(200);
  });

  it('lowers a limit straight away but raises one only after an explicit confirm showing old and new', () => {
    const path = join(tmp(), 'settings.json');
    const api = apiAt(path);
    expect(call(api, 'save', saveBody({ per_tx: '50', daily: '500' })).status).toBe(200);

    const r = call(api, 'save', saveBody({ per_tx: '200', daily: '500' }));
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ error: 'confirm_raise', raises: expect.arrayContaining([expect.objectContaining({ symbol: 'USDC', field: 'per_tx', old: '50', new: '200' })]) });
    expect(api.current()!.limits.find((l) => l.symbol === 'USDC')!.per_tx).toBe('50000000');

    expect(call(api, 'save', saveBody({ per_tx: '200', daily: '500' }, { confirm_raise: true })).status).toBe(200);
    expect(api.current()!.limits.find((l) => l.symbol === 'USDC')!.per_tx).toBe('200000000');
  });

  it('refuses the options that cannot work yet, even when posted directly', () => {
    const path = join(tmp(), 'settings.json');
    const api = apiAt(path);
    for (const over of [
      { permission: 'CONFIRM_ABOVE_LIMIT' },
      { permission: 'SESSION_AUTO' },
      { privacy: { ...DEFAULT_PRIVACY, model: 'REMOTE_WITH_PREVIEW' } },
    ]) {
      const r = call(api, 'save', saveBody({ per_tx: '10', daily: '50' }, over));
      expect(r.status).toBe(400);
      expect(r.body).toMatchObject({ error: 'not_available', reason: expect.any(String) });
    }
    expect(existsSync(path)).toBe(false);
    expect(api.current()!.permission).toBe('CONFIRM_ALL');
  });

  it('keeps a preset the file already has, so saving limits does not silently change it', () => {
    const path = join(tmp(), 'settings.json');
    writeFileSync(path, JSON.stringify({ ...defaultSettings(TOKENS), permission: 'SESSION_AUTO' }));
    const api = apiAt(path);
    expect(call(api, 'save', saveBody({ per_tx: '10', daily: '50' }, { permission: 'SESSION_AUTO' })).status).toBe(200);
    expect(api.current()!.permission).toBe('SESSION_AUTO');
  });

  describe('the automatic presets need a live delegation (docs/session-permissions.md, Decision 4)', () => {
    const live: { live: boolean; reason: string | null } = { live: true, reason: null };
    const none = { live: false, reason: 'Grant a session permission first.' };

    it('are offered, and saved, while a delegation is live', () => {
      const path = join(tmp(), 'settings.json');
      const api = apiAt(path, { delegation: () => live });
      expect((call(api, 'get').body as { not_available: { permission: object } }).not_available.permission).toEqual({});
      for (const permission of ['CONFIRM_ABOVE_LIMIT', 'SESSION_AUTO']) {
        expect(call(api, 'save', saveBody({ per_tx: '10', daily: '50' }, { permission })).status).toBe(200);
        expect(api.current()!.permission).toBe(permission);
      }
    });

    it('are refused with the reason while none is live', () => {
      const api = apiAt(join(tmp(), 'settings.json'), { delegation: () => none });
      expect((call(api, 'get').body as { not_available: { permission: Record<string, string> } }).not_available.permission).toEqual({ CONFIRM_ABOVE_LIMIT: none.reason, SESSION_AUTO: none.reason });
      expect(call(api, 'save', saveBody({ per_tx: '10', daily: '50' }, { permission: 'SESSION_AUTO' })).body).toMatchObject({ error: 'not_available', reason: none.reason });
    });

    it('is not asked while the server is still starting: the first snapshot is confirm-all until a request begins', () => {
      // Found running the app: a saved SESSION_AUTO made the constructor ask before the server knew the account.
      const path = join(tmp(), 'settings.json');
      writeFileSync(path, JSON.stringify({ ...defaultSettings(TOKENS), permission: 'SESSION_AUTO' }));
      const api = apiAt(path, { delegation: () => { throw new ReferenceError('account is not initialised yet'); } });
      const view = api.liveSettings({ from: ADDR.user, chain_id: 31337, within_delegation_scope: null });
      expect([view.path, view.act_mode]).toEqual(['PER_ACTION', false]);
    });

    it('a saved automatic preset acts as confirm-all once the delegation ends, and the file keeps it', () => {
      const path = join(tmp(), 'settings.json');
      let state = live;
      const api = apiAt(path, { delegation: () => state });
      call(api, 'save', saveBody({ per_tx: '10', daily: '50' }, { permission: 'SESSION_AUTO' }));
      const view = api.liveSettings({ from: ADDR.user, chain_id: 31337, within_delegation_scope: null });
      api.beginRequest();
      expect([view.path, view.act_mode]).toEqual(['SESSION', true]);
      state = none;
      api.beginRequest();
      expect([view.path, view.act_mode]).toEqual(['PER_ACTION', false]);
      expect(api.current()!.permission).toBe('SESSION_AUTO');
      expect(call(api, 'get').body).toMatchObject({ effective_permission: 'CONFIRM_ALL', permission_note: none.reason });
    });
  });

  it('allows Tor broadcast setting and defaults tor_proxy when saved via UI', () => {
    const path = join(tmp(), 'settings.json');
    writeFileSync(path, JSON.stringify({ ...defaultSettings(TOKENS), privacy: { ...DEFAULT_PRIVACY, broadcast: 'TOR' }, tor_proxy: 'socks5h://127.0.0.1:9050' }));
    const api = apiAt(path);
    expect(api.beginRequest()).toBeNull();
    expect(call(api, 'save', saveBody({ per_tx: '10', daily: '50' }, { privacy: { ...DEFAULT_PRIVACY, broadcast: 'TOR' } })).status).toBe(200);
    expect(api.current()!.privacy.broadcast).toBe('TOR');
    expect(api.current()!.tor_proxy).toBe('socks5h://127.0.0.1:9050');
  });

  describe('torRequired keeps Tor enabled in Settings while Tier 2 + account proofs is active', () => {
    const REASON = 'Tor stays enabled in Settings while Tier 2 + account proofs is active.';

    it('shows TOR in get, privacy(), and liveSettings while preserving saved DIRECT on disk for other layers', () => {
      const path = join(tmp(), 'settings.json');
      let required = false;
      const api = apiAt(path, { torRequired: () => ({ required, reason: REASON }) });
      const view = live(api);

      // Otherwise keeps DIRECT (like it was earlier).
      expect(call(api, 'get').body).toMatchObject({ privacy: { broadcast: 'DIRECT' }, broadcast_note: null, not_available: { broadcast: {} } });
      expect(api.privacy().broadcast).toBe('DIRECT');
      expect(view.privacy!.broadcast).toBe('DIRECT');

      // Enabling Tier 2 + account proofs flips Settings, privacy(), and snapshot to TOR and locks DIRECT.
      required = true;
      api.syncEffective();
      expect(call(api, 'get').body).toMatchObject({
        privacy: { broadcast: 'TOR' },
        broadcast_note: expect.stringContaining('saved choice for other layers: Directly to the network node'),
        not_available: { broadcast: { DIRECT: REASON } },
      });
      expect(api.privacy().broadcast).toBe('TOR');
      expect(view.privacy!.broadcast).toBe('TOR');

      // Refuses switching directly to DIRECT while Tier 2 + account proofs is active.
      const refused = call(api, 'save', saveBody({ per_tx: '10', daily: '50' }, { privacy: { ...DEFAULT_PRIVACY, broadcast: 'DIRECT' } }));
      expect(refused.status).toBe(400);
      expect(refused.body).toMatchObject({ error: 'not_available', field: 'broadcast', value: 'DIRECT', reason: REASON });

      // Saving unrelated limits keeps TOR active now while preserving saved DIRECT for other layers.
      expect(call(api, 'save', saveBody({ per_tx: '25', daily: '50' }, { privacy: { ...DEFAULT_PRIVACY, broadcast: 'TOR' } })).status).toBe(200);
      expect(api.current()!.privacy.broadcast).toBe('DIRECT');
      expect(api.privacy().broadcast).toBe('TOR');
      expect(view.privacy!.broadcast).toBe('TOR');

      // Leaving Tier 2 + account proofs restores saved DIRECT immediately.
      required = false;
      api.syncEffective();
      expect(call(api, 'get').body).toMatchObject({ privacy: { broadcast: 'DIRECT' }, broadcast_note: null, not_available: { broadcast: {} } });
      expect(api.privacy().broadcast).toBe('DIRECT');
      expect(view.privacy!.broadcast).toBe('DIRECT');
    });

    it('keeps TOR after leaving Tier 2 + account proofs if the user explicitly saved TOR earlier', () => {
      const path = join(tmp(), 'settings.json');
      let required = false;
      const api = apiAt(path, { torRequired: () => ({ required, reason: REASON }) });
      expect(call(api, 'save', saveBody({ per_tx: '10', daily: '50' }, { privacy: { ...DEFAULT_PRIVACY, broadcast: 'TOR' } })).status).toBe(200);

      required = true;
      api.syncEffective();
      expect(api.privacy().broadcast).toBe('TOR');

      required = false;
      api.syncEffective();
      expect(api.privacy().broadcast).toBe('TOR');
      expect(api.current()!.privacy.broadcast).toBe('TOR');
    });

    it('fails closed during constructor startup if torRequired throws before initialization completes', () => {
      const api = apiAt(join(tmp(), 'settings.json'), {
        torRequired: () => {
          throw new ReferenceError('backendManager not initialised yet');
        },
      });
      expect(live(api).privacy!.broadcast).toBe('DIRECT');
    });
  });
});

describe('the orchestrator view', () => {
  it('is read-only', () => {
    const settings = live(apiAt(join(tmp(), 'settings.json')));
    expect(() => { (settings as { limits: unknown }).limits = []; }).toThrow(TypeError);
    expect(() => { (settings as { path: string }).path = 'SESSION'; }).toThrow(TypeError);
    expect(() => { (settings.limits as unknown[]).push({}); }).toThrow(TypeError);
  });

  it('carries the limits into PolicyInput: 150 USDC halts at a 100 per-transaction limit and passes after raising it to 200', async () => {
    const dir = tmp();
    const api = apiAt(join(dir, 'settings.json'));
    // One orchestrator for both requests: a saved change applies from the next request without rebuilding it.
    const o = orchestrator(live(api), newLog(dir), true);

    const before = await submit(api, o, 'Send 150 ETH to Alice');
    expect(before.verdict?.status).toBe('HALT_CLARIFY');
    expect(before.verdict?.outcomes).toContainEqual(expect.objectContaining({ rule_id: 'R4', status: 'HALT_CLARIFY' }));

    expect(call(api, 'save', saveBody({ per_tx: '200', daily: '500' }, { confirm_raise: true })).status).toBe(200);
    const after = await submit(api, o, 'Send 150 ETH to Alice');
    expect(after.verdict?.status).not.toBe('HALT_CLARIFY');
    expect(after.verdict?.outcomes).not.toContainEqual(expect.objectContaining({ rule_id: 'R4', status: 'HALT_CLARIFY' }));
    expect(after.verdict?.outcomes).not.toContainEqual(expect.objectContaining({ rule_id: 'R4', status: 'BLOCK_VIOLATION' }));
  });

  it('takes daily_remaining from what was sent today', async () => {
    const dir = tmp();
    const log = newLog(dir);
    const id = randomUUID();
    const data = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [ADDR.alice as Hex, parseUnits('450', 6)] });
    log.append({ request_id: id, event: 'signed', data: { signer: 'test', payload: { kind: 'TX', chain_id: 31337, from: ADDR.user, calls: [{ to: USDC.token, value: '0', data }] } } });
    log.append({ request_id: id, event: 'on_chain', data: { tx_hash: `0x${'11'.repeat(32)}`, block: '0x1' } });
    // Signed but never mined: not counted.
    log.append({ request_id: randomUUID(), event: 'signed', data: { signer: 'test', payload: { kind: 'TX', chain_id: 31337, from: ADDR.user, calls: [{ to: USDC.token, value: '0', data }] } } });
    expect(spentToday(log).get((USDC.token as string).toLowerCase())).toBe(parseUnits('450', 6));

    const api = apiAt(join(dir, 'settings.json'), { spentToday: () => spentToday(log) });
    const o = orchestrator(live(api), log, true);
    // 100 is within the 100 per-transaction limit but over the 50 left of today's 500.
    const r = await submit(api, o, 'Send 100 ETH to Alice');
    expect(live(api).limits.find((l) => l.token === USDC.token)?.daily_remaining).toBe(parseUnits('50', 6).toString());
    expect(r.verdict?.outcomes).toContainEqual(expect.objectContaining({ rule_id: 'R4', status: 'HALT_CLARIFY' }));
    expect((call(api, 'get').body as { tokens: Array<{ symbol: string; spent_today: string }> }).tokens.find((t) => t.symbol === 'USDC')?.spent_today).toBe('450');
  });
});

describe('transcripts', () => {
  const TEXT = 'Send 0.01 ETH to Alice';
  const received = (log: AuditLog, request_id: string) => log.eventsAfter(request_id, 0, 50).find((e) => e.event.event === 'request.received')?.event.data;

  it('ON keeps the request text; OFF keeps only the keyed hash', async () => {
    const dir = tmp();
    const api = apiAt(join(dir, 'settings.json'));
    const offLog = new AuditLog({ path: join(dir, 'off.db'), keyHex: randomBytes(32).toString('hex'), ...auditLogOptions(api.privacy()) });
    const off = await submit(api, orchestrator(live(api), offLog), TEXT);
    expect(received(offLog, off.request_id)).toEqual({ text_hash: offLog.textHash(TEXT) });

    let saved = 0;
    const api2 = apiAt(join(dir, 'settings2.json'), { onSaved: () => { saved++; } });
    expect(call(api2, 'save', { permission: 'CONFIRM_ALL', limits: [], privacy: { ...DEFAULT_PRIVACY, transcripts: 'ON' } }).status).toBe(200);
    expect(saved).toBe(1);
    const onLog = new AuditLog({ path: join(dir, 'on.db'), keyHex: randomBytes(32).toString('hex'), ...auditLogOptions(api2.privacy()) });
    const on = await submit(api2, orchestrator(live(api2), onLog), TEXT);
    expect(received(onLog, on.request_id)).toEqual({ text_hash: onLog.textHash(TEXT), text: TEXT });
  });
});
