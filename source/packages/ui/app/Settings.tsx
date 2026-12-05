import { ArrowRight, Cpu, GasPump, GearSix, Gauge, House, Key, Moon, PenNib, Sun, ShieldCheck, SlidersHorizontal, Wallet, Warning, X, type Icon } from '@phosphor-icons/react';
import { motion } from 'motion/react';
import { useCallback, useEffect, useId, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import type { PermissionItem, PermissionsView } from './api.ts';
import { GAS_MODES, type GasMode } from './gas.ts';
import { ChainLoader, MiniChain } from './Loader.tsx';
import { IndependenceList } from './Independence.tsx';
import type { IndependenceRow } from './independence.ts';
import { forgetLegacyPreferences, legacyPreferences, preferencesApi, type CompiledDraft, type PreferencesView } from './preferences.ts';
import { defaultWallet, setDefaultWallet, wallets } from './wallet.ts';

/**
 * The Settings panel: how transactions are signed, limits per token, privacy (docs/user-settings.md). Reads and writes
 * only through /api/settings/* (src/settings-api.ts), which validates every save; this component never decides what is
 * allowed. Options the app cannot honour yet are shown, disabled, with the server's reason.
 */

type Preset = 'CONFIRM_ALL' | 'CONFIRM_ABOVE_LIMIT' | 'SESSION_AUTO';
interface Privacy { model: 'LOCAL_ONLY' | 'REMOTE_WITH_PREVIEW'; broadcast: 'DIRECT' | 'TOR'; transcripts: 'OFF' | 'ON' }
interface TokenRow {
  token: string;
  symbol: string;
  decimals: number;
  per_tx: string | null;
  daily: string | null;
  per_tx_base: string | null;
  daily_base: string | null;
  spent_today: string;
  spent_today_base: string;
}
interface Common {
  path: string;
  not_available: { permission: Partial<Record<Preset, string>>; model: Partial<Record<Privacy['model'], string>>; broadcast: Partial<Record<Privacy['broadcast'], string>> };
  spent_today_note: string;
}
type Loaded = (Common & { status: 'ok'; saved: boolean; permission: Preset; effective_permission?: Preset; permission_note?: string | null; privacy: Privacy; preSignSimulation: 'AUTO' | 'ON' | 'OFF'; trafficJitter: 'OFF' | 'ON'; walletRoute?: WalletRoute; tokens: TokenRow[] }) | (Common & { status: 'invalid'; error: string });
interface Raise { symbol: string; field: 'per_tx' | 'daily' | 'hard_cap' | 'approve_max'; old: string | null; new: string }
type WalletRoute = 'WALLET_DEFAULT' | 'GATEWAY_ONLY';
interface Draft { permission: Preset; privacy: Privacy; preSignSimulation: 'AUTO' | 'ON' | 'OFF'; trafficJitter: 'OFF' | 'ON'; walletRoute: WalletRoute; limits: Record<string, { per_tx: string; daily: string }> }

const PRESETS: ReadonlyArray<[Preset, string, string]> = [
  ['CONFIRM_ALL', 'Confirm every transaction', 'Every transaction opens your wallet, and nothing is signed until you approve it there.'],
  ['CONFIRM_ABOVE_LIMIT', 'Sign small amounts automatically', 'Amounts up to a limit you set would be signed without asking; anything above it goes to your wallet.'],
  ['SESSION_AUTO', 'Sign automatically within my limits', 'Everything inside your session permission and per-transaction limit is signed by the session key without asking.'],
];
const FIELD_LABEL: Record<Raise['field'], string> = { per_tx: 'Per transaction', daily: 'Per day', hard_cap: 'Hard cap', approve_max: 'Approval maximum' };

/** Whole units as typed ("0.25") to base units, as the server parses them; null when it would refuse the value. */
function toBase(text: string, decimals: number): string | null {
  const t = text.trim();
  if (!/^\d{1,30}(\.\d+)?$/.test(t)) return null;
  const [whole = '0', frac = ''] = t.split('.');
  if (frac.length > decimals) return null;
  return (BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0') || '0')).toString();
}

const ERRORS: Record<string, string> = {
  busy: 'A request is still running. Save again when it finishes.',
  settings_invalid: 'The settings file is invalid. Fix it or reset it first.',
  invalid_amount: 'One of the amounts is not a number this token can hold.',
  unknown_token: 'That token is not on this network.',
  write_failed: 'The settings file could not be written.',
};

async function post(token: string, route: string, body: unknown = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(route.startsWith('/') ? route : `/api/settings/${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-ef-token': token },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

function draftFrom(s: Extract<Loaded, { status: 'ok' }>): Draft {
  return { permission: s.permission, privacy: { ...s.privacy }, preSignSimulation: s.preSignSimulation ?? 'AUTO', trafficJitter: s.trafficJitter ?? 'OFF', walletRoute: s.walletRoute ?? 'WALLET_DEFAULT', limits: Object.fromEntries(s.tokens.map((t) => [t.token, { per_tx: t.per_tx ?? '', daily: t.daily ?? '' }])) };
}

export function Settings({ token, open, onClose, onNewConversation, onAppRequest, theme, onToggleTheme, gas, onGas }: { token: string; open: boolean; onClose: () => void; onNewConversation: () => void; onAppRequest?: (request_id: string, label: string) => void; theme: 'light' | 'dark'; onToggleTheme: (e: MouseEvent<HTMLButtonElement>) => void; gas: GasMode; onGas: (g: GasMode) => void }) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [raises, setRaises] = useState<Raise[] | null>(null);
  const [message, setMessage] = useState<{ tone: 'ok' | 'bad'; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const titleId = useId();
  const closeRef = useRef<HTMLButtonElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    try {
      const r = await post(token, 'get');
      if (r.status !== 200) throw new Error();
      const s = r.body as unknown as Loaded;
      setLoaded(s);
      setDraft(s.status === 'ok' ? draftFrom(s) : null);
    } catch {
      setMessage({ tone: 'bad', text: 'Could not reach the local server.' });
    }
  }, [token]);

  // Read through a ref, so a parent that passes a new function on every render does not reload the panel.
  const closeFn = useRef(onClose);
  closeFn.current = onClose;

  useEffect(() => {
    if (!open) return;
    setRaises(null);
    setMessage(null);
    void load();
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') closeFn.current(); };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [open, load]);

  const save = useCallback(async (confirmRaise: boolean) => {
    if (!draft || loaded?.status !== 'ok') return;
    setSaving(true);
    setMessage(null);
    try {
      const limits = loaded.tokens
        .map((t) => ({ token: t.token, ...draft.limits[t.token]! }))
        // A token left empty keeps what the file has (or stays without a limit).
        .filter((l) => l.per_tx.trim() !== '' || l.daily.trim() !== '');
      const r = await post(token, 'save', { permission: draft.permission, limits, privacy: draft.privacy, preSignSimulation: draft.preSignSimulation, trafficJitter: draft.trafficJitter, walletRoute: draft.walletRoute, ...(confirmRaise ? { confirm_raise: true } : {}) });
      if (r.status === 200) {
        const transcriptsChanged = draft.privacy.transcripts !== loaded.privacy.transcripts;
        const next = r.body.settings as Loaded;
        setLoaded(next);
        if (next.status === 'ok') setDraft(draftFrom(next));
        setRaises(null);
        setMessage({ tone: 'ok', text: transcriptsChanged ? 'Saved. A new conversation starts with your next request.' : 'Saved. It applies from your next request.' });
        if (transcriptsChanged) onNewConversation();
      } else if (r.status === 409 && r.body.error === 'confirm_raise') {
        setRaises(r.body.raises as Raise[]);
      } else {
        const issues = r.body.issues as Array<{ message?: string } | string> | undefined;
        const detail = typeof r.body.reason === 'string' ? r.body.reason : issues?.length ? issues.map((i) => (typeof i === 'string' ? i : i.message)).join(' ') : ERRORS[String(r.body.error)];
        setRaises(null);
        setMessage({ tone: 'bad', text: detail ?? 'The settings were not saved.' });
      }
    } catch {
      setMessage({ tone: 'bad', text: 'Could not reach the local server. Nothing was saved.' });
    } finally {
      setSaving(false);
    }
  }, [draft, loaded, token, onNewConversation]);

  const reset = useCallback(async () => {
    setSaving(true);
    try {
      const r = await post(token, 'reset');
      if (r.status !== 200) setMessage({ tone: 'bad', text: ERRORS[String(r.body.error)] ?? 'The settings were not reset.' });
      else {
        setMessage({ tone: 'ok', text: `Reset to the safe defaults. Your old file was kept as ${String(r.body.kept)}.` });
        await load();
      }
    } catch {
      setMessage({ tone: 'bad', text: 'Could not reach the local server.' });
    } finally {
      setSaving(false);
    }
  }, [token, load]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 grid place-items-center [perspective:1600px] sm:p-6" role="presentation">
      <div className="absolute inset-0 bg-black/55 backdrop-blur-[3px]" onClick={onClose} aria-hidden />
      <motion.div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        initial={{ opacity: 0, rotateX: 14, y: 28, scale: 0.97 }}
        animate={{ opacity: 1, rotateX: 0, y: 0, scale: 1 }}
        transition={{ type: 'spring', stiffness: 190, damping: 24 }}
        className="relative flex h-[100dvh] w-full max-w-[1120px] flex-col overflow-hidden bg-[image:var(--bg-grad)] shadow-2xl sm:h-[min(900px,calc(100dvh-48px))] sm:rounded-2xl sm:ring-1 sm:ring-line"
      >
        <div className="flex h-16 shrink-0 items-center gap-3 border-b border-line bg-panel px-4 sm:px-6">
          <span className="grid size-9 place-items-center rounded-xl bg-ink text-bg" aria-hidden><GearSix size={18} weight="bold" /></span>
          <div className="min-w-0">
            <h2 id={titleId} className="text-base leading-tight font-semibold">Settings</h2>
            <p className="truncate text-xs text-ink-3">How this app signs, what it may spend, and what it keeps private</p>
          </div>
          <button onClick={onToggleTheme} className="ml-auto grid size-10 place-items-center rounded-lg text-ink-2 hover:bg-raised hover:text-ink" aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`} title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}>
            {theme === 'dark' ? <Sun size={18} /> : <Moon size={18} />}
          </button>
          <button ref={closeRef} onClick={onClose} className="grid size-10 place-items-center rounded-lg text-ink-2 hover:bg-raised hover:text-ink" aria-label="Close settings">
            <X size={18} />
          </button>
        </div>

        <div className="flex min-h-0 flex-1">
        {loaded?.status === 'ok' && draft && !raises && <SettingsNav body={bodyRef} />}
        <div ref={bodyRef} className="scroll-thin min-h-0 flex-1 overflow-y-auto px-4 py-6 sm:px-8">
        <div className="mx-auto max-w-[720px]">
          {!loaded && !message && <div aria-busy="true" className="flex justify-center py-10"><ChainLoader label="Loading settings…" /></div>}
          {!loaded && message && (
            <div role="alert" className="flex flex-wrap items-center gap-3 text-sm">
              <p className="text-bad">{message.text}</p>
              <button onClick={() => { setMessage(null); void load(); }} className="min-h-9 rounded-lg border border-line px-3 text-sm text-ink hover:bg-raised">Try again</button>
            </div>
          )}

          {loaded?.status === 'invalid' && (
            <div className="rounded-xl border border-bad/40 p-4">
              <p className="flex items-center gap-2 text-sm font-medium text-bad"><Warning size={16} aria-hidden /> Your settings file is invalid</p>
              <p className="mt-2 text-sm text-ink-2">Requests are refused until it is fixed. Nothing was changed or reset.</p>
              <p className="mt-3 break-words rounded-lg bg-raised p-3 font-mono text-xs text-ink">{loaded.error}</p>
              <p className="mt-2 break-all text-xs text-ink-3">{loaded.path}</p>
              <div className="mt-4 flex flex-wrap gap-2">
                <button disabled={saving} onClick={() => void load()} className="min-h-10 rounded-lg border border-line px-3 text-sm text-ink hover:bg-raised disabled:opacity-50">I fixed it, check again</button>
                <button disabled={saving} onClick={() => void reset()} className="min-h-10 rounded-lg bg-accent px-3 text-sm font-medium text-on-accent hover:opacity-90 disabled:opacity-50">Reset to safe defaults</button>
              </div>
              <p className="mt-2 text-xs text-ink-3">Reset keeps your old file next to the new one, so nothing is lost.</p>
            </div>
          )}

          {loaded?.status === 'ok' && draft && (
            raises ? (
              <RaiseConfirm raises={raises} saving={saving} onBack={() => setRaises(null)} onConfirm={() => void save(true)} />
            ) : (
              <div className="flex flex-col gap-5">
                {!loaded.saved && <p className="rounded-xl border border-warn/40 bg-warn/5 px-4 py-3 text-sm text-ink-2">These are the safe defaults. They are not saved yet; saving writes them to <span className="break-all font-mono text-xs">{loaded.path}</span>.</p>}

                <IndependenceCheck token={token} />

                <DefaultWallet />

                <GasSpeed gas={gas} onGas={onGas} />

                <Section title="How transactions are signed">
                  <div className="flex flex-col gap-2" role="radiogroup" aria-label="How transactions are signed">
                    {PRESETS.map(([id, label, text]) => {
                      const reason = loaded.not_available.permission[id];
                      // A preset already in the file (set with `pnpm settings`) stays selectable so saving does not change it.
                      const locked = !!reason && loaded.permission !== id;
                      return (
                        <Choice key={id} name="permission" checked={draft.permission === id} disabled={locked} label={label} text={text} unavailable={reason} onSelect={() => setDraft({ ...draft, permission: id })} />
                      );
                    })}
                  </div>
                  {draft.permission !== 'CONFIRM_ALL' && loaded.effective_permission === 'CONFIRM_ALL' && (
                    <p className="mt-2 text-xs text-warn">Saved, but not in effect: every transaction still opens your wallet. {loaded.permission_note ?? ''}</p>
                  )}
                </Section>

                <Permissions token={token} onAppRequest={(id, label) => { onAppRequest?.(id, label); onClose(); }} />

                <Section title="Limits per token" text="Anything above a limit is stopped and you are asked. The daily limit is also the most one transfer can ever be, and an approval can never exceed the per-transaction limit.">
                  <div className="flex flex-col gap-3">
                    {loaded.tokens.map((t) => (
                      <TokenLimits key={t.token} row={t} value={draft.limits[t.token]!} onChange={(v) => setDraft({ ...draft, limits: { ...draft.limits, [t.token]: v } })} />
                    ))}
                  </div>
                  <p className="mt-2 text-xs text-ink-3">{loaded.spent_today_note}</p>
                </Section>

                <Section title="Privacy">
                  <div className="flex flex-col gap-5">
                    <Group label="Where the language model runs">
                      <Choice name="model" checked={draft.privacy.model === 'LOCAL_ONLY'} label="Only on this computer" text="Your requests never leave this machine to reach a model." onSelect={() => setDraft({ ...draft, privacy: { ...draft.privacy, model: 'LOCAL_ONLY' } })} />
                      <Choice name="model" checked={draft.privacy.model === 'REMOTE_WITH_PREVIEW'} disabled={loaded.privacy.model !== 'REMOTE_WITH_PREVIEW'} label="A remote model, with a preview" text="You would approve a preview of each request before it is sent to a remote provider." unavailable={loaded.not_available.model.REMOTE_WITH_PREVIEW} onSelect={() => setDraft({ ...draft, privacy: { ...draft.privacy, model: 'REMOTE_WITH_PREVIEW' } })} />
                      {draft.privacy.model === 'REMOTE_WITH_PREVIEW' && <p className="text-xs text-warn">Your settings file allows a remote model, but the app only runs one on this computer.</p>}
                    </Group>
                    <Group label="How transactions are sent">
                      <Choice name="broadcast" checked={draft.privacy.broadcast === 'DIRECT'} label="Directly to the network node" text="The node you connect to sees your IP address when a transaction is sent." onSelect={() => setDraft({ ...draft, privacy: { ...draft.privacy, broadcast: 'DIRECT' } })} />
                      <Choice name="broadcast" checked={draft.privacy.broadcast === 'TOR'} label="Through Tor (strict fail-closed)" text="Sends this app's own RPC traffic (reads, and automatic payments' broadcasts) through local Tor SOCKS5 (socks5h://127.0.0.1:9050) with timing jitter, on new circuits for each account you connect. If Tor is unreachable, requests fail closed and never fall back to direct. Transactions you sign in MetaMask go through Tor only if MetaMask uses the 'Sepolia (ACL Hardened Gateway)' network; MetaMask's built-in Sepolia, and MetaMask's own background traffic, use MetaMask's provider, outside Tor." onSelect={() => setDraft({ ...draft, privacy: { ...draft.privacy, broadcast: 'TOR' } })} />
                      <p className="text-xs text-ink-3">Unless role split is configured with separate provider hostnames, a single RPC provider sees both reads and the broadcast sender; even with role split, the broadcast provider always sees the sender.</p>
                    </Group>
                    <Group label="MetaMask's traffic">
                      <Choice name="walletRoute" checked={draft.walletRoute === 'WALLET_DEFAULT'} label="MetaMask's own provider (default)" text="MetaMask reads and sends the transactions you sign through the RPC it is set to: Infura, for its built-in Sepolia. That provider sees your IP address, your balance reads and the signed transaction, and this computer's gateway does not check or record them. The app's own checks (policy, limits, the two decodes, the after-mining check) run either way." onSelect={() => setDraft({ ...draft, walletRoute: 'WALLET_DEFAULT' })} />
                      <Choice name="walletRoute" checked={draft.walletRoute === 'GATEWAY_ONLY'} label="Only through this computer's gateway (strict)" text="Before each signature the app checks that MetaMask reads through this computer's gateway; if it does not, nothing is handed to MetaMask to sign. Set it up once in MetaMask: open the network menu, choose Edit on Sepolia, add the RPC URL http://127.0.0.1:8545 and select it (MetaMask does not let a web page change its built-in Sepolia). With your own node set (SEPOLIA_RPC_URL), no outside RPC provider is involved at all." onSelect={() => setDraft({ ...draft, walletRoute: 'GATEWAY_ONLY' })} />
                      <p className="text-xs text-ink-3">MetaMetrics, Smart Transactions and Token Auto-Detection talk to MetaMask's own services whatever the RPC; turn them off in MetaMask.</p>
                    </Group>
                    <Group label="Timing jitter on public networks">
                      <Choice name="trafficJitter" checked={(draft.trafficJitter ?? 'OFF') === 'OFF'} label="Off for direct connections (default)" text="No added delay on direct connections. Automatically enabled when Tor is selected." onSelect={() => setDraft({ ...draft, trafficJitter: 'OFF' })} />
                      <Choice name="trafficJitter" checked={draft.trafficJitter === 'ON'} label="Always add bounded timing jitter" text="Adds bounded pre-read (20–150 ms) and pre-broadcast (100–600 ms) delays on public networks." onSelect={() => setDraft({ ...draft, trafficJitter: 'ON' })} />
                    </Group>
                    <Group label="Request text in the audit log">
                      <Choice name="transcripts" checked={draft.privacy.transcripts === 'OFF'} label="Don't keep it" text="The encrypted audit log stores only a keyed fingerprint of what you typed, and this browser keeps what each request did but not your words." onSelect={() => setDraft({ ...draft, privacy: { ...draft.privacy, transcripts: 'OFF' } })} />
                      <Choice name="transcripts" checked={draft.privacy.transcripts === 'ON'} label="Keep it" text="What you type is kept in the encrypted audit log, and also in this browser's storage, unencrypted, so a reload keeps the conversation; seed phrases and keys are still removed." onSelect={() => setDraft({ ...draft, privacy: { ...draft.privacy, transcripts: 'ON' } })} />
                      <p className="text-xs text-ink-3">Changing this starts a new conversation.</p>
                    </Group>
                    <Group label="Pre-sign transaction simulation">
                      <Choice name="preSignSimulation" checked={(draft.preSignSimulation ?? 'AUTO') === 'AUTO'} label="Automatic (your own node or a local chain)" text="Simulates on a local chain (Anvil) or on your own node (SEPOLIA_RPC_URL). Skipped on public networks to protect privacy." onSelect={() => setDraft({ ...draft, preSignSimulation: 'AUTO' })} />
                      <Choice name="preSignSimulation" checked={draft.preSignSimulation === 'ON'} label="Always simulate" text="Simulate on all networks before asking for confirmation." onSelect={() => setDraft({ ...draft, preSignSimulation: 'ON' })} />
                      {draft.preSignSimulation === 'ON' && <p className="text-xs text-warn">Sends the full transaction (to, value, data) to the RPC node before you approve, including payments you later reject.</p>}
                      <Choice name="preSignSimulation" checked={draft.preSignSimulation === 'OFF'} label="Never simulate" text="Never send transaction details for simulation before approval." onSelect={() => setDraft({ ...draft, preSignSimulation: 'OFF' })} />
                    </Group>
                  </div>
                </Section>

                <ModelCompute token={token} />

                <Preferences token={token} open={open} />
              </div>
            )
          )}
        </div>
        </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-3 border-t border-line bg-panel px-4 py-3 sm:px-6">
          {message && loaded ? <p role="status" className={`min-w-0 flex-1 text-sm ${message.tone === 'ok' ? 'text-ok' : 'text-bad'}`}>{message.text}</p> : <p className="hidden min-w-0 flex-1 text-xs text-ink-3 sm:block">Changes apply from your next request.</p>}
          {loaded?.status === 'ok' && !raises && (
            <div className="ml-auto flex items-center gap-2">
              {saving && <MiniChain />}
              <button onClick={onClose} className="min-h-11 rounded-xl px-4 text-sm text-ink-2 hover:bg-raised hover:text-ink">Close</button>
              <button disabled={saving} onClick={() => void save(false)} className="lift-flat min-h-11 rounded-xl bg-accent px-6 text-sm font-medium text-on-accent shadow-card hover:opacity-90 disabled:opacity-50">{saving ? 'Saving…' : 'Save'}</button>
            </div>
          )}
        </div>
      </motion.div>
    </div>
  );
}

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const day = (unix: number) => new Date(unix * 1000).toISOString().slice(0, 16).replace('T', ' ');
const PERIOD: Record<number, string> = { 3600: 'hour', 86400: 'day', 604800: 'week', 2592000: '30 days' };
function amountOf(p: PermissionItem, base: string): string {
  return p.decimals === null ? `${base} base units` : `${fmt(BigInt(base), p.decimals)} ${p.symbol ?? ''}`.trim();
}

/**
 * Session permissions (docs/session-permissions.md): the session key and its gas, the live permission with a Revoke
 * button, and past ones. Granting happens in the chat, where the request goes through the whole pipeline and the
 * confirmation screen; Revoke and Fund start requests the app builds itself, confirmed the same way.
 */
export function Permissions({ token, onAppRequest }: { token: string; onAppRequest: (request_id: string, label: string) => void }) {
  const [view, setView] = useState<PermissionsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  /** What a button here is waiting on, shown with the chain loader; the buttons stay off until it answers. */
  const [working, setWorking] = useState<string | null>(null);
  const busyWith = async (label: string, f: () => Promise<void>) => {
    setWorking(label);
    try { await f(); } finally { setWorking(null); }
  };
  const load = useCallback(() => {
    setError(null);
    void post(token, '/api/permissions').then((r) => (r.status === 200 ? setView(r.body as unknown as PermissionsView) : setError('Could not read the permissions.'))).catch(() => setError('Could not reach the local server.'));
  }, [token]);
  useEffect(load, [load]);
  // The revoke kit (src/exit-kit.ts): each live permission's delegation and the transaction that ends it, to send from
  // any wallet without this app.
  const saveKit = () => busyWith('Building the revoke kit…', async () => {
    setError(null);
    const r = await post(token, '/api/permissions/revoke-kit').catch(() => null);
    if (r?.status !== 200) { setError('Could not build the revoke kit. Nothing was changed.'); return; }
    const url = URL.createObjectURL(new Blob([`${JSON.stringify(r.body, null, 2)}\n`], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `revoke-kit-${String(r.body.chain_id)}-${String(r.body.account).slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
    setNote('Saved. It holds no key; keep it private, since it shows your limits and the session address.');
  });
  // Returns the session key's ETH to this account: [S] signs a plain transfer to the account its key belongs to, and
  // nothing else (session-worker-core.ts checkSweep).
  const sweep = async () => {
    if (!confirm('Send all of the session key\'s ETH, less the network fee, back to your account? Automatic payments stop until you fund it again.')) return;
    await busyWith('Sending the ETH back to your account…', async () => {
    setError(null);
    const r = await post(token, '/api/permissions/sweep').catch(() => null);
    if (r?.status === 200) { setNote(`Sent back to your account (tx ${String(r.body.tx_hash).slice(0, 10)}…). The balance updates once it is mined.`); load(); }
    else setError(r?.body.error === 'nothing_to_return' ? 'There is less ETH on the session key than the fee to send it back.' : r?.status === 409 ? 'A request is still running, or the signer refused. Nothing was sent.' : 'That did not go through. Nothing was sent.');
    });
  };
  const start = (route: string, body: unknown, label: string) => busyWith('Preparing the request…', async () => {
    setError(null);
    const r = await post(token, route, body).catch(() => null);
    if (r?.status === 200 && typeof r.body.request_id === 'string') onAppRequest(r.body.request_id, label);
    else setError(r?.status === 409 ? 'A request is still running. Try again when it finishes.' : 'That did not go through. Nothing was changed.');
  });
  // First load: the app's chain loader (its reduced-motion rule is in styles.css); a failed load
  // says so with a retry, never an empty list.
  if (!view) return (
    <Section title="Session permissions">
      {error ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 text-sm">
          <p className="text-bad">{error}</p>
          <button onClick={load} className="min-h-9 rounded-lg border border-line px-3 text-sm text-ink hover:bg-raised">Try again</button>
        </div>
      ) : (
        <div aria-busy="true" className="flex justify-center py-4"><ChainLoader label="Loading session permissions…" /></div>
      )}
    </Section>
  );
  const liveList = view.permissions.filter((p) => p.status === 'ACTIVE');
  const past = view.permissions.filter((p) => p.status !== 'ACTIVE');
  const gas = view.session_balance_wei === null ? null : BigInt(view.session_balance_wei);
  return (
    <Section title="Session permissions" text="A session permission lets this app's session key pay for you, up to a limit per period and until it expires. The limits are enforced on chain by MetaMask's Delegation Framework.">
      <div className="flex flex-col gap-3 text-sm">
        {!view.session_address ? (
          <p className="text-bad">There is no session key: the signer process did not start, so permissions are off.</p>
        ) : (
          <div className="rounded-xl border border-line p-3">
            <p className="text-ink-2">Session key <span className="font-mono text-xs text-ink">{view.session_address}</span></p>
            <p className="mt-1 text-ink-2">Gas: <span className="font-mono">{gas === null ? 'unknown' : `${fmt(gas, 18)} ETH`}</span>{gas !== null && gas < 10n ** 15n ? <span className="text-warn"> (too little to pay for an automatic payment)</span> : null}</p>
            <div className="mt-2 flex flex-wrap gap-2">
              <button onClick={() => void start('/api/permissions/fund', { eth: '0.005' }, 'Send 0.005 ETH to the session key for gas')} disabled={working !== null} className="min-h-9 rounded-lg border border-line px-3 text-sm text-ink hover:bg-raised disabled:opacity-40">Send it 0.005 ETH for gas</button>
              {gas !== null && gas > 0n && <button onClick={() => void sweep()} disabled={working !== null} className="min-h-9 rounded-lg border border-line px-3 text-sm text-ink hover:bg-raised disabled:opacity-40">Return its ETH to my account</button>}
            </div>
            <p className="mt-1 text-xs text-ink-3">Funding is an ordinary transfer from your account, confirmed in your wallet; it links your account and the session key on chain. Returning sends the whole balance, less the fee, to your account only: the session key cannot pay anyone else this way.</p>
          </div>
        )}
        {!view.delegator_ready && <p className="text-xs text-warn">Your account is not a MetaMask smart account, which a permission needs. Turn on the smart account in MetaMask's settings, then reconnect.</p>}
        {liveList.length > 0 ? liveList.map((live) => {
          const left = view.available_by_id?.[live.id] ?? (liveList.length === 1 ? view.available_this_period : null);
          return (
            <div key={live.id} className="rounded-xl border border-ok/40 bg-ok/5 p-3">
              <p className="font-medium text-ink">Up to {amountOf(live, live.period_amount)} per {PERIOD[live.period_seconds] ?? `${live.period_seconds} s`}{live.recipient ? <>, only to <span className="font-mono text-xs">{short(live.recipient)}</span></> : ', to anyone your settings allow'}</p>
              <p className="mt-1 text-ink-2">Until {day(live.expiry)} UTC{left !== null ? <>. Left this period: {amountOf(live, left)}</> : null}.</p>
              {live.recipient && !live.recipient_onchain && <p className="mt-1 text-xs text-warn">The recipient is enforced by this app only (MetaMask permissions cannot name one); the limit and expiry are enforced on chain.</p>}
              <p className="mt-1 text-xs text-ink-3">{live.via === 'ERC7715' ? 'Granted in MetaMask (ERC-7715).' : 'Signed delegation (ERC-7710).'} Delegate {short(live.delegate)}.</p>
              <button onClick={() => void start('/api/permissions/revoke', { id: live.id }, 'Revoke the session permission')} disabled={working !== null} className="mt-2 min-h-9 rounded-lg bg-bad px-3 text-sm font-medium text-white hover:opacity-90 disabled:opacity-40">Revoke</button>
            </div>
          );
        }) : (
          <p className="text-ink-2">No live permission. To grant one, ask in the chat, for example "let the session spend up to 20 USDC a day for 30 days".</p>
        )}
        {view.account && (
          <div className="rounded-xl border border-line p-3">
            <p className="text-ink-2">Revoke without this app</p>
            <p className="mt-1 text-xs text-ink-3">Saves each live permission with the exact transaction that ends it: send it from your account with any wallet (MetaMask's "Show hex data", or <code className="font-mono">cast send</code>), even if this app is gone. Every permission also ends at its expiry, on chain.</p>
            <button onClick={() => void saveKit()} disabled={working !== null} className="mt-2 min-h-9 rounded-lg border border-line px-3 text-sm text-ink hover:bg-raised disabled:opacity-40">Save revoke kit</button>
          </div>
        )}
        {past.length > 0 && (
          <ul className="flex flex-col gap-1 text-xs text-ink-3">
            {past.map((p) => <li key={p.id}><span className={p.status === 'REVOKED' ? 'text-bad' : 'text-warn'}>{p.status === 'REVOKED' ? 'Revoked' : 'Expired'}</span>: up to {amountOf(p, p.period_amount)} per {PERIOD[p.period_seconds] ?? `${p.period_seconds} s`}, granted {p.granted_at.slice(0, 10)}</li>)}
          </ul>
        )}
        {working && <p role="status" className="flex items-center gap-3 text-sm text-ink-2"><MiniChain />{working}</p>}
        {note && <p role="status" className="text-sm text-ink-2">{note}</p>}
        {error && <p className="text-sm text-bad">{error}</p>}
      </div>
    </Section>
  );
}

interface Compute {
  gpu: boolean;
  source: 'settings' | 'env';
  provider: string;
  running: { gpu: boolean; device: string | null; device_name: string | null; started_at: string; note: string | null } | null;
}

/**
 * CPU or GPU for llama-server (src/model-compute.ts). Applies at once, apart from the Save button: the choice is written
 * for `pnpm llama`, which restarts llama-server on the new device. Only speed changes; every check stays the same.
 */
function ModelCompute({ token }: { token: string }) {
  const [state, setState] = useState<Compute | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const get = useCallback(async () => {
    const r = await post(token, '/api/model/compute/get');
    if (r.status !== 200) throw new Error();
    const c = r.body as unknown as Compute;
    setState(c);
    return c;
  }, [token]);

  useEffect(() => { get().catch(() => setError('Could not reach the local server.')); }, [get]);

  const choose = async (gpu: boolean) => {
    if (!state || state.gpu === gpu || waiting) return;
    setError(null);
    const before = state.running?.started_at;
    try {
      const r = await post(token, '/api/model/compute/save', { gpu });
      if (r.status === 409) return setError('A request is still running. Try again when it finishes.');
      if (r.status !== 200) return setError('The choice was not saved.');
      const c = r.body as unknown as Compute;
      setState(c);
      if (!c.running) return;
      // pnpm llama restarts llama-server on the new device and reports a new start once the model has loaded (~10 s;
      // longer when a GPU start fails and it falls back to the CPU). Until then the old report stays in place.
      setWaiting(true);
      for (let i = 0; i < 60; i++) {
        await new Promise((ok) => setTimeout(ok, 1500));
        const now = await get();
        if (now.running && now.running.started_at !== before) break;
      }
    } catch {
      setError('Could not reach the local server.');
    } finally {
      setWaiting(false);
    }
  };

  if (state && state.provider !== 'llamacpp') return null;
  const run = state?.running;
  const status = !state ? null
    : waiting ? 'Restarting llama-server…'
    : !run ? 'llama-server is not running from `pnpm llama`, so the choice applies the next time you start it.'
    : run.note ? run.note
    : run.gpu ? `Running on ${run.device_name ?? 'the GPU'} (${run.device}).`
    : 'Running on the CPU.';

  return (
    <Section title="Model hardware" text="Where llama-server runs the local model. A GPU makes each request several times faster; the checks and the result stay the same.">
      <div className="flex flex-col gap-2" role="radiogroup" aria-label="Model hardware">
        <Choice name="compute" checked={state?.gpu === false} disabled={!state || waiting} label="CPU" text="Works on any computer. A request takes about half a minute on a laptop." onSelect={() => void choose(false)} />
        <Choice name="compute" checked={state?.gpu === true} disabled={!state || waiting} label="GPU" text="Uses a dedicated graphics card if llama.cpp finds one; integrated graphics are skipped." onSelect={() => void choose(true)} />
      </div>
      {status && <p className={`mt-2 flex items-center gap-3 text-xs ${run?.note ? 'text-warn' : 'text-ink-3'}`} aria-live="polite">{waiting && <MiniChain />}{status}</p>}
      {state?.source === 'env' && <p className="mt-1 text-xs text-ink-3">From ACL_LLAMA_GPU in .env until you choose here; this choice then wins over .env.</p>}
      {error && <p className="mt-2 text-xs text-bad">{error}</p>}
    </Section>
  );
}

/**
 * Preferences in the user's own words ("never pay Morgan 2 any ETH"). Checking a sentence runs the local model once; the
 * server shows back what it understood in fixed words, with a warning wherever the sentence does not support it, and
 * stores it only on "Turn on". From then on the policy engine enforces the stored rule on every transaction, including
 * ones an outside agent proposes. This component only displays and forwards; the server decides.
 */
function Preferences({ token, open }: { token: string; open: boolean }) {
  const [view, setView] = useState<PreferencesView | null>(null);
  const [text, setText] = useState('');
  const [draft, setDraft] = useState<CompiledDraft | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [legacy, setLegacy] = useState('');

  const load = useCallback(async () => {
    try {
      const r = await preferencesApi(token).get();
      if (r.ok) setView(r.body);
      else setError('Could not read your preferences.');
    } catch {
      setError('Could not reach the local server.');
    }
  }, [token]);
  useEffect(() => {
    if (!open) return;
    setLegacy(legacyPreferences());
    void load();
  }, [open, load]);

  const check = async () => {
    setBusy('check');
    setError(null);
    setDraft(null);
    try {
      const r = await preferencesApi(token).compile(text.trim());
      if (r.ok) setDraft(r.body);
      else setError(r.message ?? 'That could not be checked.');
    } catch {
      setError('The model took too long. Try again, or a shorter sentence.');
    } finally {
      setBusy(null);
    }
  };
  const accept = async () => {
    if (!draft?.draft_id) return;
    setBusy('accept');
    setError(null);
    try {
      const r = await preferencesApi(token).accept(draft.draft_id);
      if (r.ok) {
        setView(r.body);
        setDraft(null);
        setText('');
      } else setError(r.message ?? 'That could not be saved.');
    } catch {
      setError('Could not reach the local server.');
    } finally {
      setBusy(null);
    }
  };
  const remove = async (id: string) => {
    setBusy(id);
    setError(null);
    try {
      const r = await preferencesApi(token).remove(id);
      if (r.ok) setView(r.body);
      else setError(r.error === 'busy' ? 'Wait for the current request to finish, then remove it.' : 'That could not be removed.');
    } catch {
      setError('Could not reach the local server.');
    } finally {
      setBusy(null);
      setConfirmRemove(null);
    }
  };

  const rules = view?.status === 'ok' ? view.rules : [];
  return (
    <Section title="Your preferences" text="Write a rule in your own words, for example “never pay Morgan 2 any ETH” or “ask me twice for anything over 0.5 ETH”. A rule can only block or ask twice, for one contact, address or anyone, one token or any, and optionally above an amount in one payment. Per-day totals, dates, “only pay…”, “except…” and dollar amounts are dropped, so read the plain-words line before you turn it on. The local model reads the sentence once; after that the rule applies to every payment, without the model.">
      {view?.status === 'invalid' && <p className="mb-3 text-sm text-bad">Your preferences file ({view.path}) could not be read, so every request is refused until it is fixed: {view.error}</p>}

      {rules.length > 0 && (
        <ul className="mb-4 flex flex-col gap-2" aria-label="Preferences in force">
          {rules.map((r) => (
            <li key={r.id} className={`rounded-xl border p-3 ${r.active ? 'border-ok/40' : 'border-line'}`}>
              <p className="text-sm text-ink">{r.plain}</p>
              <p className="mt-1 text-xs text-ink-3">From “{r.text}”{r.active ? '' : ' · not active on this network (it names a token this network does not have)'}</p>
              {confirmRemove === r.id ? (
                <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
                  <span className="text-warn">Remove this? Payments it stops would be allowed again.</span>
                  <button onClick={() => void remove(r.id)} disabled={busy !== null} className="min-h-9 rounded-lg border border-bad/50 px-3 text-bad hover:bg-raised disabled:opacity-40">{busy === r.id ? 'Removing…' : 'Remove'}</button>
                  <button onClick={() => setConfirmRemove(null)} className="min-h-9 rounded-lg px-3 text-ink-2 hover:bg-raised">Keep</button>
                  {busy === r.id && <MiniChain />}
                </div>
              ) : (
                <button onClick={() => setConfirmRemove(r.id)} className="mt-2 min-h-9 rounded-lg px-2 text-xs text-ink-2 hover:bg-raised hover:text-ink">Remove…</button>
              )}
            </li>
          ))}
        </ul>
      )}

      <div className="flex flex-col gap-2 sm:flex-row">
        <input
          value={text}
          onChange={(e) => { setText(e.target.value); setDraft(null); }}
          onKeyDown={(e) => { if (e.key === 'Enter' && text.trim() && busy === null) void check(); }}
          maxLength={300}
          spellCheck={false}
          aria-label="New preference"
          placeholder="e.g. never pay Morgan 2 any ETH"
          className="min-h-10 flex-1 rounded-lg border border-line bg-bg px-3 text-sm text-ink placeholder:text-ink-3 focus:border-ink-3"
        />
        <button onClick={() => void check()} disabled={!text.trim() || busy !== null || view?.model_available === false} className="min-h-10 rounded-lg border border-line px-4 text-sm text-ink hover:bg-raised disabled:opacity-40">
          {busy === 'check' ? 'Reading…' : 'Check'}
        </button>
        {busy === 'check' && <span className="self-center"><MiniChain /></span>}
      </div>
      {view?.model_available === false && <p className="mt-2 text-xs text-ink-3">Adding a preference needs the local model, which is not running. The ones above still apply.</p>}

      {draft && (
        <div role="region" aria-label="What the model understood" className="mt-3 rounded-xl border border-ink-3/40 bg-raised/60 p-3">
          {draft.rules.length > 0 && <p className="text-xs font-medium tracking-wide text-ink-3 uppercase">Understood as</p>}
          <ul className="mt-1 flex flex-col gap-2">
            {draft.rules.map((r) => (
              <li key={r.plain}>
                <p className="text-sm text-ink">{r.plain}</p>
                {r.warnings.map((w) => <p key={w} className="flex gap-1.5 text-xs text-warn"><Warning size={14} className="mt-0.5 shrink-0" aria-hidden />{w}</p>)}
              </li>
            ))}
          </ul>
          {draft.problems.map((p) => <p key={p} className="mt-2 text-xs text-warn">{p}</p>)}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {draft.draft_id && (
              <button onClick={() => void accept()} disabled={busy !== null} className="min-h-10 rounded-lg bg-accent px-4 text-sm font-medium text-on-accent hover:opacity-90 disabled:opacity-40">
                {draft.rules.length === 1 ? 'Turn this on' : `Turn these ${draft.rules.length} on`}
              </button>
            )}
            <button onClick={() => setDraft(null)} className="min-h-10 rounded-lg px-4 text-sm text-ink-2 hover:bg-raised">{draft.draft_id ? 'Discard' : 'Close'}</button>
            {busy === 'accept' && <MiniChain />}
          </div>
          {draft.draft_id && <p className="mt-2 text-xs text-ink-3">Nothing is enforced until you turn it on. If this is not what you meant, discard it and say it differently.</p>}
        </div>
      )}
      {error && <p className="mt-2 text-xs text-bad" role="alert">{error}</p>}

      {legacy && (
        <div className="mt-4 rounded-xl border border-warn/40 p-3 text-xs">
          <p className="text-warn">An earlier version kept these lines in this browser only, and they were never applied to payments. Add each one above to turn it on:</p>
          <pre className="mt-2 whitespace-pre-wrap font-mono text-ink-2">{legacy}</pre>
          <button onClick={() => { forgetLegacyPreferences(); setLegacy(''); }} className="mt-2 min-h-9 rounded-lg px-2 text-ink-2 hover:bg-raised">Done, forget them</button>
        </div>
      )}
    </Section>
  );
}

/** Kept in this browser, not the settings file: the wallets are extensions of this browser. Applies on click. */
function DefaultWallet() {
  const [pick, setPick] = useState(defaultWallet);
  const found = wallets();
  const choose = (rdns: string | null) => { setDefaultWallet(rdns); setPick(rdns); };
  return (
    <Section title="Default wallet" text="Which wallet Connect opens. Saved in this browser straight away.">
      <div className="flex flex-col gap-2" role="radiogroup" aria-label="Default wallet">
        <Choice name="defaultWallet" checked={!pick || !found.some((w) => w.rdns === pick)} label="Ask every time" text="Connect lists the wallets in this browser when there is more than one." onSelect={() => choose(null)} />
        {found.map((w) => (
          <Choice key={w.rdns} name="defaultWallet" checked={pick === w.rdns} label={w.name} text={`Connect opens ${w.name} directly.`} onSelect={() => choose(w.rdns)} />
        ))}
      </div>
      {found.length === 0 && <p className="mt-2 text-xs text-ink-3">No wallet announced itself in this browser.</p>}
    </Section>
  );
}

const GAS_TEXT: Record<GasMode, string> = { slow: 'Cheapest, may take longer.', medium: 'Usual fee and speed.', fast: 'Higher fee, mined sooner.' };

/** Kept in this browser (App.tsx keeps it), not the settings file. Applies on click, to the next transaction you sign. */
function GasSpeed({ gas, onGas }: { gas: GasMode; onGas: (g: GasMode) => void }) {
  return (
    <Section title="Gas speed" text="How fast the next transaction you sign is mined. Fees are not part of what you approve, so this never changes the recipient or amount. Saved in this browser straight away.">
      <div className="flex flex-col gap-2" role="radiogroup" aria-label="Gas speed">
        {GAS_MODES.map((m) => (
          <Choice key={m} name="gas" checked={gas === m} label={m[0]!.toUpperCase() + m.slice(1)} text={GAS_TEXT[m]} onSelect={() => onGas(m)} />
        ))}
      </div>
    </Section>
  );
}

/** Every section of the page, in order: its anchor, its icon and the colour of its tile. The rail lists these. */
const SECTIONS: ReadonlyArray<{ title: string; id: string; icon: Icon; tone: string }> = [
  { title: 'Independence check', id: 'set-independence', icon: House, tone: 'bg-ok text-white' },
  { title: 'Default wallet', id: 'set-wallet', icon: Wallet, tone: 'bg-accent text-on-accent' },
  { title: 'Gas speed', id: 'set-gas', icon: GasPump, tone: 'bg-warn text-white' },
  { title: 'How transactions are signed', id: 'set-signing', icon: PenNib, tone: 'bg-ink text-bg' },
  { title: 'Session permissions', id: 'set-permissions', icon: Key, tone: 'bg-ok text-white' },
  { title: 'Limits per token', id: 'set-limits', icon: Gauge, tone: 'bg-warn text-white' },
  { title: 'Privacy', id: 'set-privacy', icon: ShieldCheck, tone: 'bg-ok text-white' },
  { title: 'Model hardware', id: 'set-model', icon: Cpu, tone: 'bg-ink text-bg' },
  { title: 'Your preferences', id: 'set-preferences', icon: SlidersHorizontal, tone: 'bg-accent text-on-accent' },
];

/** What runs on this computer and what does not, read from the running server each time Settings opens. */
function IndependenceCheck({ token }: { token: string }) {
  const [rows, setRows] = useState<IndependenceRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    post(token, '/api/independence')
      .then((r) => (r.status === 200 && Array.isArray(r.body.rows) ? setRows(r.body.rows as IndependenceRow[]) : setFailed(true)))
      .catch(() => setFailed(true));
  }, [token]);
  return (
    <Section title="Independence check" text="For each part this app needs: whether it runs on this computer, read from the running setup, and how to stop needing what does not.">
      {rows ? <IndependenceList rows={rows} /> : failed ? <p className="text-sm text-bad">Could not reach the local server.</p> : <div className="h-16 animate-pulse rounded-xl bg-raised" aria-hidden />}
    </Section>
  );
}

function Section({ title, text, children }: { title: string; text?: string; children: ReactNode }) {
  const meta = SECTIONS.find((m) => m.title === title);
  const I = meta?.icon;
  return (
    <section id={meta?.id} className="scroll-mt-4 rounded-2xl border border-line bg-panel p-5 shadow-card sm:p-6">
      <div className="flex items-start gap-3">
        {I && <span className={`grid size-9 shrink-0 place-items-center rounded-xl ${meta.tone}`} aria-hidden><I size={18} weight="bold" /></span>}
        <div className="min-w-0">
          <h3 className="text-[15px] leading-tight font-semibold tracking-[-0.01em]">{title}</h3>
          {text && <p className="mt-1 text-sm leading-relaxed text-ink-2">{text}</p>}
        </div>
      </div>
      <div className="mt-4">{children}</div>
    </section>
  );
}

/**
 * The contents rail: the sections present on the page (Model hardware hides itself without llama.cpp), the one in view
 * highlighted, a click scrolls to it. Wide screens only; narrow screens scroll the cards.
 */
function SettingsNav({ body }: { body: React.RefObject<HTMLDivElement | null> }) {
  const [present, setPresent] = useState<string[]>([]);
  const [current, setCurrent] = useState<string | null>(null);
  // After a click the clicked section stays highlighted until its smooth scroll settles: the scroll position alone
  // cannot say which one was meant (the last sections never reach the top, being at the bottom of the page).
  const clicked = useRef(false);
  const quiet = useRef<ReturnType<typeof setTimeout>>(undefined);
  const settle = (ms: number) => {
    clearTimeout(quiet.current);
    quiet.current = setTimeout(() => { clicked.current = false; }, ms);
  };
  useEffect(() => {
    const root = body.current;
    if (!root) return;
    // The section in view: the last one starting above a line 35% down the panel; scrolled to the end, the last one.
    const pick = () => {
      const secs = [...root.querySelectorAll<HTMLElement>('section[id^="set-"]')];
      if (secs.length === 0) return;
      const line = root.getBoundingClientRect().top + root.clientHeight * 0.35;
      const atEnd = root.scrollTop + root.clientHeight >= root.scrollHeight - 2;
      setCurrent((atEnd ? secs.at(-1) : secs.filter((el) => el.getBoundingClientRect().top <= line).at(-1) ?? secs[0])!.id);
    };
    const seen = () => {
      setPresent(SECTIONS.map((m) => m.id).filter((id) => root.querySelector(`#${id}`)));
      if (!clicked.current) pick();
    };
    seen();
    const mo = new MutationObserver(seen);
    mo.observe(root, { childList: true, subtree: true });
    const onScroll = () => (clicked.current ? settle(150) : pick());
    root.addEventListener('scroll', onScroll, { passive: true });
    return () => { mo.disconnect(); root.removeEventListener('scroll', onScroll); clearTimeout(quiet.current); };
  }, [body]);
  return (
    <nav aria-label="Settings sections" className="scroll-thin hidden w-60 shrink-0 overflow-y-auto border-r border-line bg-panel/60 px-3 py-5 md:block">
      <ol className="flex flex-col gap-0.5">
        {SECTIONS.filter((m) => present.includes(m.id)).map((m) => {
          const I = m.icon;
          const on = current === m.id;
          return (
            <li key={m.id}>
              <button
                type="button"
                onClick={() => {
                  clicked.current = true;
                  setCurrent(m.id);
                  settle(600); // released sooner by the scroll settling, or here if there was nothing to scroll
                  // Scrolls the settings body itself: scrollIntoView does nothing under the dialog's 3D transform.
                  const root = body.current;
                  const el = root?.querySelector(`#${m.id}`);
                  if (root && el) root.scrollTo({ top: root.scrollTop + el.getBoundingClientRect().top - root.getBoundingClientRect().top - 16, behavior: 'smooth' });
                }}
                aria-current={on ? 'true' : undefined}
                className={`nudge flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-sm ${on ? 'bg-raised font-medium text-ink' : 'text-ink-2 hover:bg-raised/60 hover:text-ink'}`}
              >
                <span className={`grid size-7 shrink-0 place-items-center rounded-lg ${on ? m.tone : 'bg-raised text-ink-2'}`} aria-hidden><I size={15} weight="bold" /></span>
                <span className="min-w-0 leading-tight">{m.title}</span>
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

function Group({ label, children }: { label: string; children: ReactNode }) {
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-2 font-mono text-[11px] tracking-[0.14em] text-ink-3 uppercase">{label}</legend>
      {children}
    </fieldset>
  );
}

function Choice({ name, checked, disabled = false, label, text, unavailable, unavailableTag = 'Not available yet', onSelect }: {
  name: string; checked: boolean; disabled?: boolean; label: string; text: string; unavailable?: string | undefined; unavailableTag?: string; onSelect: () => void;
}) {
  return (
    <label className={`flex gap-3 rounded-xl border p-3.5 ${checked ? 'border-ok/60 bg-ok/5 ring-1 ring-ok/30' : 'border-line bg-panel'} ${disabled ? 'cursor-not-allowed opacity-70' : 'lift-flat cursor-pointer hover:border-ink-3'}`}>
      <input type="radio" name={name} checked={checked} disabled={disabled} onChange={onSelect} className="mt-1 size-4 shrink-0 accent-[var(--ok)]" />
      <span className="min-w-0">
        <span className="flex flex-wrap items-center gap-2 text-sm font-medium text-ink">
          {label}
          {unavailable && <span className="rounded-md border border-line px-1.5 py-0.5 text-[11px] font-normal text-ink-3">{unavailableTag}</span>}
        </span>
        <span className="mt-0.5 block text-sm text-ink-2">{text}</span>
        {unavailable && <span className="mt-1 block text-xs text-ink-3">{unavailable}</span>}
      </span>
    </label>
  );
}

function TokenLimits({ row, value, onChange }: { row: TokenRow; value: { per_tx: string; daily: string }; onChange: (v: { per_tx: string; daily: string }) => void }) {
  const left = row.daily_base === null ? null : BigInt(row.daily_base) - BigInt(row.spent_today_base);
  return (
    <div className="lift-flat rounded-xl border border-line p-3">
      <div className="flex items-baseline justify-between gap-2">
        <span className="font-mono text-sm font-medium">{row.symbol}</span>
        <span className={`text-right text-xs ${row.daily === null ? 'text-warn' : left! > 0n ? 'text-ok' : 'text-bad'}`}>
          {row.daily === null ? 'No limit set: every amount is stopped' : `Sent in the last 24 h ${row.spent_today} · left ${fmt(left! > 0n ? left! : 0n, row.decimals)}`}
        </span>
      </div>
      <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Amount label="Per transaction" symbol={row.symbol} decimals={row.decimals} value={value.per_tx} onChange={(per_tx) => onChange({ ...value, per_tx })} />
        <Amount label="Per day" symbol={row.symbol} decimals={row.decimals} value={value.daily} onChange={(daily) => onChange({ ...value, daily })} />
      </div>
    </div>
  );
}

function Amount({ label, symbol, decimals, value, onChange }: { label: string; symbol: string; decimals: number; value: string; onChange: (v: string) => void }) {
  const id = useId();
  const base = value.trim() === '' ? null : toBase(value, decimals);
  return (
    <div className="min-w-0">
      <label htmlFor={id} className="text-xs text-ink-2">{label}</label>
      <div className="mt-1 flex items-center rounded-lg border border-line bg-bg focus-within:border-ink-3">
        <input id={id} inputMode="decimal" autoComplete="off" spellCheck={false} value={value} placeholder="not set" onChange={(e) => onChange(e.target.value)} className="min-h-10 w-full min-w-0 bg-transparent px-3 font-mono text-sm outline-none" aria-invalid={value.trim() !== '' && base === null} />
        <span className="pr-3 font-mono text-xs text-ink-3">{symbol}</span>
      </div>
      <p className={`mt-1 truncate font-mono text-[11px] ${value.trim() !== '' && base === null ? 'text-bad' : 'text-ink-3'}`} title={base ?? undefined}>
        {value.trim() === '' ? ' ' : base === null ? `Up to ${decimals} decimals` : `${base} base units`}
      </p>
    </div>
  );
}

function RaiseConfirm({ raises, saving, onBack, onConfirm }: { raises: Raise[]; saving: boolean; onBack: () => void; onConfirm: () => void }) {
  return (
    <div>
      <p className="flex items-center gap-2 text-sm font-semibold text-warn"><Warning size={16} aria-hidden /> You are raising a limit</p>
      <p className="mt-2 text-sm text-ink-2">Higher limits let larger amounts through before you are asked. Check the new values.</p>
      <ul className="mt-4 flex flex-col gap-2">
        {raises.map((r) => (
          <li key={`${r.symbol}-${r.field}`} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-line px-3 py-2 text-sm">
            <span className="w-full text-xs text-ink-3 sm:w-40">{r.symbol} · {FIELD_LABEL[r.field]}</span>
            <span className="font-mono text-ink-2">{r.old === null ? 'none' : `${r.old} ${r.symbol}`}</span>
            <ArrowRight size={14} className="text-ink-3" aria-hidden />
            <span className="font-mono font-medium">{r.new} {r.symbol}</span>
          </li>
        ))}
      </ul>
      <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
        {saving && <MiniChain />}
        <button disabled={saving} onClick={onBack} className="min-h-10 rounded-lg border border-line px-4 text-sm text-ink hover:bg-raised disabled:opacity-50">Go back</button>
        <button disabled={saving} onClick={onConfirm} className="min-h-10 rounded-lg bg-accent px-4 text-sm font-medium text-on-accent hover:opacity-90 disabled:opacity-50">{saving ? 'Saving…' : 'Raise these limits'}</button>
      </div>
    </div>
  );
}

function fmt(v: bigint, decimals: number): string {
  const s = v.toString().padStart(decimals + 1, '0');
  const whole = s.slice(0, s.length - decimals);
  const frac = s.slice(s.length - decimals).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}
