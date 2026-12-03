import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ADDR } from '@acl/interfaces';
import { containsSecret } from '@acl/sanitizer';
import type { PreferenceContact } from '@acl/settings';
import { PreferencesApi, type CompileModel } from '../src/preferences-api.ts';

const MORGAN = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';
const TOKENS = [{ token: 'ETH' as const, symbol: 'ETH', decimals: 18 }, { token: ADDR.usdc, symbol: 'USDC', decimals: 6 }];
const SEED = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** A scripted model: answers the way a model reading "never pay morgan 2 any eth" should, by option id only. */
function scripted(answer: (optionsText: string) => unknown): CompileModel & { calls: number; seen: string[] } {
  const fn = (async ({ messages }) => {
    fn.calls++;
    fn.seen.push(messages.map((m) => m.content).join('\n'));
    return answer(messages[1]!.content);
  }) as CompileModel & { calls: number; seen: string[] };
  fn.calls = 0;
  fn.seen = [];
  return fn;
}
const contactOption = (text: string, label: string) => new RegExp(`- (contact_\\d+): contact named "${label}"`).exec(text)![1];

function setup(opts: { model?: CompileModel | undefined; contacts?: PreferenceContact[]; busy?: boolean; file?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'prefs-api-'));
  dirs.push(dir);
  const path = join(dir, 'preferences.json');
  if (opts.file !== undefined) writeFileSync(path, opts.file);
  const contacts = opts.contacts ?? [{ contact_id: 'alice', label: 'Alice', address: ADDR.alice }, { contact_id: 'morgan-2', label: 'Morgan 2', address: MORGAN }];
  const api = new PreferencesApi({
    path,
    tokens: () => TOKENS,
    contacts: () => contacts,
    isBusy: () => opts.busy ?? false,
    model: 'model' in opts ? opts.model : scripted((t) => ({ rules: [{ effect: 'BLOCK', counterparty: contactOption(t, 'Morgan 2'), asset: 'ETH', above: 'NONE' }] })),
    containsSecret: (t) => containsSecret(t),
  });
  return { api, path, contacts };
}
const post = async (api: PreferencesApi, route: string, body: unknown) => (await api.handle(`/api/preferences/${route}`, JSON.stringify(body)))!;

describe('PreferencesApi', () => {
  it('compile shows a draft and stores nothing; accept stores exactly that draft; the engine then enforces it', async () => {
    const { api, path } = setup();
    const c = await post(api, 'compile', { text: "don't let morgan2 have any ether" });
    expect(c.status).toBe(200);
    const draft = c.body as { draft_id: string; rules: Array<{ plain: string; warnings: string[] }> };
    expect(draft.rules).toEqual([{ plain: 'Never send any ETH to Morgan 2 (0x90F7…b906).', effect: 'BLOCK', warnings: [] }]);
    expect(api.enforced()).toEqual([]);

    const a = await post(api, 'accept', { draft_id: draft.draft_id });
    expect(a.status).toBe(200);
    expect(JSON.parse(readFileSync(path, 'utf8')).rules[0].text).toBe("don't let morgan2 have any ether");
    const [enforced] = api.enforced();
    expect(enforced).toMatchObject({ effect: 'BLOCK', counterparties: [MORGAN], token: 'ETH', above: null });
    // R18 itself is tested in @acl/policy and end to end in @acl/orchestrator (preferences.test.ts).

    // The same draft cannot be accepted twice.
    expect((await post(api, 'accept', { draft_id: draft.draft_id })).status).toBe(404);
  });

  it('the model sees names and option ids, not contact addresses', async () => {
    const model = scripted(() => ({ rules: [] }));
    const { api } = setup({ model });
    await post(api, 'compile', { text: 'never pay alice' });
    expect(model.seen[0]).toContain('contact named "Alice"');
    expect(model.seen[0]).not.toContain(ADDR.alice);
  });

  it('never sends a seed phrase to the model, and keeps nothing', async () => {
    const model = scripted(() => ({ rules: [] }));
    const { api } = setup({ model });
    const r = await post(api, 'compile', { text: `never pay alice ${SEED}` });
    expect(r.status).toBe(400);
    expect((r.body as { error: string }).error).toBe('secret');
    expect(model.calls).toBe(0);
  });

  it('a model answer outside the grammar is refused, not guessed', async () => {
    const { api } = setup({ model: scripted(() => ({ rules: [{ effect: 'BLOCK', counterparty: ADDR.attacker, asset: 'ETH', above: 'NONE' }] })) });
    expect((await post(api, 'compile', { text: 'never pay alice' })).status).toBe(502);
  });

  it('a model that throws gives an error, not a rule', async () => {
    const { api } = setup({ model: async () => { throw new Error('llama-server down'); } });
    expect((await post(api, 'compile', { text: 'never pay alice' })).status).toBe(502);
  });

  it('without a model, nothing new is compiled but stored rules keep applying', async () => {
    const stored = { version: 'UP.v1', rules: [{ id: 'p-1', text: 'never pay alice', rule: { effect: 'BLOCK', counterparty: { kind: 'CONTACT', contact_id: 'alice', label: 'Alice', address: ADDR.alice }, asset: 'ANY', above: null }, added_at: '2026-11-17T00:00:00.000Z' }] };
    const { api } = setup({ model: undefined, file: JSON.stringify(stored) });
    expect((await post(api, 'compile', { text: 'never pay bob' })).status).toBe(503);
    expect(api.enforced()).toEqual([{ id: 'p-1', effect: 'BLOCK', counterparties: [ADDR.alice], token: null, above: null }]);
  });

  it('removing needs confirm and is refused while a request runs', async () => {
    const stored = { version: 'UP.v1', rules: [{ id: 'p-1', text: 'x', rule: { effect: 'BLOCK', counterparty: { kind: 'ANYONE' }, asset: 'ETH', above: '1' }, added_at: '' }] };
    const busy = setup({ busy: true, file: JSON.stringify(stored) });
    expect((await post(busy.api, 'remove', { id: 'p-1', confirm: true })).status).toBe(409);
    const idle = setup({ file: JSON.stringify(stored) });
    expect((await post(idle.api, 'remove', { id: 'p-1' })).body).toEqual({ error: 'confirm_remove' });
    expect((await post(idle.api, 'remove', { id: 'p-1', confirm: true })).status).toBe(200);
    expect(idle.api.enforced()).toEqual([]);
  });

  it('an unreadable file refuses every request instead of skipping the user\'s blocks', async () => {
    const { api } = setup({ file: '{"version":"UP.v1","rules":[{"id":"BAD ID"}]}' });
    expect(api.beginRequest()).toEqual({ status: 423, body: { error: 'preferences_invalid' } });
    expect(api.usable()).toBe(false);
    expect(((await post(api, 'get', {})).body as { status: string }).status).toBe('invalid');
  });

  it('follows a contact that was re-pointed after the rule was accepted', async () => {
    const contacts: PreferenceContact[] = [{ contact_id: 'alice', label: 'Alice', address: ADDR.alice }];
    const stored = { version: 'UP.v1', rules: [{ id: 'p-1', text: 'never pay alice', rule: { effect: 'BLOCK', counterparty: { kind: 'CONTACT', contact_id: 'alice', label: 'Alice', address: ADDR.alice }, asset: 'ETH', above: null }, added_at: '' }] };
    const { api } = setup({ contacts, file: JSON.stringify(stored) });
    contacts[0]!.address = ADDR.vendor;
    expect(api.enforced()[0]!.counterparties).toEqual([ADDR.alice, ADDR.vendor]);
  });
});

