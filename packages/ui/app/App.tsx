import { Moon, SignOut, Sun, Wallet } from '@phosphor-icons/react';
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent } from 'react';
import { flushSync } from 'react-dom';
import { formatEther } from 'viem';
import { api, ApiError, errorDetail, takeToken, type Action, type Session, type TraceEvent, type View } from './api.ts';
import { Details, Thread } from './Chat.tsx';
import { Composer, type Segment } from './Composer.tsx';
import { GAS_MODES, type GasMode } from './gas.ts';
import { Resizer, useWidth } from './Resizer.tsx';
import { Side } from './Side.tsx';
import { Trace } from './Trace.tsx';
import { connect as walletConnect, disconnect as walletDisconnect, provider, sign as walletSign } from './wallet.ts';

export interface Turn {
  id: string;
  segments: Segment[];
  events: Array<TraceEvent & { batch: number }>;
  view: View | null;
  running: boolean;
  error: string | null;
  /** What went wrong underneath `error`, shown under "More info". */
  errorDetail: string | null;
}

/** A page-level message above the composer, with the underlying cause for "More info". */
interface Notice {
  text: string;
  detail?: string;
}

const POLL_MS = 200;
/** Consecutive failed polls before the page gives up on a request; a single blip must not stop a pending MetaMask step. */
const POLL_RETRIES = 10;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Theme = 'light' | 'dark';
function initialTheme(): Theme {
  try {
    const saved = localStorage.getItem('acl.theme');
    if (saved === 'light' || saved === 'dark') return saved;
  } catch { /* storage blocked: follow the OS */ }
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function initialGas(): GasMode {
  try {
    const saved = localStorage.getItem('acl.gas');
    if ((GAS_MODES as readonly string[]).includes(saved ?? '')) return saved as GasMode;
  } catch { /* storage blocked: default */ }
  return 'medium';
}

export function App() {
  const token = useMemo(takeToken, []);
  const client = useMemo(() => (token ? api(token) : null), [token]);
  const [session, setSession] = useState<Session | null>(null);
  const [fatal, setFatal] = useState<string | null>(token ? null : 'no_token');
  const [turns, setTurns] = useState<Turn[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [pane, setPane] = useState<'side' | 'chat' | 'trace'>('chat');
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const [gas, setGas] = useState<GasMode>(initialGas);
  const [sessionName, setSessionName] = useState('');
  const [leftW, setLeftW] = useWidth('acl.leftWidth', 260, 200, 480);
  const [rightW, setRightW] = useWidth('acl.rightWidth', 380, 300, 640);
  // Read when MetaMask is asked to sign, which happens inside a poll loop that started before any later change.
  const gasRef = useRef(gas);
  const following = useRef(new Set<string>());
  // Requests already handed to MetaMask, so a poll never opens a second MetaMask prompt for the same payload.
  const signing = useRef(new Set<string>());

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem('acl.theme', theme); } catch { /* not critical */ }
  }, [theme]);

  useEffect(() => { document.title = sessionName.trim() ? `${sessionName.trim()} · Access Layer` : 'Access Layer'; }, [sessionName]);

  useEffect(() => {
    gasRef.current = gas;
    try { localStorage.setItem('acl.gas', gas); } catch { /* not critical */ }
  }, [gas]);

  useEffect(() => {
    client?.session().then(setSession).catch((e: unknown) => setFatal(e instanceof ApiError && e.status === 403 ? 'forbidden' : 'offline'));
  }, [client]);

  // Pasting the server's link into a tab already on this page changes only the hash, which does not reload it,
  // so the new token would never be read. Reload, and takeToken picks it up.
  useEffect(() => {
    const onHash = () => { if (new URLSearchParams(location.hash.slice(1)).has('token')) location.reload(); };
    addEventListener('hashchange', onHash);
    return () => removeEventListener('hashchange', onHash);
  }, []);

  const patch = useCallback((id: string, f: (t: Turn) => Turn) => setTurns((ts) => ts.map((t) => (t.id === id ? f(t) : t))), []);

  /** Polls one request's audit events after `after` until its background step finishes. */
  const follow = useCallback(async (id: string, after: number) => {
    if (!client || following.current.has(id)) return;
    following.current.add(id);
    let batch = after;
    let failures = 0;
    try {
      for (;;) {
        let p;
        try {
          p = await client.poll(id, after);
          failures = 0;
        } catch (e) {
          if (++failures >= POLL_RETRIES) throw e;
          await sleep(POLL_MS * 2 ** Math.min(failures, 4));
          continue;
        }
        after = p.events.at(-1)?.seq ?? after;
        const b = batch++;
        patch(id, (t) => {
          const seen = new Set(t.events.map((e) => e.seq));
          const fresh = p.events.filter((e) => !seen.has(e.seq)).map((e) => ({ ...e, batch: b }));
          // A blocked secret is dropped from the page too, not only hidden.
          const segments = p.view?.state === 'BLOCKED_SECRET' ? [] : t.segments;
          return { ...t, segments, events: [...t.events, ...fresh], view: p.view, running: p.running, error: p.error, errorDetail: p.error_detail };
        });
        const req = p.view?.sign_request;
        if (req && !signing.current.has(id)) {
          signing.current.add(id);
          void walletSign(id, req, gasRef.current).then((o) => client.signed(id, o)).catch(() => undefined);
        }
        if (!p.running) break;
        await sleep(POLL_MS);
      }
    } catch (e) {
      patch(id, (t) => ({ ...t, running: false, error: 'Lost contact with the local server.', errorDetail: `${errorDetail(e)} (after ${POLL_RETRIES} tries). Is the server still running?` }));
    } finally {
      following.current.delete(id);
    }
  }, [client, patch]);

  const send = useCallback(async (segments: Segment[]) => {
    if (!client) return false;
    try {
      const { request_id } = await client.submit(segments);
      setTurns((ts) => [...ts, { id: request_id, segments, events: [], view: null, running: true, error: null, errorDetail: null }]);
      setSelected(request_id);
      setNotice(null);
      void follow(request_id, 0);
      return true;
    } catch (e) {
      setNotice({ text: e instanceof ApiError && e.status === 409 ? 'The previous request is still running. Try again when it finishes.' : 'Could not reach the local server.', detail: errorDetail(e) });
      return false;
    }
  }, [client, follow]);

  const act = useCallback(async (turn: Turn, action: Action) => {
    if (!client) return;
    // Marked running before the request goes out, so a second click on Sign cannot send a second confirm.
    patch(turn.id, (t) => ({ ...t, running: true, error: null, errorDetail: null }));
    try {
      await (action === 'confirm' ? client.confirm(turn.id, gas) : client[action](turn.id));
    } catch (e) {
      patch(turn.id, (t) => ({ ...t, running: false, error: 'That action did not go through. The request was not changed.', errorDetail: errorDetail(e) }));
      return;
    }
    void follow(turn.id, turn.events.at(-1)?.seq ?? 0);
  }, [client, follow, patch, gas]);

  /** Connects MetaMask (or a newly selected account) and starts a fresh conversation for that account. */
  const switchAccount = useCallback(async (address: string) => {
    if (!client) return;
    try {
      const { from } = await client.connect(address);
      setSession((s) => (s ? { ...s, from } : s));
      setTurns([]);
      setSessionName('');
      setSelected(null);
      setNotice(null);
    } catch (e) {
      setNotice({ text: e instanceof ApiError && e.status === 409 ? 'Finish the current request before switching accounts.' : 'Could not reach the local server.', detail: errorDetail(e) });
    }
  }, [client]);

  const connectWallet = useCallback(async () => {
    if (!session) return;
    const r = await walletConnect(session.chain_id, session.rpc_url);
    if ('error' in r) setNotice({ text: r.error });
    else await switchAccount(r.address);
  }, [session, switchAccount]);

  /** The server forgets the account first: if it refuses (a step is running), MetaMask keeps its permission too. */
  const disconnectWallet = useCallback(async () => {
    if (!client) return;
    try {
      await client.disconnect();
    } catch (e) {
      setNotice({ text: e instanceof ApiError && e.status === 409 ? 'Finish the current request before disconnecting.' : 'Could not reach the local server.', detail: errorDetail(e) });
      return;
    }
    await walletDisconnect();
    setSession((s) => (s ? { ...s, from: null } : s));
    setTurns([]);
    setSessionName('');
    setSelected(null);
    setNotice(null);
  }, [client]);

  const isMetaMask = session?.wallet === 'metamask';
  const chainId = session?.chain_id;
  const from = session?.from ?? null;
  useEffect(() => {
    const p = provider();
    if (!isMetaMask || !from || !p?.on) return;
    const onAccounts = (...args: unknown[]) => {
      const next = (args[0] as string[] | undefined)?.[0];
      if (!next) setSession((s) => (s ? { ...s, from: null } : s));
      else if (next.toLowerCase() !== from.toLowerCase()) void switchAccount(next);
    };
    const onChain = (...args: unknown[]) => setNotice(Number(args[0]) === chainId ? null : { text: `MetaMask switched networks. Switch it back to chain ${chainId} to sign.`, detail: `MetaMask is on chain ${Number(args[0])}; this server runs chain ${chainId}.` });
    p.on('accountsChanged', onAccounts);
    p.on('chainChanged', onChain);
    return () => {
      p.removeListener?.('accountsChanged', onAccounts);
      p.removeListener?.('chainChanged', onChain);
    };
  }, [isMetaMask, from, chainId, switchAccount]);

  // Re-read when the account changes and whenever a request finishes, since a payment moves the balance.
  const finished = turns.filter((t) => !t.running).length;
  const [balanceWei, setBalanceWei] = useState<string | null>(null);
  useEffect(() => {
    if (!client || !from) return setBalanceWei(null);
    let live = true;
    client.balance().then((r) => { if (live) setBalanceWei(r.wei); }).catch(() => { if (live) setBalanceWei(null); });
    return () => { live = false; };
  }, [client, from, finished]);

  if (fatal) return <Fatal reason={fatal} />;

  const busy = turns.some((t) => t.running);
  const current = turns.find((t) => t.id === selected) ?? turns.at(-1) ?? null;
  const openTurn = (id: string) => {
    setSelected(id);
    setPane('chat');
    requestAnimationFrame(() => document.getElementById(`turn-${id}`)?.scrollIntoView({ block: 'start', behavior: 'smooth' }));
  };
  /** Switches theme with a circle growing from the toggle (View Transitions). Instant without support or with reduced motion. */
  const toggleTheme = (e: MouseEvent<HTMLButtonElement>) => {
    const next: Theme = theme === 'dark' ? 'light' : 'dark';
    const doc = document as Document & { startViewTransition?: (update: () => void) => { ready: Promise<void> } };
    if (!doc.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) return setTheme(next);
    const r = e.currentTarget.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
    const t = doc.startViewTransition(() => {
      // The new snapshot must already have the new colours, so apply them synchronously.
      document.documentElement.dataset.theme = next;
      flushSync(() => setTheme(next));
    });
    void t.ready.then(() => document.documentElement.animate(
      { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
      { duration: 550, easing: 'cubic-bezier(0.4, 0, 0.2, 1)', pseudoElement: '::view-transition-new(root)' },
    ));
  };
  const stubbed = session ? Object.entries(session.components).filter(([, v]) => v === 'stub').map(([k]) => k) : [];

  return (
    <div style={{ '--left': `${leftW}px`, '--right': `${rightW}px` } as CSSProperties} className="grid h-[100dvh] grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)] bg-bg lg:grid-cols-[var(--left)_minmax(0,1fr)_var(--right)] lg:grid-rows-[auto_minmax(0,1fr)]">
      <header className="col-span-full flex h-14 items-center gap-2 border-b border-line px-3 sm:gap-3 sm:px-4 lg:px-6">
        <span className="shrink-0 font-mono text-[13px] font-medium tracking-tight" aria-label="access layer">
          <span className="sm:hidden" aria-hidden>acl</span>
          <span className="hidden sm:inline" aria-hidden>access&#8239;layer</span>
        </span>
        {session ? (
          <div className="flex min-w-0 items-center gap-2 text-xs text-ink-2">
            <span className="hidden rounded-md border border-line px-2 py-1 sm:inline">{session.network} · {session.chain_id}</span>
            {session.rpc_tier && (
              <span className={`hidden rounded-md border px-2 py-1 font-mono text-xs sm:inline ${session.rpc_tier === 1 ? 'border-accent/40 text-accent' : 'border-line text-ink-2'}`} title={`RPC Tier ${session.rpc_tier} (${session.rpc_trust ?? 'UNVERIFIED'})`}>
                {session.rpc_tier === 1 ? 'Tier 1 (Helios)' : `Tier ${session.rpc_tier} (${session.rpc_trust ?? 'Public RPC'})`}
              </span>
            )}
            {session.model && (
              <span
                className={`hidden max-w-[22ch] truncate rounded-md border px-2 py-1 font-mono sm:inline ${session.model.remote ? 'border-warn/40 text-warn' : 'border-line text-ink-2'}`}
                title={`Model: ${session.model.name ?? 'unknown'} via ${session.model.provider}${session.model.remote ? '. Prompts leave this machine.' : ', on this machine.'}`}
              >
                {session.model.name ?? session.model.provider}
              </span>
            )}
            {stubbed.length > 0 && (
              <span className="truncate rounded-md border border-warn/40 px-2 py-1 text-warn" title={`Stubbed components: ${stubbed.join(', ')}`}>
                Stubbed<span className="hidden sm:inline">: {stubbed.join(', ')}</span>
              </span>
            )}
          </div>
        ) : (
          <span className="h-6 w-40 animate-pulse rounded-md bg-raised" aria-hidden />
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {session && (session.from ? (
            <>
              <span className="hidden rounded-md border border-line px-2 py-1 font-mono text-xs text-ink-2 md:inline" title={session.from}>
                {session.from.slice(0, 6)}…{session.from.slice(-4)}
              </span>
              {balanceWei !== null && (
                <span className="hidden rounded-md border border-line px-2 py-1 font-mono text-xs text-ink tabular-nums md:inline" title={`${formatEther(BigInt(balanceWei))} ETH`}>
                  {Number(formatEther(BigInt(balanceWei))).toLocaleString(undefined, { maximumFractionDigits: 4 })} ETH
                </span>
              )}
              {isMetaMask && (
                <button onClick={() => void disconnectWallet()} disabled={busy} className="inline-flex min-h-9 items-center gap-1.5 rounded-lg px-2 text-xs text-ink-2 hover:bg-raised hover:text-ink disabled:cursor-not-allowed disabled:opacity-40" aria-label="Disconnect wallet" title={busy ? 'Finish the current request first' : 'Disconnect wallet'}>
                  <SignOut size={16} aria-hidden /> <span className="hidden xl:inline">Disconnect</span>
                </button>
              )}
            </>
          ) : (
            <button onClick={() => void connectWallet()} className="inline-flex min-h-10 items-center gap-2 rounded-lg bg-accent px-3 text-sm font-medium text-on-accent hover:opacity-90">
              <Wallet size={16} aria-hidden /> <span className="hidden sm:inline">Connect MetaMask</span><span className="sm:hidden">Connect</span>
            </button>
          ))}
          <label className="flex items-center gap-1.5 text-xs text-ink-2" title="Gas speed for the next transaction you sign. Fees are not part of what you approve, so this never changes the recipient or amount.">
            <span className="hidden sm:inline">Gas</span>
            <select value={gas} onChange={(e) => setGas(e.target.value as GasMode)} aria-label="Gas speed" className="min-h-9 rounded-lg border border-line bg-panel px-1 sm:px-2 text-xs text-ink capitalize focus:border-ink-3 focus:outline-none">
              {GAS_MODES.map((m) => <option key={m} value={m}>{m}</option>)}
            </select>
          </label>
          <div className="flex rounded-lg border border-line p-0.5 text-xs lg:hidden" role="tablist" aria-label="View">
            {([['side', 'Menu'], ['chat', 'Chat'], ['trace', 'Trace']] as const).map(([p, label]) => (
              <button key={p} role="tab" aria-selected={pane === p} onClick={() => setPane(p)} className={`min-h-9 rounded-md px-2 sm:px-3 ${pane === p ? 'bg-raised text-ink' : 'text-ink-2'}`}>
                {label}
              </button>
            ))}
          </div>
          <button onClick={toggleTheme} className="grid size-9 place-items-center sm:size-10 rounded-lg text-ink-2 hover:bg-raised hover:text-ink" aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}>
            {theme === 'dark' ? <Sun size={18} /> : <Moon size={18} />}
          </button>
        </div>
      </header>

      <nav aria-label="Session" className={`relative min-h-0 border-line lg:border-r ${pane === 'side' ? 'block' : 'hidden'} lg:block`}>
        <Side client={client} session={session} turns={turns} selected={current?.id ?? null} onSelect={openTurn} refresh={finished} name={sessionName} onRename={setSessionName} />
        <Resizer side="start" value={leftW} onChange={setLeftW} initial={260} min={200} max={480} label="Resize the history panel" />
      </nav>

      <main className={`min-h-0 flex-col ${pane === 'chat' ? 'flex' : 'hidden'} lg:flex`}>
        <Thread turns={turns} selected={current?.id ?? null} session={session} onSelect={(id) => { setSelected(id); setPane('trace'); }} onAct={act} onSuggest={(text) => void send([{ text, pasted: false }])} onConnect={() => void connectWallet()} />
        <div className="mx-auto w-full max-w-[760px] px-4 pb-4 lg:px-6">
          {notice && <div role="status" className="mb-2 text-sm text-warn">{notice.text}{notice.detail && <Details rows={[['Detail', notice.detail]]} />}</div>}
          <Composer disabled={!session?.from || busy} onSend={send} />
        </div>
      </main>

      <aside className={`relative min-h-0 border-line lg:border-l ${pane === 'trace' ? 'block' : 'hidden'} lg:block`}>
        <Resizer side="end" value={rightW} onChange={setRightW} initial={380} min={300} max={640} label="Resize the pipeline panel" />
        <Trace turn={current} />
      </aside>
    </div>
  );
}

function Fatal({ reason }: { reason: string }) {
  const text: Record<string, [string, string]> = {
    no_token: ['Open the link from the server', 'The UI needs the launch token the local server prints when it starts.'],
    forbidden: ['This link has expired', 'The server was restarted, so it has a new token. Open the new link it printed.'],
    offline: ['The local server is not running', 'Start it, then open the link it prints.'],
  };
  const [title, body] = text[reason] ?? text.offline!;
  return (
    <div className="grid min-h-[100dvh] place-items-center bg-bg px-4">
      <div className="w-full max-w-md rounded-2xl border border-line bg-panel p-6">
        <h1 className="text-lg font-semibold">{title}</h1>
        <p className="mt-2 text-sm text-ink-2">{body}</p>
        <pre className="mt-4 overflow-x-auto rounded-lg bg-raised p-3 font-mono text-xs text-ink">corepack pnpm --filter @acl/ui server:stub</pre>
      </div>
    </div>
  );
}
