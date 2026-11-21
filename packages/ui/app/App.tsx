import { GearSix, Moon, SidebarSimple, SignOut, Sun, Wallet } from '@phosphor-icons/react';
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent } from 'react';
import { flushSync } from 'react-dom';
import { formatEther, formatUnits } from 'viem';
import { api, ApiError, errorDetail, takeToken, type Action, type ActOptions, type FeeQuote, type Session, type WalletStatus, type TraceEvent, type View } from './api.ts';
import { AttachButton, AttachmentChips } from './Attach.tsx';
import { DocumentsList, MAX_ATTACHMENTS, useDocuments } from './Documents.tsx';
import { History, useHistory } from './History.tsx';
import { Audit } from './Audit.tsx';
import { SidePanel, initialPanelTab, rememberPanelTab, type PanelTab } from './SidePanel.tsx';
import { documentsApi } from './documents-api.ts';
import { Thread, type Approval, type PaidAddress } from './Chat.tsx';
import { isCommand } from './commands.ts';
import { Composer, type Segment } from './Composer.tsx';
import { GAS_MODES, type GasMode } from './gas.ts';
import { Resizer, useWidth } from './Resizer.tsx';
import { INTERRUPTED, loadTurns, saveTurns } from './saved-turns.ts';
import { SessionList } from './Session.tsx';
import { Settings } from './Settings.tsx';
import { Contacts, useCommands, type LocalMessage } from './Contacts.tsx';
import { useContacts } from './contacts-api.ts';
import { Trace } from './Trace.tsx';
import { atomicStatus, connect as walletConnect, disconnect as walletDisconnect, provider, sign as walletSign, unverifiedSigningWallet, useLocalGateway as walletUseLocalGateway, defaultWallet, wallets, type WalletChoice } from './wallet.ts';

export interface Turn {
  id: string;
  segments: Segment[];
  events: Array<TraceEvent & { batch: number }>;
  view: View | null;
  running: boolean;
  error: string | null;
  /** A chat command's result, made in the page. Never sent to /api/submit, so it has no events and no trace. */
  local?: LocalMessage;
  /** How the user answered this turn's "is this a transaction hash?" question. */
  hashAnswer?: 'yes' | 'no';
  /** What went wrong underneath `error`, shown under "More info". */
  errorDetail?: string | null;
  /** The wallet's own error code and text (untrusted), kept in the page for "More info". */
  walletDetail?: string;
  /** How the user answered this turn's FX conversion confirmation prompt. */
  fxAnswer?: 'yes' | 'no';
  /** Label of the clarification option clicked by the user. */
  clarificationAnswer?: string;
  clarificationCancelled?: boolean;
  /** Came back from a reload while the server still waits for MetaMask's answer, which only the old page could give. */
  staleWallet?: boolean;
}

/** A request from before a reload that the server still holds open for MetaMask (App, after loadTurns). */
const STALE_WALLET = 'This request was waiting for MetaMask when the page reloaded. Its answer went to the old page, so the server would wait up to 10 minutes and refuse new requests. If MetaMask still shows its prompt, reject it there, then press Stop waiting.';

/** A typed reply that answers a yes/no question, so "yes" is not sent to the planner as a request of its own. */
const YES = /^\s*(?:y|yes|yeah|yep|yup|correct|it is|it's a (?:tx|transaction) hash)\s*[.!]*\s*$/i;
const NO = /^\s*(?:n|no|nope|it is not|it's not|no it'?s not)\s*[.!]*\s*$/i;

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

/** One size for every chip and select in the header. */
const CHIP = 'h-8 items-center rounded-md border border-line px-2 text-xs';

/** Wide enough (Tailwind's lg) for the side panels to sit beside the chat instead of over it. */
const WIDE = '(min-width: 1024px)';
function useWide(): boolean {
  const [wide, setWide] = useState(() => matchMedia(WIDE).matches);
  useEffect(() => {
    const m = matchMedia(WIDE);
    const on = () => setWide(m.matches);
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, []);
  return wide;
}

const LEFT = { initial: 360, min: 280, max: 560 };
const RIGHT = { initial: 400, min: 320, max: 640 };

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
  // The session's name, shown in the tab title; remembered in this browser.
  const [sessionName, setSessionName] = useState(() => { try { return localStorage.getItem('acl.sessionName') ?? ''; } catch { return ''; } });
  useEffect(() => {
    document.title = sessionName.trim() ? `${sessionName.trim()} · Access Layer` : 'Access Layer';
    try { localStorage.setItem('acl.sessionName', sessionName); } catch { /* not critical */ }
  }, [sessionName]);
  const [notice, setNotice] = useState<string | null>(null);
  /**
   * Offer to move MetaMask onto the local checking gateway. Shown when this app did not add the network itself, which
   * is the common case for a chain the wallet already knows (Sepolia ships preconfigured). EIP-1193 cannot report which
   * RPC a wallet is using, so this is an offer, never a claim about where MetaMask's traffic goes.
   */
  const [gatewayOffer, setGatewayOffer] = useState(false);
  /** Settings say "only through this computer's gateway" and the last check found MetaMask on its own provider. */
  const [routeBlocked, setRouteBlocked] = useState(false);
  /** Whether MetaMask was verified to be routing traffic through this computer's local gateway (127.0.0.1:8545). */
  const [walletOnGateway, setWalletOnGateway] = useState<boolean | null>(null);
  const [walletChoices, setWalletChoices] = useState<WalletChoice[] | null>(null);
  const [pane, setPane] = useState<'chat' | 'trace'>('chat');
  const contacts = useContacts(token);
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [gas, setGas] = useState<GasMode>(initialGas);
  // Read when MetaMask is asked to sign, which happens inside a poll loop that started before any later change.
  const gasRef = useRef(gas);
  const following = useRef(new Set<string>());
  // Requests already handed to MetaMask, so a poll never opens a second MetaMask prompt for the same payload.
  const signing = useRef(new Set<string>());
  const docs = useDocuments(useMemo(() => (token ? documentsApi(token) : null), [token]));
  const [panelOpen, setPanelOpen] = useState(false);
  // A paid address handed to the Contacts form by "Save as a contact".
  const [prefill, setPrefill] = useState<PaidAddress | null>(null);
  // A contact's name sent to the message box.
  const [insert, setInsert] = useState<{ text: string; n: number } | null>(null);
  // Wide screens dock the left panel, open by default; narrow ones keep it a drawer (panelOpen).
  const wide = useWide();
  const [leftOpen, setLeftOpen] = useState(true);
  const [leftW, setLeftW] = useWidth('acl.leftWidth', LEFT.initial, LEFT.min, LEFT.max);
  const [rightW, setRightW] = useWidth('acl.rightWidth', RIGHT.initial, RIGHT.min, RIGHT.max);
  const [panelTab, setPanelTab] = useState<PanelTab>(initialPanelTab);
  const showTab = useCallback((t: PanelTab) => { setPanelTab(t); rememberPanelTab(t); }, []);
  const history = useHistory(useMemo(() => (client ? client.history : null), [client]));
  const seenProposals = useRef(new Set<string>());

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem('acl.theme', theme); } catch { /* not critical */ }
  }, [theme]);


  useEffect(() => {
    gasRef.current = gas;
    try { localStorage.setItem('acl.gas', gas); } catch { /* not critical */ }
  }, [gas]);

  useEffect(() => {
    client?.session().then(setSession).catch((e: unknown) => setFatal(e instanceof ApiError && e.status === 403 ? 'forbidden' : 'offline'));
  }, [client]);

  // The saved conversation for this chain and account: loaded when they are known, saved on every change after that.
  const turnsKey = session?.from ? `${session.chain_id}:${session.from}` : null;
  const loadedKey = useRef<string | null>(null);
  useEffect(() => {
    if (!session?.from) return;
    const loaded = loadTurns<Turn>(session.chain_id, session.from);
    setTurns(loaded);
    setSelected(null);
    loadedKey.current = turnsKey;
    // After a reload (not a server restart) the server may still hold a request open for MetaMask: offer to end it.
    for (const t of loaded) {
      if (t.error !== INTERRUPTED || !client) continue;
      void client.poll(t.id, t.events.at(-1)?.seq ?? 0).then((p) => {
        if (p.running && p.view?.sign_request) patch(t.id, (x) => ({ ...x, error: STALE_WALLET, staleWallet: true }));
      }, () => undefined); // 404: the server restarted and the job is gone, so "interrupted" is already right
    }
  }, [turnsKey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (session?.from && loadedKey.current === turnsKey) saveTurns(session.chain_id, session.from, turns);
  }, [turns]); // eslint-disable-line react-hooks/exhaustive-deps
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
          void walletSign(id, req, gasRef.current)
            .then((o) => {
              if (o.status !== 'ERROR' || !o.detail) return client.signed(id, o);
              // An unverified wallet's refusal is this page's own text (wallet.ts `sign`), not something MetaMask said.
              const walletDetail = unverifiedSigningWallet() ? o.detail : `MetaMask said: ${o.detail}`;
              patch(id, (t) => ({ ...t, walletDetail }));
              return client.signed(id, { status: 'ERROR', code: o.code });
            })
            .catch(() => undefined);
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

  const appendLocal = useCallback((local: LocalMessage) => {
    // Unique across reloads: saved turns come back with their ids.
    const id = `local-${crypto.randomUUID()}`;
    setTurns((ts) => [...ts, { id, segments: [], events: [], view: null, running: false, error: null, local }]);
    return id;
  }, []);
  const updateLocal = useCallback((id: string, local: LocalMessage) => patch(id, (t) => ({ ...t, local })), [patch]);
  const commands = useCommands(contacts, appendLocal, updateLocal);

  /**
   * Answers the sanitiser's "is this a transaction hash?" (Chat.tsx shows the buttons). Code decides this, never the
   * model: yes runs the same message again with that value marked as a hash; no treats it as a private key and stops.
   */
  const answerHash = useCallback(async (turn: Turn, yes: boolean) => {
    if (!client) return false;
    try {
      const { request_id } = await client.answerHash(turn.id, yes);
      // "No" means it was a private key: drop it from the page too, as a blocked secret is.
      patch(turn.id, (t) => ({ ...t, hashAnswer: yes ? 'yes' : 'no', segments: yes ? t.segments : [] }));
      setNotice(null);
      if (request_id) {
        setTurns((ts) => [...ts, { id: request_id, segments: [{ text: 'Yes, it is a transaction hash.', pasted: false }], events: [], view: null, running: true, error: null }]);
        setSelected(request_id);
        void follow(request_id, 0);
      }
      return true;
    } catch (e) {
      setNotice(e instanceof ApiError && e.status === 409 ? 'That question is no longer open. Send the message again.' : 'Could not reach the local server.');
      return false;
    }
  }, [client, follow, patch]);

  const answerFx = useCallback(async (turn: Turn, confirm: boolean) => {
    if (!client) return false;
    try {
      const { request_id } = await client.answerFx(turn.id, confirm);
      patch(turn.id, (t) => ({ ...t, fxAnswer: confirm ? 'yes' : 'no' }));
      setNotice(null);
      if (request_id) {
        setTurns((ts) => [...ts, { id: request_id, segments: [{ text: 'Confirmed FX conversion rate.', pasted: false }], events: [], view: null, running: true, error: null }]);
        setSelected(request_id);
        void follow(request_id, 0);
      }
      return true;
    } catch (e) {
      setNotice(e instanceof ApiError && e.status === 409 ? 'That FX quote is no longer open. Send the message again.' : 'Could not reach the local server.');
      return false;
    }
  }, [client, follow, patch]);

  const answerClarification = useCallback(async (
    turn: Turn,
    slot: 'recipient' | 'amount' | 'asset' | 'spender' | 'chain' | 'limit' | 'period' | 'expiry',
    candidateId: string,
    label: string,
  ) => {
    if (!client) return false;
    try {
      const { request_id } = await client.answerClarification(turn.id, slot, candidateId);
      patch(turn.id, (t) => ({ ...t, clarificationAnswer: label }));
      setNotice(null);
      setTurns((ts) => [...ts, { id: request_id, segments: [{ text: `Selected: ${label}`, pasted: false }], events: [], view: null, running: true, error: null }]);
      setSelected(request_id);
      void follow(request_id, 0);
      return true;
    } catch (e) {
      setNotice(e instanceof ApiError && e.status === 409 ? 'That clarification is no longer open. Send the message again.' : 'Could not reach the local server.');
      return false;
    }
  }, [client, follow, patch]);

  const cancelClarification = useCallback(async (turn: Turn) => {
    if (!client) return false;
    try {
      await client.cancelClarification(turn.id);
      patch(turn.id, (t) => ({ ...t, clarificationCancelled: true }));
      setNotice(null);
      return true;
    } catch {
      setNotice('Could not reach the local server.');
      return false;
    }
  }, [client, patch]);

  const send = useCallback(async (segments: Segment[]) => {
    if (!client) return false;
    // "/save", "/contacts", "/forget", "/help": handled in the page and on /api/contacts, never sent to /api/submit.
    // Always true, so the composer clears even on a refusal (a secret typed after a command must not stay on screen).
    if (isCommand(segments)) {
      setNotice(null);
      await commands.handle(segments);
      return true;
    }
    // A typed "yes" or "no" right after the transaction-hash question answers it, like the buttons do.
    const open = turns.filter((t) => !t.local).at(-1);
    if (open?.view?.hash_question && !open.hashAnswer && !open.running && segments.every((s) => !s.pasted)) {
      const typed = segments.map((s) => s.text).join('');
      if (YES.test(typed)) return answerHash(open, true);
      if (NO.test(typed)) return answerHash(open, false);
    }
    try {
      const { request_id } = await client.submit(segments, docs.attached.map((d) => d.id));
      docs.clearAttached();
      setTurns((ts) => [...ts, { id: request_id, segments, events: [], view: null, running: true, error: null }]);
      setSelected(request_id);
      setNotice(null);
      void follow(request_id, 0);
      return true;
    } catch (e) {
      // 423: the server refuses requests until the settings file is fixed (or asks for Tor, which is not built yet).
      if (e instanceof ApiError && e.status === 423) {
        setNotice('Your settings need attention before requests can run.');
        setSettingsOpen(true);
        return false;
      }
      setNotice(e instanceof ApiError && e.status === 503 ? 'Not connected to the network: its public nodes are not answering. Nothing was sent. Try again in a minute.' : e instanceof ApiError && e.status === 409 ? (turns.some((t) => t.staleWallet) ? 'A request from before the reload is still waiting for MetaMask. Press Stop waiting on it, then send again.' : 'The previous request is still running. Try again when it finishes.') : e instanceof ApiError && e.status === 404 ? 'An attached document was deleted. Remove it and try again.' : 'Could not reach the local server.');
      return false;
    }
  }, [client, follow, commands, docs, turns, answerHash]);

  /** A request one of the app's own buttons started (Settings, Permissions): shown and followed like a typed one. */
  const startedByApp = useCallback((request_id: string, label: string) => {
    setTurns((ts) => [...ts, { id: request_id, segments: [{ text: label, pasted: false }], events: [], view: null, running: true, error: null }]);
    setSelected(request_id);
    setNotice(null);
    void follow(request_id, 0);
  }, [follow]);

  /**
   * Does MetaMask read through this computer's gateway? The server picks a random address, MetaMask is asked its
   * balance, and the server says whether that read reached the gateway from the extension (src/wallet-route.ts).
   * Verified on connection, focus, before confirm, and on user demand.
   */
  const checkWalletRoute = useCallback(async (): Promise<boolean> => {
    const p = provider();
    if (!client || !p || session?.wallet !== 'metamask') {
      setWalletOnGateway(true);
      return true;
    }
    try {
      const { address } = await client.walletProbe();
      await p.request({ method: 'eth_getBalance', params: [address, 'latest'] }).catch(() => null);
      const { on_gateway } = await client.walletRoute();
      setWalletOnGateway(on_gateway);
      setRouteBlocked(Boolean(session.wallet_route === 'GATEWAY_ONLY' && !on_gateway));
      if (on_gateway) setGatewayOffer(false);
      return on_gateway;
    } catch {
      setWalletOnGateway(false);
      if (session.wallet_route === 'GATEWAY_ONLY') setRouteBlocked(true);
      return false;
    }
  }, [client, session?.wallet, session?.wallet_route]);

  const act = useCallback(async (turn: Turn, action: Action, opts?: ActOptions) => {
    if (!client) return;
    if (action === 'stopWaiting') {
      // 409: the server's wait already ended (answered from another tab, or timed out); either way nothing is waiting.
      await client.stopWaiting(turn.id).catch(() => undefined);
      patch(turn.id, (t) => ({ ...t, running: false, staleWallet: false, error: 'Stopped waiting for MetaMask. If you confirmed in MetaMask before the reload, check its Activity: that transaction may have been sent, and this app did not check or record it.' }));
      return;
    }
    // The server approves only the digest this screen showed (a rebuilt request has a new one), and checks the box itself.
    const digest = turn.view?.pending?.digest ?? '';
    const taint_ack = opts?.taint_ack ?? false;
    // Marked running before the request goes out, so a second click on Sign cannot send a second confirm.
    patch(turn.id, (t) => ({ ...t, running: true, error: null, errorDetail: null }));
    const offGateway = (e: unknown) => e instanceof ApiError && e.status === 428 && e.code === 'WALLET_NOT_ON_GATEWAY';
    try {
      // In strict mode (GATEWAY_ONLY), verify MetaMask still routes through the gateway before handing the transaction to sign.
      if (action === 'confirm' && session?.wallet === 'metamask' && session?.wallet_route === 'GATEWAY_ONLY') {
        const ok = await checkWalletRoute();
        if (!ok) {
          setRouteBlocked(true);
          patch(turn.id, (t) => ({
            ...t,
            running: false,
            error: "Your Settings send MetaMask's traffic only through this computer's gateway, and MetaMask is still using its own RPC provider, so nothing was handed to it to sign. Point MetaMask's Sepolia at the gateway (see below), then press Sign again. The request was not changed.",
          }));
          return;
        }
      }
      try {
        await (action === 'confirm' ? client.confirm(turn.id, gas, digest, taint_ack) : client[action](turn.id));
      } catch (e) {
        // The setting asks for the gateway: check where MetaMask reads now, and sign if it passes.
        if (action !== 'confirm' || !offGateway(e) || !(await checkWalletRoute())) throw e;
        await client.confirm(turn.id, gas, digest, taint_ack);
      }
    } catch (e) {
      if (offGateway(e)) {
        setRouteBlocked(true);
        patch(turn.id, (t) => ({ ...t, running: false, error: "Your Settings send MetaMask's traffic only through this computer's gateway, and MetaMask is still using its own RPC provider, so nothing was handed to it to sign. Point MetaMask's Sepolia at the gateway (see below), then press Sign again. The request was not changed." }));
        return;
      }
      patch(turn.id, (t) => ({ ...t, running: false, error: 'That action did not go through. The request was not changed.', errorDetail: errorDetail(e) }));
      return;
    }
    void follow(turn.id, turn.events.at(-1)?.seq ?? 0);
  }, [client, follow, patch, gas, session?.wallet, session?.wallet_route, checkWalletRoute]);

  /** Connects MetaMask (or a newly selected account) and starts a fresh conversation for that account. */
  const switchAccount = useCallback(async (address: string) => {
    if (!client) return;
    try {
      const atomic = session?.chain_id === undefined ? undefined : await atomicStatus(address, session.chain_id);
      const { from } = await client.connect(address, atomic);
      setSession((s) => (s ? { ...s, from } : s));
      setTurns([]);
      setSelected(null);
      setNotice(null);
      seenProposals.current.clear();
    } catch (e) {
      setNotice(e instanceof ApiError && e.status === 409 ? 'Finish the current request before switching accounts.' : 'Could not reach the local server.');
    }
  }, [client, session?.chain_id]);

  /** The default wallet from Settings if it is installed; else with several wallets the user picks; else the only one. */
  const connectWallet = useCallback(async (rdns?: string) => {
    if (!session) return;
    const found = wallets();
    const preferred = defaultWallet();
    if (rdns === undefined && preferred && found.some((w) => w.rdns === preferred)) rdns = preferred;
    if (rdns === undefined && found.length > 1) return setWalletChoices(found);
    setWalletChoices(null);
    const r = await walletConnect(session.chain_id, session.rpc_url, rdns ?? found[0]?.rdns);
    if ('error' in r) setNotice(r.error);
    else {
      // We only know the wallet is on the gateway when this call is what put it there.
      // Built-in Sepolia (11155111) cannot be switched via wallet_addEthereumChain from a web page.
      setGatewayOffer(session.wallet === 'metamask' && session.chain_id !== 11155111 && !r.gatewayAdded);
      await switchAccount(r.address);
    }
  }, [session, switchAccount]);

  /** The user accepted the offer: ask MetaMask to use the gateway for this chain. Declining leaves everything as it was. */
  const useGateway = useCallback(async () => {
    if (!session) return;
    const r = await walletUseLocalGateway(session.chain_id, session.rpc_url);
    if ('error' in r) setNotice(r.error);
    else if (!routeBlocked) setGatewayOffer(false);
    else if (await checkWalletRoute()) setNotice(null);
  }, [session, routeBlocked, checkWalletRoute]);

  /** The server forgets the account first: if it refuses (a step is running), MetaMask keeps its permission too. */
  const disconnectWallet = useCallback(async () => {
    if (!client) return;
    try {
      await client.disconnect();
    } catch (e) {
      setNotice(e instanceof ApiError && e.status === 409 ? 'Finish the current request before disconnecting.' : 'Could not reach the local server.');
      return;
    }
    await walletDisconnect();
    setSession((s) => (s ? { ...s, from: null } : s));
    setWalletOnGateway(null);
    setTurns([]);
    setSelected(null);
    setNotice(null);
  }, [client]);

  const isMetaMask = session?.wallet === 'metamask';
  const chainId = session?.chain_id;
  const from = session?.from ?? null;
  useEffect(() => {
    if (!client || !from) return;
    let active = true;
    const pollProposals = async () => {
      try {
        const { proposals } = await client.proposals();
        if (!active) return;
        for (const p of proposals) {
          if (seenProposals.current.has(p.request_id)) continue;
          seenProposals.current.add(p.request_id);
          const label = `MCP agent proposal: send ${p.amount} ${p.token} to ${p.to}`;
          setTurns((ts) => [...ts, { id: p.request_id, segments: [{ text: label, pasted: false }], events: [], view: null, running: false, error: null }]);
          setSelected((cur) => cur ?? p.request_id);
          void follow(p.request_id, 0);
        }
      } catch { /* ignore transient poll errors */ }
    };
    void pollProposals();
    const timer = setInterval(() => void pollProposals(), 1_000);
    return () => { active = false; clearInterval(timer); };
  }, [client, from, follow]);
  useEffect(() => {
    const p = provider();
    if (!isMetaMask || !from || !p?.on) return;
    const onAccounts = (...args: unknown[]) => {
      const next = (args[0] as string[] | undefined)?.[0];
      if (!next) setSession((s) => (s ? { ...s, from: null } : s));
      else if (next.toLowerCase() !== from.toLowerCase()) void switchAccount(next);
    };
    const onChain = (...args: unknown[]) => setNotice(Number(args[0]) === chainId ? null : `MetaMask switched networks. Switch it back to chain ${chainId} to sign.`);
    p.on('accountsChanged', onAccounts);
    p.on('chainChanged', onChain);
    return () => {
      p.removeListener?.('accountsChanged', onAccounts);
      p.removeListener?.('chainChanged', onChain);
    };
  }, [isMetaMask, from, chainId, switchAccount]);

  useEffect(() => {
    if (!isMetaMask || !from) {
      setWalletOnGateway(null);
      return;
    }
    void checkWalletRoute();
    const onFocus = () => { void checkWalletRoute(); };
    window.addEventListener('focus', onFocus);
    const interval = setInterval(() => { void checkWalletRoute(); }, 30_000);
    return () => {
      window.removeEventListener('focus', onFocus);
      clearInterval(interval);
    };
  }, [isMetaMask, from, checkWalletRoute]);

  // The server restarts on the other network (scripts/app.ts) with the same token; reload once it answers there.
  const [switching, setSwitching] = useState(false);
  const switchNetwork = useCallback(async (to: 'anvil' | 'sepolia') => {
    if (!client) return;
    if (turns.length > 0 && !confirm('Switching networks restarts the server and clears this conversation. Continue?')) return;
    setSwitching(true);
    try {
      await client.switchNetwork(to);
    } catch (e: unknown) {
      setSwitching(false);
      setNotice(e instanceof ApiError && e.status === 409 ? 'Wait for the current request to finish, then switch networks.' : 'Could not reach the local server.');
      return;
    }
    const want = to === 'anvil' ? 31337 : 11155111;
    let wentDown = false;
    for (let i = 0; i < 120; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const s = await client.session().catch(() => null);
      if (!s) { wentDown = true; continue; }
      if (s.chain_id === want) return location.reload();
      if (wentDown) break; // back up on the old network: the new one failed to start
    }
    setSwitching(false);
    setNotice(`Could not start on ${to === 'anvil' ? 'Anvil' : 'Sepolia'}. See the server's terminal.`);
    client.session().then(setSession).catch(() => setFatal('offline'));
  }, [client, turns.length]);

  const [tierSwitching, setTierSwitching] = useState(false);
  const switchTier = useCallback(async (targetTier: 'unified' | 'tier1' | 'tier2' | 'tier3') => {
    if (!client) return;
    setTierSwitching(true);
    try {
      const res = await client.switchTier(targetTier);
      if (res.ok) {
        setSession((s) => s ? {
          ...s,
          rpc_tier: res.tier,
          rpc_trust: res.trust,
          rpc_mode: res.mode,
          mpt_verified: res.mpt_verified,
        } : s);
        const label =
          targetTier === 'unified'
            ? 'Unified (Tier 1+2 Hybrid)'
            : targetTier === 'tier1'
            ? 'Tier 1 (Helios Light Client)'
            : targetTier === 'tier2'
            ? 'Tier 2 (Public RPC Privacy Pool)'
            : 'Tier 3 (Local Anvil)';

        if (session?.wallet === 'metamask' && walletOnGateway === false) {
          setNotice(`Preferred tier set to ${label}. Note: MetaMask is currently routing directly to Infura. Point MetaMask's RPC to http://127.0.0.1:8545 to route through this tier.`);
        } else {
          setNotice(`Active RPC layer switched to ${label}.`);
        }
      } else {
        setNotice(res.reason ?? 'Failed to switch tier.');
      }
    } catch (e: any) {
      setNotice(e?.message ?? 'Failed to switch tier.');
    } finally {
      setTierSwitching(false);
    }
  }, [client, session?.wallet, walletOnGateway]);

  const isMetaMaskOnInfura = session?.wallet === 'metamask' && walletOnGateway === false;

  const currentTierOption: 'unified' | 'tier1' | 'tier2' | 'tier3' =
    session?.rpc_tier === 1
      ? 'tier1'
      : session?.rpc_trust === 'MPT_VERIFIED' || session?.mpt_verified
      ? 'unified'
      : session?.rpc_tier === 2
      ? 'tier2'
      : session?.rpc_tier === 3
      ? 'tier3'
      : 'unified';
  // Re-read when the account changes and whenever a request finishes, since a payment moves the balance.
  const finished = turns.filter((t) => !t.running).length;
  const [wallet, setWallet] = useState<WalletStatus | null>(null);
  // 503 wrong_chain: the server's node is not serving this network (public Sepolia nodes down, local fallback active).
  // Asked again every 30 s until it is back; the server retries the public nodes on each ask.
  const [chainDown, setChainDown] = useState(false);
  // The network fee for the request waiting for approval: asked when it appears, when the gas speed changes, and every
  // 15 s while it waits (fees move with each block). A failed estimate shows as unavailable, never as a guess.
  const awaiting = turns.findLast((t) => !t.running && t.view?.state === 'AWAITING_CONFIRM' && t.view.pending)?.id ?? null;
  const [fee, setFee] = useState<{ request_id: string; quote: FeeQuote | null; gas: string } | null>(null);
  const [feeTick, setFeeTick] = useState(0);
  useEffect(() => {
    if (!client || !awaiting) return setFee(null);
    let live = true;
    client.fee(awaiting, gas)
      .then((quote) => { if (live) setFee({ request_id: awaiting, quote, gas }); })
      .catch(() => { if (live) setFee({ request_id: awaiting, quote: null, gas }); });
    return () => { live = false; };
  }, [client, awaiting, gas, feeTick]);
  useEffect(() => {
    if (!awaiting) return;
    const t = setInterval(() => setFeeTick((n) => n + 1), 15_000);
    return () => clearInterval(t);
  }, [awaiting]);
  const [recheck, setRecheck] = useState(0);
  useEffect(() => {
    if (!client || !from) return setWallet(null);
    let live = true;
    client.balance()
      .then((r) => { if (live) { setWallet(r); setChainDown(false); } })
      .catch((e: unknown) => { if (live) { setWallet(null); setChainDown(e instanceof ApiError && e.status === 503); } });
    return () => { live = false; };
  }, [client, from, finished, recheck]);
  useEffect(() => {
    if (!chainDown) return;
    const t = setInterval(() => setRecheck((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, [chainDown]);

  if (fatal) return <Fatal reason={fatal} />;

  const busy = turns.some((t) => t.running);
  const requests = turns.filter((t) => !t.local);
  const current = requests.find((t) => t.id === selected) ?? requests.at(-1) ?? null;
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
  const showPanel = wide ? leftOpen : panelOpen;
  // Every waiting card gets the ask-twice check; only the newest gets a fee (the one fetched).
  const approvalFor = (t: Turn): Approval | null => (t.view?.state === 'AWAITING_CONFIRM' && t.view.pending ? {
    request_id: t.id,
    gas,
    latest: t.id === awaiting,
    estimating: fee?.request_id !== t.id,
    quote: fee?.request_id === t.id ? fee.quote : null,
    // The user's own ask-twice preferences that matched, decided by the policy engine (R18), not by this page.
    double: t.view.verdict?.preferences?.filter((p) => p.effect === 'CONFIRM_TWICE') ?? [],
  } : null);
  /** From the Session list: select the request, show its trace, and scroll the chat to it. */
  const openTurn = (id: string) => {
    setSelected(id);
    setPane('chat');
    if (!wide) setPanelOpen(false);
    requestAnimationFrame(() => document.getElementById(`turn-${id}`)?.scrollIntoView({ block: 'start', behavior: 'smooth' }));
  };
  const savedAddresses = new Set(contacts.contacts.map((c) => c.address.toLowerCase()));
  const saveContact = (paid: PaidAddress) => {
    setPrefill(paid);
    showTab('contacts');
    if (wide) setLeftOpen(true);
    else setPanelOpen(true);
  };
  const closePanel = () => (wide ? setLeftOpen(false) : setPanelOpen(false));
  const stubbed = session ? Object.entries(session.components).filter(([, v]) => v === 'stub').map(([k]) => k) : [];

  return (
    <div style={{ '--left': `${leftW}px`, '--right': `${rightW}px` } as CSSProperties} className={`grid h-[100dvh] grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)] bg-bg lg:grid-rows-[auto_minmax(0,1fr)] ${showPanel && wide ? 'lg:grid-cols-[var(--left)_minmax(0,1fr)_var(--right)]' : 'lg:grid-cols-[minmax(0,1fr)_var(--right)]'}`}>
      <header className="col-span-full flex min-h-14 flex-wrap items-center gap-x-2 gap-y-2 border-b border-line px-3 py-2 sm:flex-nowrap sm:gap-3 sm:px-4 sm:py-0 lg:px-6">
        <button onClick={() => (wide ? setLeftOpen((o) => !o) : setPanelOpen(true))} aria-expanded={showPanel} className="-ml-2 grid size-10 shrink-0 place-items-center rounded-lg text-ink-2 hover:bg-raised hover:text-ink" aria-label="Open contacts, history and documents" title="Contacts, history and documents">
          <SidebarSimple size={20} />
        </button>
        <span className="hidden shrink-0 font-mono text-[13px] font-medium tracking-tight sm:inline">access&#8239;layer</span>
        {session ? (
          <div className="flex min-w-0 items-center gap-2 text-xs text-ink-2">
            {session.can_switch ? (
              <select
                aria-label="Network"
                title={`${session.network} · chain ${session.chain_id}`}
                value={switching ? '' : session.chain_id === 31337 ? 'anvil' : 'sepolia'}
                disabled={switching || busy}
                onChange={(e) => void switchNetwork(e.target.value as 'anvil' | 'sepolia')}
                className={`${CHIP} inline-flex cursor-pointer bg-panel pr-1 text-ink hover:border-ink-3 disabled:cursor-wait disabled:opacity-60`}
              >
                {switching && <option value="">Switching…</option>}
                <option value="anvil">Anvil</option>
                <option value="sepolia">Sepolia</option>
              </select>
            ) : (
              <span className={`${CHIP} hidden sm:inline-flex`} title={`chain ${session.chain_id}`}>{session.network}</span>
            )}
            {session.rpc_tier && (
              <div className="relative inline-flex items-center gap-1.5">
                <select
                  aria-label="RPC Egress Tier"
                  value={tierSwitching ? '' : currentTierOption}
                  disabled={tierSwitching || busy}
                  onChange={(e) => void switchTier(e.target.value as 'unified' | 'tier1' | 'tier2' | 'tier3')}
                  className={`${CHIP} inline-flex font-mono pr-1 text-xs transition-opacity ${
                    isMetaMaskOnInfura
                      ? 'border-dashed border-ink-3/40 text-ink-3/60 bg-raised/20 cursor-pointer opacity-50 hover:opacity-75'
                      : currentTierOption === 'unified' || session.rpc_tier === 1
                      ? 'border-accent/40 text-accent bg-panel hover:border-accent cursor-pointer'
                      : 'border-line text-ink-2 bg-panel hover:border-ink-3 cursor-pointer'
                  } disabled:cursor-wait`}
                  title={
                    isMetaMaskOnInfura
                      ? "Shadowed / Inactive on Infura: MetaMask is currently connected directly to Infura. Egress tiers (Unified, Tier 1, Tier 2) only protect transactions and reads routed through the Local Gateway (http://127.0.0.1:8545). Select a tier to set your preference."
                      : currentTierOption === 'unified'
                      ? "Unified (Tier 1+2 Hybrid): State reads cryptographically verified via Merkle Patricia Trie proofs against block state root with active decoy padding (k=8) and Tor anonymity."
                      : currentTierOption === 'tier1'
                      ? "Tier 1: Helios light client (consensus validated)."
                      : currentTierOption === 'tier2'
                      ? "Tier 2: Public RPC (cross-checked independent providers with Tor & k=8 decoy padding)."
                      : "Tier 3: Local Node (Anvil)."
                  }
                >
                  {tierSwitching && <option value="">Switching…</option>}
                  <option value="unified">Unified (Tier 1+2)</option>
                  <option value="tier1">Tier 1 (Helios)</option>
                  <option value="tier2">Tier 2 (Public RPC)</option>
                  {session.chain_id === 31337 && <option value="tier3">Tier 3 (Local Anvil)</option>}
                </select>
                {isMetaMaskOnInfura && (
                  <span
                    className="hidden xl:inline text-[10px] text-ink-3/60 font-mono"
                    title="MetaMask traffic bypasses the local gateway. Point MetaMask's Sepolia RPC to http://127.0.0.1:8545 to activate the selected tier."
                  >
                    (Shadowed)
                  </span>
                )}
              </div>
            )}
            {session.wallet === 'metamask' && session.from && (
              walletOnGateway === true ? (
                <button
                  type="button"
                  onClick={() => {
                    void checkWalletRoute().then((ok) => {
                      setNotice(ok ? "Verified: MetaMask is actively routing through this computer's gateway (127.0.0.1:8545)." : "MetaMask route changed: now reading through its default provider (Infura).");
                      setTimeout(() => setNotice(null), 4000);
                    });
                  }}
                  className={`${CHIP} inline-flex items-center gap-1.5 font-mono border-ok/40 text-ok hover:border-ok cursor-pointer`}
                  title="MetaMask RPC route verified: reading and broadcasting through this computer's local gateway (http://127.0.0.1:8545). Protected by decoy padding, role-splitting, and DLP. Click to re-verify."
                >
                  <span className="size-1.5 rounded-full bg-ok" />
                  <span className="hidden sm:inline">Wallet:</span> Local Gateway
                </button>
              ) : walletOnGateway === false ? (
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard.writeText(session.rpc_url ?? 'http://127.0.0.1:8545');
                    setNotice('Copied Gateway RPC URL (http://127.0.0.1:8545) to clipboard!');
                    setGatewayOffer(true);
                    setTimeout(() => setNotice(null), 3000);
                  }}
                  className={`${CHIP} inline-flex items-center gap-1.5 font-mono border-warn/40 text-warn hover:border-warn cursor-pointer`}
                  title="MetaMask is using its default provider (Infura). Balance reads and transaction broadcasts bypass your local gateway. Click to copy the local gateway RPC URL and view setup steps."
                >
                  <span className="size-1.5 rounded-full bg-warn" />
                  <span className="hidden sm:inline">Wallet:</span> MetaMask (Infura)
                </button>
              ) : (
                <span
                  className={`${CHIP} inline-flex items-center gap-1.5 font-mono border-line text-ink-2`}
                  title="Checking whether MetaMask reads through this computer's local gateway..."
                >
                  <span className="size-1.5 rounded-full bg-ink-2 animate-pulse" />
                  <span className="hidden sm:inline">Wallet:</span> Checking…
                </span>
              )
            )}
            {session.model && (
              <span
                className={`${CHIP} hidden max-w-[16ch] truncate font-mono md:inline-flex ${session.model.remote ? 'border-warn/40 text-warn' : 'border-line text-ink-2'}`}
                title={`Model: ${session.model.name ?? 'unknown'} via ${session.model.provider}${session.model.remote ? '. Prompts leave this machine.' : ', on this machine.'}`}
              >
                {/* "qwen3:4b-instruct-2507-q4_K_M" reads as "qwen3:4b"; the title has the full name. */}
                {session.model.name?.split('-')[0] ?? session.model.provider}
              </span>
            )}
            {stubbed.length > 0 && (
              <span className={`${CHIP} inline-flex truncate border-warn/40 text-warn`} title={`Stubbed components: ${stubbed.join(', ')}`}>
                Stubbed<span className="hidden sm:inline">: {stubbed.join(', ')}</span>
              </span>
            )}
          </div>
        ) : (
          <span className="h-8 w-28 animate-pulse rounded-md bg-raised" aria-hidden />
        )}
        {/* Phones: a full-width second row under the header; tablets: inline. */}
        <div className="order-last flex basis-full rounded-lg border border-line p-0.5 text-xs sm:order-none sm:basis-auto lg:hidden" role="tablist" aria-label="View">
          {([['chat', 'Chat'], ['trace', 'Trace']] as const).map(([p, label]) => (
            <button key={p} role="tab" aria-selected={pane === p} onClick={() => setPane(p)} className={`min-h-9 flex-1 rounded-md px-3 transition-colors ${pane === p ? 'bg-raised text-ink' : 'text-ink-2 hover:text-ink'}`}>
              {label}
            </button>
          ))}
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {session && (session.from ? (
            <>
              <span className={`${CHIP} hidden font-mono text-ink-2 lg:inline-flex`} title={session.from}>
                {session.from.slice(0, 6)}…{session.from.slice(-4)}
              </span>
              {session.tor_status && session.tor_status !== 'off' && (
                <span
                  className={`${CHIP} inline-flex ${session.tor_status === 'connected' ? 'border-ok/40 text-ok' : 'border-bad/40 text-bad'}`}
                  title={session.tor_status === 'connected' ? 'Non-local RPC traffic is routed strictly through Tor SOCKS5.' : 'Tor SOCKS5 proxy is unreachable. Non-local RPC requests will fail closed (no direct fallback).'}
                >
                  {session.tor_status === 'connected' ? 'Tor connected' : 'Tor unreachable'}
                </span>
              )}
              {chainDown && (
                <span className={`${CHIP} inline-flex border-warn/40 text-warn`} title={`The public ${session.network} nodes are not answering, so balances and fees cannot be read and requests are paused. Retrying every 30 seconds.`}>
                  {session.network.split(' ').find((w) => /sepolia/i.test(w)) ?? 'Network'} unreachable
                </span>
              )}
              {wallet?.wei != null && <WalletMenu wallet={wallet} wei={wallet.wei} />}
              {isMetaMask && (
                <button onClick={() => void disconnectWallet()} disabled={busy} className="inline-flex min-h-9 items-center gap-1.5 rounded-lg px-2 text-xs text-ink-2 hover:bg-raised hover:text-ink disabled:cursor-not-allowed disabled:opacity-40" aria-label="Disconnect wallet" title={busy ? 'Finish the current request first' : 'Disconnect wallet'}>
                  <SignOut size={16} aria-hidden /> <span className="hidden xl:inline">Disconnect</span>
                </button>
              )}
            </>
          ) : (
            <button onClick={() => void connectWallet()} className="inline-flex min-h-10 items-center gap-2 rounded-lg bg-accent px-3 text-sm font-medium text-on-accent hover:opacity-90">
              <Wallet size={16} aria-hidden /> <span className="hidden sm:inline">Connect wallet</span><span className="sm:hidden">Connect</span>
            </button>
          ))}
          <label className="flex shrink-0 items-center gap-1.5 text-xs text-ink-2" title="Gas speed for the next transaction you sign. Fees are not part of what you approve, so this never changes the recipient or amount.">
            <span className="hidden sm:inline">Gas</span>
            <select value={gas} onChange={(e) => setGas(e.target.value as GasMode)} aria-label="Gas speed" className={`${CHIP} inline-flex cursor-pointer bg-panel pr-1 text-ink capitalize hover:border-ink-3`}>
              {GAS_MODES.map((m) => <option key={m} value={m}>{m}</option>)}
            </select>
          </label>
          <button onClick={() => setSettingsOpen(true)} className="grid size-10 place-items-center rounded-lg text-ink-2 hover:bg-raised hover:text-ink" aria-label="Settings" title="Settings">
            <GearSix size={18} />
          </button>
          <button onClick={toggleTheme} className="grid size-10 place-items-center rounded-lg text-ink-2 hover:bg-raised hover:text-ink" aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}>
            {theme === 'dark' ? <Sun size={18} /> : <Moon size={18} />}
          </button>
        </div>
      </header>

      <SidePanel open={showPanel} docked={wide} tab={panelTab} onTab={showTab} onClose={closePanel} edge={<Resizer side="start" value={leftW} onChange={setLeftW} {...LEFT} label="Resize the contacts, history and documents panel" />}>
        {panelTab === 'session' && <SessionList turns={turns} selected={current?.id ?? null} onSelect={openTurn} name={sessionName} onRename={setSessionName} />}
        {panelTab === 'contacts' && <Contacts state={contacts} busy={busy} network={session?.network ?? null} prefill={prefill} onUse={(c) => { setInsert((p) => ({ text: c.label, n: (p?.n ?? 0) + 1 })); setPane('chat'); if (!wide) setPanelOpen(false); }} />}
        {panelTab === 'history' && <History state={history} explorer={session?.explorer_url ?? null} network={session?.network ?? null} active={showPanel && panelTab === 'history'} />}
        {panelTab === 'audit' && <Audit client={client} active={showPanel && panelTab === 'audit'} />}
        {panelTab === 'documents' && (
          <DocumentsList
            docs={docs.docs}
            attachedIds={new Set(docs.attached.map((d) => d.id))}
            canAttach={docs.attached.length < MAX_ATTACHMENTS}
            onUse={(d) => { docs.attach(d); if (!wide) setPanelOpen(false); }}
            onDelete={(id) => void docs.remove(id)}
          />
        )}
      </SidePanel>

      <main className={`min-h-0 flex-col ${pane === 'chat' ? 'flex' : 'hidden'} lg:flex`}>
        <Thread turns={turns} selected={current?.id ?? null} session={session} onSelect={(id) => { setSelected(id); setPane('trace'); }} onAct={act} onAnswerHash={(t, yes) => void answerHash(t, yes)} onAnswerFx={(t, yes) => void answerFx(t, yes)} onAnswerClarification={(t, slot, cid, label) => void answerClarification(t, slot, cid, label)} onCancelClarification={(t) => void cancelClarification(t)} onSuggest={(text) => void send([{ text, pasted: false }])} onConnect={() => void connectWallet()} onLocal={(id, m, a) => void commands.act(id, m, a)} savedAddresses={savedAddresses} onSaveContact={saveContact} approvalFor={approvalFor} />
        <div className="mx-auto w-full max-w-[760px] px-4 pb-4 lg:px-6">
          {(notice ?? docs.error) && <p role="status" className="mb-2 text-sm text-warn">{notice ?? docs.error}</p>}
          {routeBlocked && session && (
            <div role="status" className="mb-2 p-3 rounded border border-warn/40 bg-warn/10 text-sm text-ink">
              <div className="font-semibold text-warn mb-1">MetaMask Gateway Routing Required</div>
              <p className="mb-2 text-ink-2">
                Signing waits until MetaMask reads through this computer's gateway (Settings: MetaMask's traffic).
                In MetaMask, open the network menu, choose Edit on Sepolia, and set the RPC URL to:
                <code className="mx-1 px-1.5 py-0.5 rounded bg-line/40 font-mono text-accent">{session.rpc_url ?? 'http://127.0.0.1:8545'}</code>
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className="px-2.5 py-1 text-xs rounded bg-surface border border-line hover:border-accent text-ink cursor-pointer"
                  onClick={() => {
                    void navigator.clipboard.writeText(session.rpc_url ?? 'http://127.0.0.1:8545');
                    setNotice('Copied RPC URL to clipboard!');
                    setTimeout(() => setNotice(null), 3000);
                  }}
                >
                  📋 Copy RPC URL
                </button>
                {session.chain_id !== 11155111 && (
                  <button type="button" className="px-2.5 py-1 text-xs rounded bg-surface border border-line hover:border-accent text-ink cursor-pointer" onClick={() => void useGateway()}>
                    Use the local gateway
                  </button>
                )}
                <button
                  type="button"
                  className="px-2.5 py-1 text-xs rounded bg-accent/20 border border-accent/40 text-accent hover:bg-accent/30 cursor-pointer font-medium"
                  onClick={() => void checkWalletRoute().then((ok) => setNotice(ok ? "MetaMask now reads through this computer's gateway. Press Sign again." : "MetaMask is still not reading through the gateway. Check that the RPC URL is saved in MetaMask."))}
                >
                  🔄 Check again
                </button>
              </div>
            </div>
          )}
          {gatewayOffer && !routeBlocked && session && (
            <div role="status" className="mb-2 p-3 rounded border border-line bg-surface/60 text-sm text-ink">
              <p className="mb-2 text-ink-2">
                MetaMask is currently using its own provider. Point MetaMask to your local gateway (<code className="font-mono text-accent">{session.rpc_url ?? 'http://127.0.0.1:8545'}</code>) to protect your reads with decoy padding, role-splitting and DLP.
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className="px-2.5 py-1 text-xs rounded bg-surface border border-line hover:border-accent text-ink cursor-pointer"
                  onClick={() => {
                    void navigator.clipboard.writeText(session.rpc_url ?? 'http://127.0.0.1:8545');
                    setNotice('Copied RPC URL to clipboard!');
                    setTimeout(() => setNotice(null), 3000);
                  }}
                >
                  📋 Copy RPC URL
                </button>
                {session.chain_id !== 11155111 && (
                  <button type="button" className="px-2.5 py-1 text-xs rounded bg-surface border border-line hover:border-accent text-ink cursor-pointer" onClick={() => void useGateway()}>
                    Use the local gateway
                  </button>
                )}
                <button type="button" className="px-2.5 py-1 text-xs rounded border border-line text-ink-2 hover:text-ink cursor-pointer" onClick={() => setGatewayOffer(false)}>
                  Keep MetaMask's
                </button>
              </div>
            </div>
          )}
          <Composer
            disabled={!session?.from || busy}
            onSend={send}
            insert={insert}
            attachButton={<AttachButton disabled={!session?.from || busy || docs.attached.length >= MAX_ATTACHMENTS} uploading={docs.uploading} onFiles={(f) => void docs.upload(f.slice(0, MAX_ATTACHMENTS - docs.attached.length))} />}
            attachments={<AttachmentChips docs={docs.attached} onRemove={docs.detach} />}
          />
        </div>
      </main>

      <aside className={`relative min-h-0 border-line lg:border-l ${pane === 'trace' ? 'block' : 'hidden'} lg:block`}>
        <Resizer side="end" value={rightW} onChange={setRightW} {...RIGHT} label="Resize the pipeline panel" />
        <Trace turn={current} />
      </aside>
      {walletChoices && <WalletPicker choices={walletChoices} onPick={(rdns) => void connectWallet(rdns)} onClose={() => setWalletChoices(null)} />}
      {token && <Settings token={token} open={settingsOpen} onClose={() => setSettingsOpen(false)} onNewConversation={() => { setTurns([]); setSelected(null); }} onAppRequest={startedByApp} />}
    </div>
  );
}

/** Four decimals at most; a balance too small to show is "<0.0001", never a misleading 0. The exact value is in the title. */
const amount = (base: string, decimals: number) => {
  const v = BigInt(base);
  if (v === 0n) return '0';
  const n = Number(formatUnits(v, decimals));
  return n < 0.0001 ? '<0.0001' : n.toLocaleString(undefined, { maximumFractionDigits: 4 });
};

/** The ETH balance in the header; opens to the token balances and how much of today's limits is left. */
/** Native modal <dialog>: focus stays inside, Escape closes it. */
function WalletPicker({ choices, onPick, onClose }: { choices: WalletChoice[]; onPick: (rdns: string) => void; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => ref.current?.showModal(), []);
  return (
    <dialog ref={ref} onClose={onClose} onClick={(e) => e.target === ref.current && ref.current.close()} aria-labelledby="wallet-picker-title" className="m-auto w-[min(360px,calc(100vw-32px))] rounded-xl border border-line bg-panel p-4 text-ink shadow-xl backdrop:bg-black/40">
      <h2 id="wallet-picker-title" className="mb-3 text-base font-semibold">Choose a wallet</h2>
      <ul className="space-y-2">
        {choices.map((w) => (
          <li key={w.rdns}>
            <button onClick={() => onPick(w.rdns)} className="flex min-h-11 w-full items-center gap-3 rounded-lg border border-line px-3 text-left text-sm hover:bg-raised">
              {w.icon ? <img src={w.icon} alt="" className="size-6 rounded" /> : <Wallet size={24} aria-hidden />}
              {w.name}
            </button>
          </li>
        ))}
      </ul>
    </dialog>
  );
}

function WalletMenu({ wallet, wei }: { wallet: WalletStatus; wei: string }) {
  const menu = useRef<HTMLDetailsElement>(null);
  // <details> stays open on its own; close it on a click elsewhere or Escape.
  useEffect(() => {
    const close = (e: Event) => {
      const el = menu.current;
      if (el?.open && (e instanceof KeyboardEvent ? e.key === 'Escape' : !el.contains(e.target as Node))) el.open = false;
    };
    addEventListener('pointerdown', close);
    addEventListener('keydown', close);
    return () => { removeEventListener('pointerdown', close); removeEventListener('keydown', close); };
  }, []);
  return (
    <details ref={menu} className="relative hidden md:block">
      <summary className={`${CHIP} flex cursor-pointer list-none font-mono text-ink tabular-nums hover:border-ink-3 [&::-webkit-details-marker]:hidden`} title={`${formatEther(BigInt(wei))} ETH`}>
        {amount(wei, 18)} ETH
      </summary>
      <div className="absolute right-0 z-30 mt-2 w-64 rounded-xl border border-line bg-panel p-3 text-xs shadow-xl">
        <p className="mb-1 font-medium text-ink-2">Balances</p>
        <ul className="mb-3 space-y-1 font-mono tabular-nums">
          <li className="flex justify-between"><span>ETH</span><span>{amount(wei, 18)}</span></li>
          {wallet.tokens.map((t) => (
            <li key={t.symbol} className="flex justify-between"><span>{t.symbol}</span><span>{t.amount === null ? 'n/a' : amount(t.amount, t.decimals)}</span></li>
          ))}
        </ul>
        <p className="mb-1 font-medium text-ink-2">Left today</p>
        <ul className="space-y-2">
          {wallet.today.map((l) => {
            const daily = BigInt(l.daily);
            const spent = BigInt(l.spent);
            const left = spent >= daily ? 0n : daily - spent;
            const used = daily === 0n ? 100 : Number((spent * 100n) / daily);
            return (
              <li key={l.symbol}>
                <div className="flex justify-between font-mono tabular-nums"><span>{l.symbol}</span><span>{amount(left.toString(), l.decimals)} of {amount(l.daily, l.decimals)}</span></div>
                <div className="mt-1 h-1 rounded-full bg-raised" role="progressbar" aria-label={`${l.symbol} daily limit used`} aria-valuenow={Math.min(used, 100)} aria-valuemin={0} aria-valuemax={100}>
                  <div className={`h-1 rounded-full ${used >= 100 ? 'bg-bad' : used >= 80 ? 'bg-warn' : 'bg-accent'}`} style={{ width: `${Math.min(used, 100)}%` }} />
                </div>
              </li>
            );
          })}
        </ul>
        <p className="mt-3 text-[11px] text-ink-3">Change limits in Settings.</p>
      </div>
    </details>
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
