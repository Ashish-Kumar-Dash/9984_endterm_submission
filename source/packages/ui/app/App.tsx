import { ArrowsClockwise, BookOpen, Check, CopySimple, Info, GearSix, Moon, SidebarSimple, SignOut, Sun, Wallet } from '@phosphor-icons/react';
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent } from 'react';
import { flushSync } from 'react-dom';
import { formatEther, formatUnits } from 'viem';
import { api, ApiError, errorDetail, takeToken, type Action, type ActOptions, type FeeQuote, type ReminderItem, type Session, type WalletStatus, type TraceEvent, type View } from './api.ts';
import { AttachButton, AttachmentChips } from './Attach.tsx';
import { DocumentsList, MAX_ATTACHMENTS, useDocuments } from './Documents.tsx';
import { History, useHistory } from './History.tsx';
import { Audit } from './Audit.tsx';
import { RemindersTab, useReminders } from './Reminders.tsx';
import { SidePanel, initialPanelTab, rememberPanelTab, type PanelTab } from './SidePanel.tsx';
import { documentsApi, type StoredDoc } from './documents-api.ts';
import { Thread, type Approval, type PaidAddress } from './Chat.tsx';
import { isCommand } from './commands.ts';
import { Composer, type Segment } from './Composer.tsx';
import { GAS_MODES, type GasMode } from './gas.ts';
import { Resizer, useWidth } from './Resizer.tsx';
import { INTERRUPTED, loadTurns, recallable, saveTurns } from './saved-turns.ts';
import { SessionList } from './Session.tsx';
import { Settings } from './Settings.tsx';
import { Contacts, useCommands, type LocalMessage } from './Contacts.tsx';
import { useContacts } from './contacts-api.ts';
import { Manual } from './Manual.tsx';
import { Tour } from './Tour.tsx';
import { ErrorBoundary } from './ErrorBoundary.tsx';
import { Trace } from './Trace.tsx';
import { atomicStatus, connect as walletConnect, disconnect as walletDisconnect, provider, sign as walletSign, unverifiedSigningWallet, useLocalGateway as walletUseLocalGateway, defaultWallet, walletName, wallets, type WalletChoice } from './wallet.ts';

export type TurnDoc = Pick<StoredDoc, 'id' | 'name' | 'type' | 'size'>;

export interface Turn {
  id: string;
  segments: Segment[];
  documents?: TurnDoc[];
  events: Array<TraceEvent & { batch: number }>;
  view: View | null;
  running: boolean;
  /** Stop (square button, Esc) still works on this running request. */
  stoppable?: boolean;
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
  /** True after user filled missing amount/recipient details for a due reminder prompt. */
  reminderPaySubmitted?: boolean;
  /** Came back from a reload while the server still waits for MetaMask's answer, which only the old page could give. */
  staleWallet?: boolean;
  /** Started by the app as the next payment of the user's list, not typed: shown without a message bubble of its own. */
  queueStep?: boolean;
  /** Sent from the composer, so Up and Down can bring it back (saved-turns.ts `recallable`). */
  typed?: boolean;
  /** User's decision on a batch checklist confirmation dialog. */
  batchDecision?: { confirmed: boolean; count: number; total: number } | null;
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

/** One size for every chip and select in the header. Status chips are tinted by meaning; selects keep a border to read as controls. */
const CHIP = 'h-8 items-center rounded-md px-2 text-xs';
const SELECT = `${CHIP} border border-line bg-panel`;
const TONE = { neutral: 'bg-raised text-ink-2', ok: 'bg-ok/10 text-ok', warn: 'bg-warn/10 text-warn', bad: 'bg-bad/10 text-bad' } as const;
/** Header icon buttons: one size, one hover. */
const ICON_BTN = 'grid size-9 shrink-0 place-items-center rounded-lg hover:bg-raised hover:text-ink';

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
  const recall = useMemo(() => recallable(turns), [turns]);
  const [selected, setSelected] = useState<string | null>(null);
  const [pipelineCleared, setPipelineCleared] = useState(false);
  const selectTurn = useCallback((id: string | null) => {
    setSelected(id);
    setPipelineCleared(id === null);
  }, []);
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
  /** True from the wallet prompt until the server knows the account: the chat shows the chain loader meanwhile. */
  const [connecting, setConnecting] = useState(false);
  const [pane, setPane] = useState<'chat' | 'trace'>('chat');
  const contacts = useContacts(token);
  useEffect(() => { if (contacts.renamed) setNotice(contacts.renamed); }, [contacts.renamed]);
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
  // A quote from an assistant reply, for the message box (quote.ts).
  const [quote, setQuote] = useState<{ text: string; n: number } | null>(null);
  // Wide screens dock the left panel, open by default; narrow ones keep it a drawer (panelOpen).
  const wide = useWide();
  const [leftOpen, setLeftOpen] = useState(true);
  // The pipeline column on wide screens; narrow screens use the Chat / Trace tabs instead.
  const [rightOpen, setRightOpen] = useState(true);
  const [manualOpen, setManualOpen] = useState(false);
  const [tourOpen, setTourOpen] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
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
    client?.session().then((s) => {
      setSession(s);
      if (s.server_id) {
        try {
          const prev = localStorage.getItem('acl.serverId');
          localStorage.setItem('acl.serverId', s.server_id);
          if (prev !== s.server_id) {
            setSelected(null);
            setPipelineCleared(true);
          }
        } catch { /* not critical */ }
      }
    }).catch((e: unknown) => setFatal(e instanceof ApiError && e.status === 403 ? 'forbidden' : 'offline'));
  }, [client]);

  // The saved conversation for this chain and account: loaded when they are known, saved on every change after that.
  const turnsKey = session?.from ? `${session.chain_id}:${session.from}` : null;
  const reminders = useReminders(client, turnsKey);
  const remindersRefreshRef = useRef(reminders.refresh);
  remindersRefreshRef.current = reminders.refresh;
  const wideRef = useRef(wide);
  wideRef.current = wide;
  const openedDueIds = useRef(new Set<string>());
  useEffect(() => {
    openedDueIds.current.clear();
  }, [turnsKey]);
  useEffect(() => {
    if (reminders.due.length === 0) return;
    let hasNewDue = false;
    for (const r of reminders.due) {
      if (!openedDueIds.current.has(r.reminder_id)) {
        openedDueIds.current.add(r.reminder_id);
        hasNewDue = true;
      }
    }
    if (hasNewDue) {
      showTab('reminders');
      if (wideRef.current) setLeftOpen(true);
      else setPanelOpen(true);
    }
  }, [reminders.due, showTab]);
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
    if (session?.from && loadedKey.current === turnsKey) saveTurns(session.chain_id, session.from, turns, session.transcripts === 'ON');
  }, [turns]); // eslint-disable-line react-hooks/exhaustive-deps
  // Pasting the server's link into a tab already on this page changes only the hash, which does not reload it,
  // so the new token would never be read. Reload, and takeToken picks it up.
  useEffect(() => {
    const onHash = () => { if (new URLSearchParams(location.hash.slice(1)).has('token')) location.reload(); };
    addEventListener('hashchange', onHash);
    return () => removeEventListener('hashchange', onHash);
  }, []);

  const clearConversation = useCallback(() => {
    setTurns([]);
    setSelected(null);
    setPipelineCleared(true);
    setNotice(null);
    if (session?.from) saveTurns(session.chain_id, session.from, [], false);
    void client?.clearChat().catch(() => undefined);
  }, [client, session?.chain_id, session?.from]);

  const patch = useCallback((id: string, f: (t: Turn) => Turn) => setTurns((ts) => ts.map((t) => (t.id === id ? f(t) : t))), []);

  /** `follow`, for the queue step that starts the next one (a callback cannot name itself). */
  const followRef = useRef<(id: string, after: number) => Promise<void>>(async () => undefined);
  /**
   * The next payment of the user's list, once this one was sent and checked (POST_VERIFIED). The server decides: it starts
   * it only from the step running now and only once, so a second tab or a reload cannot start one twice.
   */
  const nextInQueue = useCallback(async (id: string) => {
    if (!client) return;
    try {
      const { request_id } = await client.queueNext(id);
      setTurns((ts) => [...ts, { id: request_id, segments: [], events: [], view: null, running: true, error: null, queueStep: true }]);
      selectTurn(request_id);
      void followRef.current(request_id, 0);
    } catch {
      // 409: already started elsewhere, stopped, or the last one. Nothing to do.
    }
  }, [client]);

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
          return { ...t, segments, events: [...t.events, ...fresh], view: p.view, running: p.running, stoppable: p.stoppable ?? false, error: p.error, errorDetail: p.error_detail };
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
        if (!p.running) {
          void remindersRefreshRef.current();
          const q = p.view?.queue;
          if (q && !q.stopped && q.remaining > 0 && p.view?.state === 'POST_VERIFIED') void nextInQueue(id);
          break;
        }
        await sleep(POLL_MS);
      }
    } catch (e) {
      patch(id, (t) => ({ ...t, running: false, error: 'Lost contact with the local server.', errorDetail: `${errorDetail(e)} (after ${POLL_RETRIES} tries). Is the server still running?` }));
    } finally {
      following.current.delete(id);
    }
  }, [client, patch, nextInQueue]);
  followRef.current = follow;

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
        selectTurn(request_id);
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
        selectTurn(request_id);
        void follow(request_id, 0);
      }
      return true;
    } catch (e) {
      setNotice(e instanceof ApiError && e.status === 409 ? 'That FX quote is no longer open. Send the message again.' : 'Could not reach the local server.');
      return false;
    }
  }, [client, follow, patch]);

  const confirmBatch = useCallback(async (turn: Turn, confirm: boolean, selectedIndices?: number[]) => {
    if (!client) return false;
    const total = turn.view?.batch_proposal?.steps.length ?? 0;
    const count = confirm ? (selectedIndices ? selectedIndices.length : total) : 0;
    try {
      const { request_id } = await client.confirmBatch(turn.id, confirm, selectedIndices);
      patch(turn.id, (t) => ({ ...t, batchDecision: { confirmed: confirm && count > 0, count, total } }));
      setNotice(null);
      if (request_id) {
        setTurns((ts) => [
          ...ts,
          {
            id: request_id,
            segments: [{ text: `Confirmed ${count} of ${total} batch transaction${count === 1 ? '' : 's'}.`, pasted: false }],
            events: [],
            view: null,
            running: true,
            error: null,
          },
        ]);
        setSelected(request_id);
        void follow(request_id, 0);
      }
      return true;
    } catch (e) {
      setNotice(e instanceof ApiError && e.status === 409 ? 'That batch confirmation is no longer open. Send the message again.' : 'Could not reach the local server.');
      return false;
    }
  }, [client, follow, patch]);

  // "Initiate payment" on a yes to "can you send…?" (BUGS #110): the server runs the same words again as a fresh request.
  const initiate = useCallback(async (turn: Turn) => {
    if (!client) return false;
    try {
      const { request_id } = await client.initiate(turn.id);
      patch(turn.id, (t) => (t.view?.readiness ? { ...t, view: { ...t.view, readiness: { ...t.view.readiness, initiated: true } } } : t));
      setNotice(null);
      setTurns((ts) => [...ts, { id: request_id, segments: [{ text: 'Initiate payment.', pasted: false }], events: [], view: null, running: true, error: null }]);
      selectTurn(request_id);
      void follow(request_id, 0);
      return true;
    } catch (e) {
      setNotice(e instanceof ApiError && e.status === 409 ? 'That answer is no longer open. Ask again.' : 'Could not reach the local server.');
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
      selectTurn(request_id);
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
    if (segments.length === 0 && docs.attached.length === 0) return false;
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
      const attachedDocs: TurnDoc[] = docs.attached.map(({ id, name, type, size }) => ({ id, name, type, size }));
      const { request_id } = await client.submit(segments, attachedDocs.map((d) => d.id));
      docs.clearAttached();
      setTurns((ts) => {
        const updated = ts.map((t) => (t.view?.reminder_pay_question && !t.reminderPaySubmitted ? { ...t, reminderPaySubmitted: true } : t));
        // If replying in-place to cancel an open reminder ask, reload that turn's view instead of adding a duplicate bubble.
        if (updated.some((t) => t.id === request_id)) return updated;
        return [...updated, { id: request_id, segments, ...(attachedDocs.length ? { documents: attachedDocs } : {}), events: [], view: null, running: true, error: null, typed: true }];
      });
      selectTurn(request_id);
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
    selectTurn(request_id);
    setNotice(null);
    void follow(request_id, 0);
  }, [follow]);

  const payReminder = useCallback(async (r: ReminderItem) => {
    if (!client) return;
    try {
      const { request_id } = await client.payReminder(r.reminder_id);
      setTurns((ts) => [...ts, { id: request_id, segments: [{ text: r.summary, pasted: false }], events: [], view: null, running: true, error: null }]);
      selectTurn(request_id);
      setPane('chat');
      if (!wide) setPanelOpen(false);
      setNotice(null);
      void follow(request_id, 0);
      void reminders.refresh();
    } catch (e) {
      setNotice(e instanceof ApiError && e.status === 409 ? 'Finish the current request or connect your wallet first.' : 'Could not start reminder payment.');
    }
  }, [client, follow, reminders, wide]);

  const saveReminderDraft = useCallback(async (turn: Turn, save: boolean, override?: { date?: string; time?: string }) => {
    if (!client) return;
    try {
      const res = await client.saveReminderDraft(turn.id, save, override);
      if (res.saved && res.reminder) {
        patch(turn.id, (t) => ({
          ...t,
          view: t.view ? { ...t.view, state: 'EXPLAINED', reminder_proposal: null, reminder_saved: { reminder_id: res.reminder!.reminder_id, summary: res.reminder!.summary, due_display: res.reminder!.due_display } } : t.view,
        }));
        void reminders.refresh();
      } else {
        patch(turn.id, (t) => ({
          ...t,
          view: t.view ? { ...t.view, state: 'EXPLAINED', reminder_proposal: null, reminder_cancelled: true } : t.view,
        }));
      }
      setNotice(null);
    } catch {
      setNotice('Could not update that reminder. Check the date/time and try again.');
    }
  }, [client, patch, reminders]);

  const pickReminderSchedule = useCallback(async (turn: Turn, due_at: string) => {
    if (!client) return;
    try {
      await client.pickReminderSchedule(turn.id, due_at);
      setNotice(null);
      void follow(turn.id, turn.events.at(-1)?.seq ?? 0);
    } catch {
      setNotice('Could not select that reminder date.');
    }
  }, [client, follow]);

  const saveDeferredReminder = useCallback(async (turn: Turn) => {
    if (!client) return;
    try {
      const res = await client.saveDeferredReminder(turn.id);
      if (res.saved) {
        patch(turn.id, (t) => ({
          ...t,
          view: t.view ? { ...t.view, state: 'EXPLAINED', defer_reminder: null, reminder_saved: { reminder_id: res.reminder.reminder_id, summary: res.reminder.summary, due_display: res.reminder.due_display } } : t.view,
        }));
        void reminders.refresh();
        setNotice(null);
      }
    } catch {
      setNotice('Could not save payment reminder.');
    }
  }, [client, patch, reminders]);

  const answerReminderPay = useCallback(async (turn: Turn, payload: { amount?: string; token?: string; recipient?: string; recipient_pasted?: boolean }) => {
    if (!client) return;
    try {
      const { request_id } = await client.answerReminderPay(turn.id, payload);
      patch(turn.id, (t) => ({ ...t, reminderPaySubmitted: true }));
      const desc = [payload.amount ? `${payload.amount}${payload.token ? ` ${payload.token}` : ''}` : null, payload.recipient ? `to ${payload.recipient}` : null].filter(Boolean).join(' ');
      setTurns((ts) => [...ts, { id: request_id, segments: [{ text: desc || 'Payment details', pasted: Boolean(payload.recipient_pasted) }], events: [], view: null, running: true, error: null }]);
      selectTurn(request_id);
      setNotice(null);
      void follow(request_id, 0);
      void reminders.refresh();
    } catch (e) {
      setNotice(e instanceof ApiError && e.status === 409 ? 'Finish the current request first.' : 'Could not prepare reminder payment.');
    }
  }, [client, follow, patch, reminders]);

  const cancelReminderPay = useCallback(async (turn: Turn) => {
    if (!client) return;
    try {
      await client.cancelReminderPay(turn.id);
      patch(turn.id, (t) => ({ ...t, view: t.view ? { ...t.view, state: 'EXPLAINED', reminder_pay_question: null, reminder_cancelled: true } : t.view }));
      void reminders.refresh();
    } catch {
      setNotice('Could not cancel reminder payment.');
    }
  }, [client, patch, reminders]);

  /**
   * Does MetaMask read through this computer's gateway? The server picks a random address, MetaMask is asked its
   * balance, and the server says whether that read reached the gateway from the extension (src/wallet-route.ts).
   * Asked once when MetaMask connects, when the user clicks the wallet chip, and when the "only through this
   * computer's gateway" setting made the server refuse to sign (428). Not on a timer: each check is a read MetaMask
   * sends to its own provider when it is not on the gateway.
   */
  const checkWalletRoute = useCallback(async (): Promise<boolean> => {
    const p = provider();
    if (!client || !p || session?.wallet !== 'metamask') {
      setWalletOnGateway(null);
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
    if (action === 'retry') {
      try {
        const { request_id } = await client.retry(turn.id);
        // The server answers retryable: false from now on; this turn's view is not polled again, so say it here.
        patch(turn.id, (t) => ({ ...t, view: t.view && { ...t.view, retryable: false, retried: true } }));
        startedByApp(request_id, 'Retry of the earlier request');
      } catch (e) {
        // Refused for this request (already retried, or its job is gone): the button goes; busy or offline, it stays.
        const transient = e instanceof ApiError && (e.status === 503 || (e.status === 409 && e.code === 'busy_or_wrong_state'));
        if (!transient) patch(turn.id, (t) => ({ ...t, view: t.view && { ...t.view, retryable: false } }));
        setNotice(e instanceof ApiError && e.status === 503
          ? 'Not connected to the network: its public nodes are not answering. Nothing was sent. Try again in a minute.'
          : e instanceof ApiError && e.status === 409 && e.code === 'busy_or_wrong_state' ? 'The previous request is still running. Try again when it finishes.' : 'This request cannot be retried. Ask again in a new message.');
      }
      return;
    }
    // The server approves only the digest this screen showed (a rebuilt request has a new one), and checks the box itself.
    const digest = turn.view?.pending?.digest ?? '';
    const taint_ack = opts?.taint_ack ?? false;
    const confirm_twice = opts?.confirm_twice ?? false;
    const words_ack = opts?.words_ack ?? false;
    // Marked running before the request goes out, so a second click on Sign cannot send a second confirm.
    patch(turn.id, (t) => ({ ...t, running: true, error: null, errorDetail: null }));
    const offGateway = (e: unknown) => e instanceof ApiError && e.status === 428 && e.code === 'WALLET_NOT_ON_GATEWAY';
    try {
      try {
        await (action === 'confirm' ? client.confirm(turn.id, gas, digest, taint_ack, confirm_twice, words_ack) : client[action](turn.id));
      } catch (e) {
        // The setting asks for the gateway: check where MetaMask reads now, and sign if it passes.
        if (action !== 'confirm' || !offGateway(e) || !(await checkWalletRoute())) throw e;
        await client.confirm(turn.id, gas, digest, taint_ack, confirm_twice, words_ack);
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
  }, [client, follow, patch, gas, checkWalletRoute, startedByApp]);

  /** Stop: the server drops whatever this request comes back with; the next poll shows it as stopped. */
  const stop = useCallback(async (id: string) => {
    if (!client) return;
    patch(id, (t) => ({ ...t, stoppable: false }));
    try {
      await client.stop(id);
    } catch {
      setNotice('Too late to stop: it had already finished or started signing. See its reply.');
    }
  }, [client, patch]);

  /** Continue after Stop: the same message runs again from the start, as a new request. */
  const continueStopped = useCallback(async (turn: Turn) => {
    if (!client) return;
    try {
      const { request_id } = await client.continueStopped(turn.id);
      patch(turn.id, (t) => ({ ...t, view: t.view && { ...t.view, stopped: { continuable: false } } }));
      setTurns((ts) => [...ts, { id: request_id, segments: turn.segments, events: [], view: null, running: true, error: null }]);
      selectTurn(request_id);
      setNotice(null);
      void follow(request_id, 0);
    } catch (e) {
      setNotice(e instanceof ApiError && e.status === 409 ? 'Another request is running, or this one was already continued. Try again when it finishes.'
        : e instanceof ApiError && e.status === 404 ? 'The server no longer has this request (it restarted). Type the payment again.'
          : 'Could not continue it: the local server or the network is not answering.');
    }
  }, [client, patch, follow]);

  const stoppableId = turns.findLast((t) => t.running && t.stoppable)?.id ?? null;
  // Escape stops the running request, like the square button. An open dialog keeps Escape for itself.
  useEffect(() => {
    if (!stoppableId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('dialog[open]')) return;
      void stop(stoppableId);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [stoppableId, stop]);

  /** Connects MetaMask (or a newly selected account) and starts a fresh conversation for that account. */
  const switchAccount = useCallback(async (address: string) => {
    if (!client) return;
    try {
      const atomic = session?.chain_id === undefined ? undefined : await atomicStatus(address, session.chain_id);
      const { from } = await client.connect(address, atomic, !unverifiedSigningWallet());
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
    setConnecting(true);
    try {
      const r = await walletConnect(session.chain_id, session.rpc_url, rdns ?? found[0]?.rdns);
      if ('error' in r) setNotice(r.error);
      else {
        // We only know the wallet is on the gateway when this call is what put it there.
        // Built-in Sepolia (11155111) cannot be switched via wallet_addEthereumChain from a web page.
        setGatewayOffer(session.wallet === 'metamask' && session.chain_id !== 11155111 && !r.gatewayAdded);
        await switchAccount(r.address);
      }
    } finally {
      setConnecting(false);
    }
  }, [session, switchAccount]);

  /** The user accepted the offer: ask MetaMask to use the gateway for this chain. Declining leaves everything as it was. */
  const acceptGatewayOffer = useCallback(async () => {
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
          const label = p.stopped
            ? `MCP agent proposal, stopped by your settings (the agent was not told): send ${p.amount} ${p.token} to ${p.to}`
            : `MCP agent proposal: send ${p.amount} ${p.token} to ${p.to}`;
          setTurns((ts) => [...ts, { id: p.request_id, segments: [{ text: label, pasted: false }], events: [], view: null, running: false, error: null }]);
          setSelected((cur) => cur ?? p.request_id);
          setPipelineCleared(false);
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

  // Once per connected account: where MetaMask reads, for the wallet chip. Clicking the chip checks again.
  const routeCheck = useRef(checkWalletRoute);
  routeCheck.current = checkWalletRoute;
  useEffect(() => {
    if (!isMetaMask || !from) {
      setWalletOnGateway(null);
      return;
    }
    void routeCheck.current();
  }, [isMetaMask, from]);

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
  const current = pipelineCleared ? null : (requests.find((t) => t.id === selected) ?? requests.at(-1) ?? null);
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
    selectTurn(id);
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
    <div style={{ '--left': `${leftW}px`, '--right': `${rightW}px` } as CSSProperties} className={`grid h-[100dvh] grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)] bg-[image:var(--bg-grad)] bg-fixed lg:grid-rows-[auto_minmax(0,1fr)] ${showPanel && wide ? (rightOpen ? 'lg:grid-cols-[var(--left)_minmax(0,1fr)_var(--right)]' : 'lg:grid-cols-[var(--left)_minmax(0,1fr)]') : rightOpen ? 'lg:grid-cols-[minmax(0,1fr)_var(--right)]' : 'lg:grid-cols-[minmax(0,1fr)]'}`}>
      <header className="col-span-full flex min-h-14 flex-wrap items-center gap-x-2 gap-y-2 border-b border-line bg-panel px-3 py-2 sm:flex-nowrap sm:gap-3 sm:px-4 sm:py-0 lg:px-5">
        <button data-tour="left-toggle" onClick={() => (wide ? setLeftOpen((o) => !o) : setPanelOpen(true))} aria-expanded={showPanel} className={`-ml-1.5 ${ICON_BTN} ${showPanel ? 'text-ink' : 'text-ink-2'}`} aria-label={showPanel ? 'Hide contacts, history and documents' : 'Show contacts, history and documents'} title={showPanel ? 'Hide the side panel' : 'Show contacts, history and documents'}>
          <SidebarSimple size={20} />
        </button>
        <span className="hidden shrink-0 font-mono text-[13px] font-medium tracking-tight sm:inline">access&#8239;layer</span>
        {session ? (
          <div className="flex min-w-0 items-center gap-2 text-xs text-ink-2">
            {session.can_switch ? (
              <select
                data-tour="network"
                aria-label="Network"
                title={`${session.network} · chain ${session.chain_id}`}
                value={switching ? '' : session.chain_id === 31337 ? 'anvil' : 'sepolia'}
                disabled={switching || busy}
                onChange={(e) => void switchNetwork(e.target.value as 'anvil' | 'sepolia')}
                className={`${SELECT} inline-flex cursor-pointer pr-1 text-ink hover:border-ink-3 disabled:cursor-wait disabled:opacity-60`}
              >
                {switching && <option value="">Switching…</option>}
                <option value="anvil">Anvil</option>
                <option value="sepolia">Sepolia</option>
              </select>
            ) : (
              <span data-tour="network" className={`${CHIP} ${TONE.neutral} hidden max-w-[18ch] truncate sm:inline-flex`} title={`${session.network} · chain ${session.chain_id}`}>{session.network}</span>
            )}
            {session.wallet === 'metamask' && session.from && walletOnGateway !== null && (
              <button
                type="button"
                onClick={() => {
                  if (walletOnGateway) {
                    void checkWalletRoute().then((ok) => setNotice(ok ? "MetaMask reads through this computer's gateway." : 'MetaMask now reads through its own provider, not this computer\'s gateway.'));
                  } else {
                    if (session.rpc_url) void navigator.clipboard.writeText(session.rpc_url).catch(() => undefined);
                    setGatewayOffer(true);
                  }
                }}
                className={`${CHIP} hidden cursor-pointer items-center gap-1.5 font-mono hover:brightness-95 sm:inline-flex ${walletOnGateway ? TONE.ok : TONE.warn}`}
                title={walletOnGateway
                  ? `A test read from ${walletName()} reached this computer's gateway, so ${walletName()} reads and broadcasts through it. Click to check again.`
                  : `A test read from ${walletName()} did not reach this computer's gateway: ${walletName()} reads and broadcasts through the RPC it is set to${walletName() === 'MetaMask' ? ' (Infura for its built-in Sepolia)' : ''}, which sees your IP address and balance reads. Click to copy the gateway URL and see how to set it up.`}
              >
                <span className={`size-1.5 rounded-full ${walletOnGateway ? 'bg-ok' : 'bg-warn'}`} />
                {walletName()}: {walletOnGateway ? 'gateway' : 'own RPC'}
              </button>
            )}
            {session.model && (
              <span
                data-tour="model"
                className={`${CHIP} hidden max-w-[18ch] truncate font-mono sm:inline-flex ${session.model.remote ? TONE.warn : TONE.ok}`}
                title={`Model: ${session.model.name ?? 'unknown'} via ${session.model.provider}${session.model.remote ? '. Prompts leave this machine.' : ', on this machine.'}`}
              >
                {/* "qwen3:4b-instruct-2507-q4_K_M" reads as "qwen3:4b"; the title has the full name. */}
                {session.model.name?.split('-')[0] ?? session.model.provider}
              </span>
            )}
            {stubbed.length > 0 && (
              <span className={`${CHIP} ${TONE.warn} inline-flex min-w-0 truncate`} title={`Stubbed components: ${stubbed.join(', ')}`}>
                Stubbed<span className="hidden 2xl:inline">: {stubbed.join(', ')}</span>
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
        <div className="flex w-full shrink-0 items-center justify-between gap-1 sm:ml-auto sm:w-auto sm:justify-start sm:gap-1.5">
          {session && (session.from ? (
            <>
              {session.tor_status && session.tor_status !== 'off' && (
                <span
                  className={`${CHIP} inline-flex ${session.tor_status === 'connected' ? TONE.ok : TONE.bad}`}
                  title={session.tor_status === 'connected' ? 'Non-local RPC traffic is routed strictly through Tor SOCKS5.' : 'Tor SOCKS5 proxy is unreachable. Non-local RPC requests will fail closed (no direct fallback).'}
                >
                  {session.tor_status === 'connected' ? 'Tor connected' : 'Tor unreachable'}
                </span>
              )}
              {chainDown && (
                <span className={`${CHIP} ${TONE.warn} inline-flex`} title={`The public ${session.network} nodes are not answering, so balances and fees cannot be read and requests are paused. Retrying every 30 seconds.`}>
                  {session.network.split(' ').find((w) => /sepolia/i.test(w)) ?? 'Network'} unreachable
                </span>
              )}
              <AddressMenu from={session.from} />
              {wallet?.wei != null && <WalletMenu wallet={wallet} wei={wallet.wei} />}
              {isMetaMask && (
                <button data-tour="disconnect" onClick={() => setConfirmDisconnect(true)} disabled={busy} className={`${ICON_BTN} text-ink-2 disabled:cursor-not-allowed disabled:opacity-40`} aria-label="Disconnect wallet" title={busy ? 'Finish the current request first' : 'Disconnect wallet'}>
                  <SignOut size={17} aria-hidden />
                </button>
              )}
            </>
          ) : (
            <button data-tour="wallet" onClick={() => void connectWallet()} disabled={connecting} className="inline-flex min-h-10 items-center gap-2 rounded-lg bg-accent px-3 text-sm font-medium text-on-accent hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40">
              <Wallet size={18} weight="bold" aria-hidden /> <span className="hidden sm:inline">Connect wallet</span><span className="sm:hidden">Connect</span>
            </button>
          ))}
          <span className="mx-1 hidden h-5 w-px bg-line sm:block" aria-hidden />
          <button data-tour="demo" onClick={() => { setLeftOpen(true); setRightOpen(true); setTourOpen(true); }} className={`${ICON_BTN} text-ink-2`} aria-label="Demo: a guided tour of the app" title="Demo: a guided tour of every button">
            <Info size={20} />
          </button>
          <button data-tour="manual" onClick={() => setManualOpen(true)} className={`${ICON_BTN} text-ink-2`} aria-label="User manual" title="User manual: every feature and how to use it">
            <BookOpen size={18} />
          </button>
          <button data-tour="settings" onClick={() => setSettingsOpen(true)} className={`${ICON_BTN} text-ink-2`} aria-label="Settings" title="Settings">
            <GearSix size={18} />
          </button>
          <button data-tour="theme" onClick={toggleTheme} className={`${ICON_BTN} text-ink-2`} aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`} title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}>
            {theme === 'dark' ? <Sun size={18} /> : <Moon size={18} />}
          </button>
          <button data-tour="right-toggle" onClick={() => setRightOpen((o) => !o)} aria-expanded={rightOpen} className={`${ICON_BTN} hidden lg:grid ${rightOpen ? 'text-ink' : 'text-ink-2'}`} aria-label={rightOpen ? 'Hide the pipeline panel' : 'Show the pipeline panel'} title={rightOpen ? 'Hide the pipeline' : 'Show the pipeline'}>
            <SidebarSimple size={20} mirrored />
          </button>
        </div>
      </header>

      <SidePanel open={showPanel} docked={wide} tab={panelTab} onTab={showTab} onClose={closePanel} dueReminders={reminders.dueCount} edge={<Resizer side="start" value={leftW} onChange={setLeftW} {...LEFT} label="Resize the contacts, history and documents panel" />}>
        {panelTab === 'session' && <SessionList turns={turns} selected={current?.id ?? null} onSelect={openTurn} name={sessionName} onRename={setSessionName} />}
        {panelTab === 'contacts' && <Contacts state={contacts} busy={busy} network={session?.network ?? null} prefill={prefill} onUse={(c) => { setInsert((p) => ({ text: c.label, n: (p?.n ?? 0) + 1 })); setPane('chat'); if (!wide) setPanelOpen(false); }} />}
        {panelTab === 'reminders' && <RemindersTab client={client} state={reminders} contacts={contacts.contacts} busy={busy} connected={Boolean(session?.from)} explorer={session?.explorer_url ?? null} onPay={(r) => void payReminder(r)} />}
        {panelTab === 'history' && <History state={history} explorer={session?.explorer_url ?? null} network={session?.network ?? null} account={session?.from ?? null} active={showPanel && panelTab === 'history'} />}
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
        <Thread
          onClear={clearConversation}
          turns={turns}
          selected={current?.id ?? null}
          session={session}
          onSelect={(id) => { selectTurn(id); setPane('trace'); }}
          onAct={act}
          onContinueStopped={(t) => void continueStopped(t)}
          onAnswerHash={(t, yes) => void answerHash(t, yes)}
          onAnswerFx={(t, yes) => void answerFx(t, yes)}
          onConfirmBatch={(t, confirm, indices) => void confirmBatch(t, confirm, indices)}
          onInitiate={(t) => void initiate(t)}
          onAnswerClarification={(t, slot, cid, label) => void answerClarification(t, slot, cid, label)}
          onCancelClarification={(t) => void cancelClarification(t)}
          onSuggest={(text) => void send([{ text, pasted: false }])}
          onConnect={() => void connectWallet()}
          pending={connecting ? 'Connecting your wallet… approve it in the wallet window.' : switching ? 'Switching network… the server is restarting.' : null}
          onLocal={(id, m, a) => void commands.act(id, m, a)}
          savedAddresses={savedAddresses}
          onSaveContact={saveContact}
          approvalFor={approvalFor}
          onQuote={(text) => setQuote((p) => ({ text, n: (p?.n ?? 0) + 1 }))}
          reminderActions={{
            onSaveDraft: (t, save, ov) => void saveReminderDraft(t, save, ov),
            onPickSchedule: (t, d) => void pickReminderSchedule(t, d),
            onSaveDeferred: (t) => void saveDeferredReminder(t),
            onAnswerPay: (t, p) => void answerReminderPay(t, p),
            onCancelPay: (t) => void cancelReminderPay(t),
          }}
        />
        <div className="mx-auto w-full max-w-[760px] px-4 pb-4 lg:px-6">
          {(notice ?? docs.error) && <p role="status" className="mb-2 text-sm text-warn">{notice ?? docs.error}</p>}
          {routeBlocked && session && (
            <div role="status" className="mb-2 rounded-xl border border-warn/40 bg-warn/8 p-3 text-sm text-ink">
              <div className="font-semibold text-warn mb-1">MetaMask Gateway Routing Required</div>
              <p className="mb-2 text-ink-2">
                Signing waits until MetaMask reads through this computer's gateway (Settings: MetaMask's traffic).
                In MetaMask, open the network menu, choose Edit on Sepolia, and set the RPC URL to:
                <code className="mx-1 px-1.5 py-0.5 rounded bg-raised font-mono text-ink">{session.rpc_url ?? 'http://127.0.0.1:8545'}</code>
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-line bg-panel px-3 text-xs text-ink hover:bg-raised"
                  onClick={() => {
                    void navigator.clipboard.writeText(session.rpc_url ?? 'http://127.0.0.1:8545');
                    setNotice('Copied the RPC URL.');
                    setTimeout(() => setNotice(null), 3000);
                  }}
                >
                  <CopySimple size={14} aria-hidden /> Copy RPC URL
                </button>
                {session.chain_id !== 11155111 && (
                  <button type="button" className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-line bg-panel px-3 text-xs text-ink hover:bg-raised" onClick={() => void acceptGatewayOffer()}>
                    Use the local gateway
                  </button>
                )}
                <button
                  type="button"
                  className="inline-flex min-h-9 items-center gap-1.5 rounded-lg bg-accent px-3 text-xs font-medium text-on-accent hover:opacity-90"
                  onClick={() => void checkWalletRoute().then((ok) => setNotice(ok ? "MetaMask now reads through this computer's gateway. Press Sign again." : "MetaMask is still not reading through the gateway. Check that the RPC URL is saved in MetaMask."))}
                >
                  <ArrowsClockwise size={14} aria-hidden /> Check again
                </button>
              </div>
            </div>
          )}
          {gatewayOffer && !routeBlocked && session && (
            <div role="status" className="mb-2 rounded-xl border border-line bg-panel p-3 text-sm text-ink">
              <p className="mb-2 text-ink-2">
                MetaMask is currently using its own provider. Point MetaMask to your local gateway (<code className="rounded bg-raised px-1 font-mono text-ink">{session.rpc_url ?? 'http://127.0.0.1:8545'}</code>) to protect your reads with decoy padding, role-splitting and DLP.
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-line bg-panel px-3 text-xs text-ink hover:bg-raised"
                  onClick={() => {
                    void navigator.clipboard.writeText(session.rpc_url ?? 'http://127.0.0.1:8545');
                    setNotice('Copied the RPC URL.');
                    setTimeout(() => setNotice(null), 3000);
                  }}
                >
                  <CopySimple size={14} aria-hidden /> Copy RPC URL
                </button>
                {session.chain_id !== 11155111 && (
                  <button type="button" className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-line bg-panel px-3 text-xs text-ink hover:bg-raised" onClick={() => void acceptGatewayOffer()}>
                    Use the local gateway
                  </button>
                )}
                <button type="button" className="inline-flex min-h-9 items-center rounded-lg px-3 text-xs text-ink-2 hover:bg-raised hover:text-ink" onClick={() => setGatewayOffer(false)}>
                  Keep MetaMask's
                </button>
              </div>
            </div>
          )}
          <Composer
            disabled={!session?.from || busy}
            uploading={docs.uploading}
            onSend={send}
            onStop={stoppableId ? () => void stop(stoppableId) : undefined}
            insert={insert}
            quote={quote}
            recall={recall}
            hasAttachments={docs.attached.length > 0}
            onPasteFiles={(files) => {
              if (!session?.from || busy || docs.uploading || docs.attached.length >= MAX_ATTACHMENTS) return;
              void docs.upload(files.slice(0, MAX_ATTACHMENTS - docs.attached.length));
            }}
            attachButton={<AttachButton disabled={!session?.from || busy || docs.attached.length >= MAX_ATTACHMENTS} uploading={docs.uploading} onFiles={(f) => void docs.upload(f.slice(0, MAX_ATTACHMENTS - docs.attached.length))} />}
            attachments={<AttachmentChips docs={docs.attached} onRemove={docs.detach} />}
          />
        </div>
      </main>

      <aside data-tour="pipeline" className={`relative min-h-0 border-line lg:border-l ${pane === 'trace' ? 'block' : 'hidden'} ${rightOpen ? 'lg:block' : 'lg:hidden'}`}>
        <Resizer side="end" value={rightW} onChange={setRightW} {...RIGHT} label="Resize the pipeline panel" />
        <ErrorBoundary label="pipeline panel">
          <Trace turn={current} onClose={() => setRightOpen(false)} />
        </ErrorBoundary>
      </aside>
      {confirmDisconnect && session?.from && <DisconnectConfirm address={session.from} onConfirm={() => { setConfirmDisconnect(false); void disconnectWallet(); }} onClose={() => setConfirmDisconnect(false)} />}
      {walletChoices && <WalletPicker choices={walletChoices} onPick={(rdns) => void connectWallet(rdns)} onClose={() => setWalletChoices(null)} />}
      <Tour open={tourOpen} onClose={() => setTourOpen(false)} theme={theme} onToggleTheme={toggleTheme} />
      <Manual open={manualOpen} onClose={() => setManualOpen(false)} theme={theme} onToggleTheme={toggleTheme} />
      {token && <Settings theme={theme} onToggleTheme={toggleTheme} gas={gas} onGas={setGas} token={token} open={settingsOpen} onClose={() => { setSettingsOpen(false); void client?.session().then(setSession).catch(() => undefined); }} onNewConversation={clearConversation} onAppRequest={startedByApp} />}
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

/** Asks before forgetting the connected account. Native modal <dialog>: Escape or a click outside cancels. */
function DisconnectConfirm({ address, onConfirm, onClose }: { address: string; onConfirm: () => void; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => ref.current?.showModal(), []);
  return (
    <dialog ref={ref} onClose={onClose} onClick={(e) => e.target === ref.current && ref.current.close()} aria-labelledby="disconnect-title" className="m-auto w-[min(380px,calc(100vw-32px))] rounded-2xl border border-line bg-panel p-5 text-ink shadow-2xl backdrop:bg-black/45 backdrop:backdrop-blur-[2px]">
      <h2 id="disconnect-title" className="flex items-center gap-2 text-base font-semibold"><SignOut size={18} aria-hidden /> Disconnect wallet?</h2>
      <p className="mt-2 text-sm text-ink-2">This forgets <span className="font-mono text-ink">{address.slice(0, 6)}…{address.slice(-4)}</span> in this app and starts a new conversation. Your contacts and history stay on this computer, and you can connect again any time.</p>
      <div className="mt-5 flex justify-end gap-2">
        <button autoFocus onClick={() => ref.current?.close()} className="min-h-10 rounded-xl border border-line px-4 text-sm text-ink hover:bg-raised">Cancel</button>
        <button onClick={onConfirm} className="min-h-10 rounded-xl bg-bad px-4 text-sm font-medium text-bg hover:opacity-90">Disconnect</button>
      </div>
    </dialog>
  );
}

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
              {w.icon ? <img src={w.icon} alt="" className="size-6 rounded" /> : <Wallet size={24} weight="bold" aria-hidden />}
              {w.name}
            </button>
          </li>
        ))}
      </ul>
    </dialog>
  );
}

/** The ETH balance in the header; opens to the token balances and how much of today's limits is left. */
/** A header <details> menu stays open on its own; this closes it on a click elsewhere or Escape. */
function useDismiss() {
  const menu = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const close = (e: Event) => {
      const el = menu.current;
      if (el?.open && (e instanceof KeyboardEvent ? e.key === 'Escape' : !el.contains(e.target as Node))) el.open = false;
    };
    addEventListener('pointerdown', close);
    addEventListener('keydown', close);
    return () => { removeEventListener('pointerdown', close); removeEventListener('keydown', close); };
  }, []);
  return menu;
}

/** The "0x.." button: opens your full address and copies it to the clipboard. */
function AddressMenu({ from }: { from: string }) {
  const menu = useDismiss();
  const [copied, setCopied] = useState<boolean | null>(null);
  const copy = () => navigator.clipboard.writeText(from).then(() => setCopied(true), () => setCopied(false));
  useEffect(() => {
    if (copied === null) return;
    const t = setTimeout(() => setCopied(null), 1800);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <details ref={menu} className="relative" onToggle={(e) => { if (e.currentTarget.open) void copy(); }}>
      <summary data-tour="wallet" className={`${ICON_BTN} list-none text-ink-2 [&::-webkit-details-marker]:hidden`} aria-label="Your address: show it and copy it" title="Your address (click to copy)">
        <span className="font-mono text-[15px] leading-none tracking-tight">0x..</span>
      </summary>
      <div className="absolute right-0 z-30 mt-2 w-[min(25rem,calc(100vw-24px))] rounded-xl border border-line bg-panel p-3 text-xs shadow-xl">
        <p className="mb-1 font-medium text-ink-2">Your address</p>
        <p className="font-mono text-[13px] leading-relaxed break-all text-ink">{from}</p>
        <div className="mt-3 flex items-center gap-2">
          <button type="button" onClick={() => void copy()} className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-line px-3 text-xs text-ink hover:bg-raised">
            {copied ? <Check size={14} weight="bold" className="text-ok" aria-hidden /> : <CopySimple size={14} aria-hidden />} Copy
          </button>
          <span role="status" className={`text-xs ${copied ? 'text-ok' : 'text-bad'}`}>{copied === true ? 'Copied to the clipboard' : copied === false ? 'The browser blocked the clipboard; select the address above' : ''}</span>
        </div>
      </div>
    </details>
  );
}

function WalletMenu({ wallet, wei }: { wallet: WalletStatus; wei: string }) {
  const menu = useDismiss();
  return (
    <details ref={menu} className="relative hidden md:block">
      <summary data-tour="balance" className={`${SELECT} flex cursor-pointer list-none gap-2 font-mono text-ink tabular-nums hover:border-ink-3 [&::-webkit-details-marker]:hidden`} title={`${formatEther(BigInt(wei))} ETH`}>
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
        <p className="mb-1 font-medium text-ink-2">Left in the last 24 h</p>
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
                  <div className={`h-1 rounded-full ${used >= 100 ? 'bg-bad' : used >= 80 ? 'bg-warn' : 'bg-ok'}`} style={{ width: `${Math.min(used, 100)}%` }} />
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
