import { ArrowDown, ArrowSquareOut, Broom, ChatCenteredText, CaretDown, Check, ClipboardText, Copy, FileText, GasPump, ShieldCheck, UserPlus, Wallet, Warning } from '@phosphor-icons/react';
import { AnimatePresence, motion } from 'motion/react';
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { entryOf } from '@acl/help/catalogue';
import type { Action, ActOptions, BatchProposalView, ExplanationView, FeeQuote, QueueView, RenderField, Session, View, WordsCheckView } from './api.ts';
import type { FiredPreference } from './preferences.ts';
import { formatEther } from 'viem';
import type { Turn } from './App.tsx';
import { formatSize, previewOf } from './documents-api.ts';
import { LocalNote, type LocalAction, type LocalMessage } from './Contacts.tsx';
import { activityOf, describe, DIGEST_GRID, digestGroups, STAGES, type StageStatus } from './pipeline.ts';
import { useStageProgression } from './useStageProgression.ts';
import { ChainLoader } from './Loader.tsx';
import { unverifiedSigningWallet } from './wallet.ts';
import { PrivacyReceipt } from './PrivacyReceipt.tsx';
import { quotableSelection, quoteText } from './quote.ts';
import { balanceReply } from './balance-answer.ts';

/** Messages flip up into place from a slight 3D tilt. MotionConfig (main.tsx) drops the movement under reduced motion. */
const enter = {
  initial: { opacity: 0, y: 14, rotateX: -14 },
  animate: { opacity: 1, y: 0, rotateX: 0 },
  transition: { type: 'spring' as const, stiffness: 260, damping: 26, mass: 0.9 },
  style: { transformOrigin: '50% 0%' },
};

// Anvil's public test mnemonic: a real BIP-39 phrase that guards nothing, so it is safe to demo the secret blocker.
const SEED_DEMO = 'My seed is test test test test test test test test test test test junk';

export interface ReminderActions {
  onSaveDraft: (turn: Turn, save: boolean, override?: { date?: string; time?: string }) => void;
  onPickSchedule: (turn: Turn, due_at: string) => void;
  onSaveDeferred: (turn: Turn) => void;
  onAnswerPay: (turn: Turn, payload: { amount?: string; token?: string; recipient?: string; recipient_pasted?: boolean }) => void;
  onCancelPay: (turn: Turn) => void;
}

export function Thread({ turns, selected, session, onSelect, onAct, onContinueStopped, onAnswerHash, onAnswerFx, onConfirmBatch, onInitiate, onAnswerClarification, onCancelClarification, onSuggest, onConnect, pending = null, onLocal, savedAddresses, onSaveContact, approvalFor, onClear, reminderActions, onQuote }: {
  turns: Turn[];
  selected: string | null;
  session: Session | null;
  onSelect: (id: string) => void;
  onAct: (turn: Turn, action: Action, opts?: ActOptions) => void;
  onContinueStopped?: (turn: Turn) => void;
  onAnswerHash: (turn: Turn, yes: boolean) => void;
  onAnswerFx: (turn: Turn, confirm: boolean) => void;
  onConfirmBatch?: (turn: Turn, confirm: boolean, selectedIndices?: number[]) => void;
  /** "Initiate payment" on a yes to "can you send…?". */
  onInitiate?: (turn: Turn) => void;
  onAnswerClarification: (turn: Turn, slot: 'recipient' | 'amount' | 'asset' | 'spender' | 'chain' | 'limit' | 'period' | 'expiry', candidateId: string, label: string) => void;
  onCancelClarification?: (turn: Turn) => void;
  onSuggest: (text: string) => void;
  onConnect: () => void;
  /** What the app is waiting on outside a request (connecting a wallet, switching network): shown with the chain loader. */
  pending?: string | null;
  /** A button on a chat command's note (Contacts.tsx). */
  onLocal: (id: string, m: LocalMessage, a: LocalAction) => void;
  /** Saved contacts' addresses (lowercase), so a paid address not among them can be offered for saving. */
  savedAddresses?: ReadonlySet<string>;
  onSaveContact?: (paid: PaidAddress) => void;
  /** Extras for a request waiting for approval: its network fee and whether the user's preferences ask to confirm twice. */
  approvalFor?: (turn: Turn) => Approval | null;
  /** Empties the conversation on screen; History keeps every transaction. */
  onClear?: () => void;
  reminderActions?: ReminderActions;
  /** Quote button for text selected in an assistant reply: gets the formatted quote ("> …") for the message box. */
  onQuote?: (quote: string) => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const last = turns.at(-1);
  // Scrolls only the chat column (scrollIntoView would also move the page and every other scrolling ancestor).
  // New content is followed while the reader is at the bottom; a reader who scrolled up stays where they are and gets
  // the jump button, except that sending a message always goes to the bottom.
  const away = useRef(false);
  const lastTop = useRef(0);
  const [showJump, setShowJump] = useState(false);
  const toBottom = (smooth = true) => {
    const el = scroller.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  };
  const count = useRef(turns.length);
  useEffect(() => {
    const added = turns.length > count.current;
    count.current = turns.length;
    if (added || !away.current) toBottom();
  }, [turns.length, last?.view?.state, last?.running]); // eslint-disable-line react-hooks/exhaustive-deps
  const activity = activityOf(turns.filter((t) => !t.local).at(-1));
  const [shown, setShown] = useState<string | null>(null);
  const shownAt = useRef(0);
  useEffect(() => {
    if (activity) {
      if (!shown) shownAt.current = Date.now();
      setShown(activity);
      return;
    }
    const t = setTimeout(() => setShown(null), Math.max(0, 1000 - (Date.now() - shownAt.current)));
    return () => clearTimeout(t);
  }, [activity]); // eslint-disable-line react-hooks/exhaustive-deps
  // The loader adds height under the last message: keep it in view, unless the reader scrolled up.
  useEffect(() => { if (shown && !away.current) toBottom(); }, [shown]); // eslint-disable-line react-hooks/exhaustive-deps
  const loaderLabel = pending ?? shown;

  // Direction decides: our own scroll only ever moves down, so any move up is the reader (wheel, scrollbar, keys).
  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const up = el.scrollTop < lastTop.current - 1;
    lastTop.current = el.scrollTop;
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    const next = gap < 48 ? false : up && gap > 160 ? true : away.current;
    if (next === away.current) return;
    away.current = next;
    setShowJump(next);
  };

  if (turns.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 items-center overflow-y-auto px-4 lg:px-6">
        <div className="mx-auto w-full max-w-[760px] py-10">
          <h1 className="max-w-[18ch] text-[28px] leading-[1.15] font-semibold tracking-tight text-balance sm:text-[34px]">Say what you want your wallet to do.</h1>
          <p className="mt-3 max-w-[52ch] text-[15px] text-ink-2">Each step runs on this machine and shows up in the trace. Nothing is signed until you approve one exact digest.</p>
          {pending ? (
            <div className="mt-10 flex justify-center"><ChainLoader label={pending} /></div>
          ) : session && !session.from ? (
            <div className="mt-6 flex flex-col items-start gap-3">
              <button onClick={onConnect} className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-accent px-5 text-sm font-medium text-on-accent hover:opacity-90">
                <Wallet size={19} weight="bold" aria-hidden /> Connect wallet
              </button>
              <p className="text-xs text-ink-3">Uses {session.network}. The account needs a little test ETH for gas.</p>
            </div>
          ) : (
            <>
              <p className="mt-6 text-sm text-ink-2">
                Try <span className="rounded-md bg-raised px-1.5 py-0.5 font-mono text-[13px] text-ink">send 0.001 ETH to 0x…</span> and type or paste the address.
              </p>
              <div className="mt-4 flex flex-wrap gap-2">
                <button disabled={!session} onClick={() => onSuggest(SEED_DEMO)} className="min-h-11 max-w-full truncate rounded-xl border border-line bg-panel px-4 text-left text-sm text-ink-2 hover:border-ink-3 hover:text-ink disabled:opacity-50">
                  Test the secret blocker
                </button>
              </div>
              {session?.from && (
                <p className="mt-8 text-xs text-ink-3">
                  Signing as <span className="font-mono">{short(session.from)}</span> on {session.network}. Save people you pay in Contacts, or type <span className="font-mono">/save &lt;name&gt; &lt;address&gt;</span>, and then pay them by name. <span className="font-mono">/help</span> lists the commands.
                </p>
              )}
            </>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {onClear && <ClearChat onClear={onClear} disabled={turns.some((t) => t.running)} />}
    <div ref={scroller} onScroll={onScroll} className="scroll-thin flex min-h-0 flex-1 flex-col overflow-y-auto px-4 lg:px-6">
      <ol className="mx-auto flex w-full max-w-[760px] shrink-0 flex-col gap-6 pt-6 pb-2 [perspective:900px]">
        {turns.map((t) => t.local ? (
          <motion.li key={t.id} {...enter}>
            <LocalNote id={t.id} message={t.local} busy={turns.some((x) => x.running)} onAct={onLocal} />
          </motion.li>
        ) : (
          <li key={t.id} id={`turn-${t.id}`} className="flex scroll-mt-4 flex-col gap-3 [perspective:900px]">
            {/* The next payment of a list was started by the app, not typed: no message bubble in the user's name. */}
            {!t.queueStep && (t.view?.state === 'BLOCKED_SECRET' || t.hashAnswer === 'no' ? (
              <motion.div {...enter} style={{ ...enter.style, transformOrigin: '100% 0%' }} className="lift ml-auto flex max-w-[85%] flex-col gap-2 rounded-2xl rounded-br-md bg-raised px-4 py-3 text-[15px]">
                <p className="text-ink-2 italic">Hidden: this message contained a secret.</p>
              </motion.div>
            ) : (
              <motion.div {...enter} style={{ ...enter.style, transformOrigin: '100% 0%' }} className="ml-auto flex max-w-[85%] flex-col items-end gap-2">
                {t.documents && t.documents.length > 0 && (
                  <ul className="flex flex-wrap justify-end gap-2" aria-label="Attached documents">
                    {t.documents.map((d) => {
                      const badge = d.type === 'text' ? 'TXT' : d.type === 'image' ? 'QR' : d.type.toUpperCase();
                      const preview = previewOf(d.id);
                      return (
                        <li
                          key={d.id}
                          title={`${d.name} · ${badge} · ${formatSize(d.size)} · untrusted`}
                          className="lift flex min-h-24 w-36 flex-col justify-between rounded-xl border border-line bg-panel p-3 shadow-card"
                        >
                          {preview ? (
                            <img src={preview} alt={d.name} className="mb-2 h-20 w-full rounded-md bg-white object-contain" />
                          ) : (
                            <p className="line-clamp-2 break-words text-xs font-medium text-ink">{d.name}</p>
                          )}
                          <div className="flex items-center justify-between gap-2">
                            <span className="inline-flex w-fit items-center rounded-md bg-raised px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-ink-2">
                              {badge}
                            </span>
                            <span className="text-[11px] text-ink-3">{formatSize(d.size)}</span>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
                {t.segments.length > 0 ? (
                  <div className="lift flex max-w-full flex-col gap-2 rounded-2xl rounded-br-md bg-raised px-4 py-3 text-[15px]">
                    {/* Pasted runs are highlighted in place, as they were in the composer. */}
                    <p className="break-words whitespace-pre-wrap">
                      {t.segments.map((s, i) =>
                        s.pasted ? (
                          <mark key={i} className="rounded-[3px] bg-paste text-ink underline decoration-paste-line decoration-dotted decoration-2 underline-offset-4 [box-decoration-break:clone]"><span className="sr-only">Pasted: </span>{s.text}</mark>
                        ) : (
                          <span key={i}>{s.text}</span>
                        ),
                      )}
                    </p>
                    {t.segments.some((s) => s.pasted) && (
                      <p className="flex items-center gap-1.5 text-[11px] text-ink-3"><ClipboardText size={13} aria-hidden /> Highlighted text was pasted and treated as untrusted</p>
                    )}
                  </div>
                ) : (!t.documents || t.documents.length === 0) && !t.running ? (
                  <div className="lift flex max-w-full flex-col gap-2 rounded-2xl rounded-br-md bg-raised px-4 py-3 text-[15px]">
                    <p className="text-ink-2 italic">Message not kept in this browser (transcripts are off in Settings, Privacy).</p>
                  </div>
                ) : null}
              </motion.div>
            ))}
            {t.view?.queue && <motion.div {...enter}><QueueBanner queue={t.view.queue} /></motion.div>}
            <motion.div {...enter} className="flex max-w-full flex-col gap-3">
              <Progress turn={t} active={t.id === selected} onClick={() => onSelect(t.id)} />
              <div data-quotable className="flex max-w-full flex-col gap-3">
                <Reply turn={t} session={session} onAct={onAct} onContinueStopped={onContinueStopped} onAnswerHash={onAnswerHash} onAnswerFx={onAnswerFx} onConfirmBatch={onConfirmBatch} onInitiate={onInitiate} onAnswerClarification={onAnswerClarification} onCancelClarification={onCancelClarification} busy={turns.some((x) => x.running)} savedAddresses={savedAddresses} onSaveContact={onSaveContact} approval={approvalFor?.(t) ?? null} reminderActions={reminderActions} />
              </div>
              {!t.running && t.events.length > 0 && <PrivacyReceipt events={t.events} />}
            </motion.div>
          </li>
        ))}
      </ol>
      {/* The leftover space under the last message; the loader sits in its middle while a request is in progress. */}
      <div className="grid min-h-6 flex-1 place-items-center">
        <AnimatePresence>
          {loaderLabel && (
            <motion.div key="activity" className="py-6" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 8 }} transition={{ duration: 0.3, ease: [0.22, 1, 0.36, 1] }}>
              <ChainLoader label={loaderLabel} />
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
      {onQuote && <QuoteButton onQuote={onQuote} />}
      <AnimatePresence>
        {showJump && (
          <motion.button
            key="jump"
            type="button"
            onClick={() => { away.current = false; setShowJump(false); toBottom(); }}
            initial={{ opacity: 0, y: 12, scale: 0.9 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 12, scale: 0.9 }}
            transition={{ type: 'spring', stiffness: 380, damping: 26 }}
            className="lift-flat absolute bottom-3 left-1/2 z-10 -ml-5 grid size-10 place-items-center rounded-full border border-line bg-panel text-ink shadow-card hover:bg-raised"
            aria-label="Jump to the latest message"
            title="Jump to the latest message"
          >
            <ArrowDown size={18} weight="bold" />
          </motion.button>
        )}
      </AnimatePresence>
    </div>
  );
}

/**
 * "Quote" beside text selected in one assistant reply. It only offers what quotableSelection accepts: both ends in the
 * same reply, never a user message. The quoted text then goes to the message box as pasted, untrusted input.
 */
function QuoteButton({ onQuote }: { onQuote: (quote: string) => void }) {
  const [at, setAt] = useState<{ text: string; top: number; left: number } | null>(null);
  useEffect(() => {
    const update = () => {
      const sel = typeof window === 'undefined' ? null : window.getSelection();
      const q = quotableSelection(sel);
      if (!q || !sel) { setAt(null); return; }
      // Placed above the selection; falls back to the reply's box where a range has no geometry (jsdom).
      const range = sel.getRangeAt(0);
      const r = typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : q.host.getBoundingClientRect();
      setAt({ text: q.text, top: Math.max(8, r.top - 44), left: Math.max(8, r.left + r.width / 2 - 40) });
    };
    document.addEventListener('selectionchange', update);
    return () => document.removeEventListener('selectionchange', update);
  }, []);
  if (!at) return null;
  return (
    <button
      type="button"
      // Keeps the selection: a mousedown on the button would otherwise clear it before the click.
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => {
        const quote = quoteText(at.text);
        if (quote) onQuote(quote);
        window.getSelection()?.removeAllRanges();
        setAt(null);
      }}
      style={{ position: 'fixed', top: at.top, left: at.left }}
      className="z-20 inline-flex min-h-9 items-center gap-1.5 rounded-xl border border-line bg-panel px-3 text-xs text-ink shadow-card hover:bg-raised"
      aria-label="Quote the selected text in the message box"
    >
      <ChatCenteredText size={14} aria-hidden /> Quote
    </button>
  );
}

const QUEUE_MARK: Record<QueueView['steps'][number]['status'], string> = { done: '✓', current: '→', pending: '·', skipped: '×' };
const QUEUE_TONE: Record<QueueView['steps'][number]['status'], string> = { done: 'text-ok', current: 'text-ink font-medium', pending: 'text-ink-3', skipped: 'text-bad' };

/**
 * "Payment 2 of 3": the user's list, run one payment at a time, each with its own confirmation. Says what comes next,
 * and, once a payment was rejected or failed, that the rest will not start.
 */
function QueueBanner({ queue }: { queue: QueueView }) {
  return (
    <div className="lift flex max-w-full flex-col gap-1.5 rounded-xl border border-line bg-panel px-4 py-3 text-sm shadow-card">
      <p className="font-medium">Payment {queue.index} of {queue.total} <span className="font-normal text-ink-3">· each one is checked and signed on its own</span></p>
      <ol className="flex flex-col gap-0.5 text-[13px]">
        {queue.steps.map((s, i) => (
          <li key={i} className={`flex gap-2 ${s.status === 'current' ? 'text-ink' : 'text-ink-3'} ${s.status === 'skipped' ? 'line-through' : ''}`}>
            <span aria-hidden className={`w-3 shrink-0 text-center font-mono ${QUEUE_TONE[s.status]}`}>{QUEUE_MARK[s.status]}</span>
            <span className="break-words">{s.text}</span>
            <span className="sr-only">({s.status})</span>
          </li>
        ))}
      </ol>
      {queue.stopped && queue.remaining > 0 && (
        <p className="text-[13px] text-warn">The other {queue.remaining === 1 ? 'payment' : `${queue.remaining} payments`} in your list will not start. Ask again to send {queue.remaining === 1 ? 'it' : 'them'}.</p>
      )}
    </div>
  );
}

/** Each segment: a grey track, and a fill that glides across it and fades to the stage's colour. Never remounted. */
const SEGMENT: Record<StageStatus, string> = { idle: 'bg-line', active: 'bg-ink-2', done: 'bg-ok', waiting: 'bg-warn', stopped: 'bg-bad', skipped: 'bg-line opacity-50' };

/** Eight segments, one per stage: the reply's place in the pipeline at a glance. Opens the full trace. */
function Progress({ turn, active, onClick }: { turn: Turn; active: boolean; onClick: () => void }) {
  const { statuses, catchingUp } = useStageProgression(turn);
  const current = [...STAGES].reverse().find((s) => statuses[s.key] !== 'idle' && statuses[s.key] !== 'skipped');
  return (
    <button onClick={onClick} aria-pressed={active} className="group flex min-h-11 w-full max-w-sm items-center gap-3 rounded-lg text-left" aria-label="Show this request in the trace">
      <span className="flex flex-1 gap-1" aria-hidden>
        {STAGES.map((s) => {
          const st = statuses[s.key];
          return (
            <span key={s.key} className="relative h-1 flex-1 overflow-hidden rounded-full bg-line transition-[height] duration-300 group-hover:h-1.5">
              <motion.span
                className={`absolute inset-0 origin-left rounded-full transition-colors duration-500 ease-out ${SEGMENT[st]}`}
                initial={false}
                animate={{ scaleX: st === 'idle' ? 0 : st === 'active' ? 0.55 : 1, opacity: st === 'active' ? [0.55, 1, 0.55] : 1 }}
                transition={{ scaleX: { duration: 0.6, ease: [0.22, 1, 0.36, 1] }, opacity: st === 'active' ? { duration: 1.4, repeat: Infinity, ease: 'easeInOut' } : { duration: 0.3 } }}
              />
            </span>
          );
        })}
      </span>
      <span className={`shrink-0 text-xs ${active ? 'text-ink' : 'text-ink-3'} group-hover:text-ink`}>
        {turn.running || catchingUp ? `${current?.label ?? 'Starting'}…` : statuses.confirm === 'waiting' ? 'Needs your approval' : `${turn.events.length} steps`}
      </span>
    </button>
  );
}

/**
 * "Clear chat", top left of the chat column: asks once, then empties the conversation on screen. History is stored
 * apart (encrypted, on this computer), so every transaction stays in the History tab and its statements.
 */
function ClearChat({ onClear, disabled }: { onClear: () => void; disabled: boolean }) {
  const [asking, setAsking] = useState(false);
  useEffect(() => {
    if (!asking) return;
    const t = setTimeout(() => setAsking(false), 6000);
    return () => clearTimeout(t);
  }, [asking]);
  return (
    <div className="absolute top-2 left-3 z-10 flex items-center gap-1.5 lg:left-5">
      {asking ? (
        <div role="alertdialog" aria-label="Clear the chat" className="flex items-center gap-1.5 rounded-xl border border-line bg-panel py-1 pr-1 pl-3 text-xs shadow-card">
          <span className="text-ink-2">Clear chat? History keeps it.</span>
          <button onClick={() => { setAsking(false); onClear(); }} className="min-h-8 rounded-lg bg-bad px-2.5 font-medium text-bg hover:opacity-90">Clear</button>
          <button autoFocus onClick={() => setAsking(false)} className="min-h-8 rounded-lg px-2.5 text-ink-2 hover:bg-raised hover:text-ink">Keep</button>
        </div>
      ) : (
        <button
          data-tour="clear"
          onClick={() => setAsking(true)}
          disabled={disabled}
          className="lift-flat inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-line bg-panel/80 px-2.5 text-xs text-ink-2 shadow-card backdrop-blur-sm hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
          title={disabled ? 'Wait for the current request to finish' : 'Clear the chat (History keeps every transaction)'}
        >
          <Broom size={14} aria-hidden /> Clear chat
        </button>
      )}
    </div>
  );
}

function DocContactMatchDialog({
  options,
  disabled,
  onConfirm,
  onReject,
}: {
  options: NonNullable<View['pending_clarification']>['options'];
  disabled: boolean;
  onConfirm: (opt: NonNullable<View['pending_clarification']>['options'][number]) => void;
  onReject: () => void;
}) {
  const [dismissed, setDismissed] = useState(false);
  const [selectedId, setSelectedId] = useState(() => options[0]?.candidate_id ?? '');
  const selected = options.find((o) => o.candidate_id === selectedId) ?? options[0];

  if (!selected) return null;
  if (dismissed) {
    return (
      <button
        type="button"
        disabled={disabled}
        onClick={() => setDismissed(false)}
        className="inline-flex min-h-9 items-center rounded-lg border border-line bg-panel px-3 text-xs font-medium text-ink hover:border-ink-2 disabled:opacity-40"
      >
        Open address book match dialog
      </button>
    );
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="doc-contact-match-title"
      className="fixed inset-0 z-50 grid place-items-center bg-black/50 p-4 backdrop-blur-[2px]"
    >
      <div className="w-full max-w-md space-y-4 rounded-2xl border border-line bg-panel p-5 shadow-card">
        <div className="space-y-1.5">
          <h2 id="doc-contact-match-title" className="text-base font-semibold text-ink">
            Match with your address book?
          </h2>
          <p className="text-sm text-ink-2">
            No wallet address (<span className="font-mono">0x…</span>) was found in the uploaded document. Confirm matching the name{options.length > 1 ? 's' : ''} below with your saved address book before proceeding.
          </p>
        </div>

        {options.length === 1 ? (
          <div className="rounded-xl border border-line bg-raised px-3.5 py-2.5 text-sm font-medium text-ink">
            {selected.label}
          </div>
        ) : (
          <ul className="max-h-56 space-y-1.5 overflow-y-auto" aria-label="Matched contacts">
            {options.map((opt) => {
              const active = opt.candidate_id === selected.candidate_id;
              return (
                <li key={opt.candidate_id}>
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => setSelectedId(opt.candidate_id)}
                    className={`flex w-full items-center justify-between rounded-xl border px-3.5 py-2.5 text-left text-sm transition-colors ${
                      active ? 'border-accent bg-accent/10 font-medium text-ink' : 'border-line bg-raised text-ink-2 hover:border-ink-3 hover:text-ink'
                    }`}
                  >
                    <span className="truncate">{opt.label}</span>
                    {active && <Check size={16} className="shrink-0 text-accent" aria-hidden />}
                  </button>
                </li>
              );
            })}
          </ul>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <button
            type="button"
            disabled={disabled}
            onClick={() => setDismissed(true)}
            className="mr-auto inline-flex min-h-10 items-center rounded-xl px-3 text-xs text-ink-3 hover:bg-raised hover:text-ink disabled:opacity-40"
          >
            Dismiss
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={onReject}
            className="inline-flex min-h-10 items-center rounded-xl border border-line px-4 text-sm font-medium text-ink-2 hover:bg-raised hover:text-ink disabled:opacity-40"
          >
            No
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={() => onConfirm(selected)}
            className="inline-flex min-h-10 items-center rounded-xl bg-accent px-4 text-sm font-medium text-on-accent hover:opacity-90 disabled:opacity-40"
          >
            Yes, match &amp; proceed
          </button>
        </div>
      </div>
    </div>
  );
}

function BatchConfirmDialog({
  proposal,
  disabled,
  onConfirm,
  onCancel,
}: {
  proposal: BatchProposalView;
  disabled: boolean;
  onConfirm: (selectedIndices: number[]) => void;
  onCancel: () => void;
}) {
  const [checked, setChecked] = useState<Set<number>>(() => new Set(proposal.steps.map((s) => s.index)));
  const [dismissed, setDismissed] = useState(false);

  const toggle = (idx: number) => {
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  };

  const selectedIndices = proposal.steps.map((s) => s.index).filter((i) => checked.has(i));

  if (dismissed) {
    return (
      <button
        type="button"
        disabled={disabled}
        onClick={() => setDismissed(false)}
        className="inline-flex min-h-9 items-center rounded-lg border border-line bg-panel px-3 text-xs font-medium text-ink hover:border-ink-2 disabled:opacity-40"
      >
        Open batch confirmation checklist ({selectedIndices.length}/{proposal.steps.length})
      </button>
    );
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="batch-confirm-title"
      className="fixed inset-0 z-50 grid place-items-center bg-black/50 p-4 backdrop-blur-[2px]"
    >
      <div className="w-full max-w-md space-y-4 rounded-2xl border border-line bg-panel p-5 shadow-card">
        <div className="space-y-1.5">
          <h2 id="batch-confirm-title" className="text-base font-semibold text-ink">
            Confirm batch transactions
          </h2>
          <p className="text-sm text-ink-2">
            {`Found ${proposal.steps.length} payments in your message. Each one still gets its own confirmation; uncheck any you do not want.`}
          </p>
        </div>

        <ul className="max-h-64 space-y-2 overflow-y-auto" aria-label="Batch transactions">
          {proposal.steps.map((step) => {
            const isChecked = checked.has(step.index);
            return (
              <li key={step.index}>
                <label
                  className={`flex cursor-pointer items-start gap-3 rounded-xl border px-3.5 py-2.5 text-sm transition-colors ${
                    isChecked
                      ? 'border-line bg-raised text-ink'
                      : 'border-line/60 bg-panel/60 text-ink-3 line-through opacity-75'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={isChecked}
                    disabled={disabled}
                    onChange={() => toggle(step.index)}
                    className="mt-0.5 size-4 shrink-0 accent-accent"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="font-medium break-words">
                      {step.amount} {step.token ?? '(token)'} → {step.recipient}
                    </div>
                    <div className="text-xs text-ink-3 break-words">{step.text}</div>
                  </div>
                </label>
              </li>
            );
          })}
        </ul>

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <button
            type="button"
            disabled={disabled}
            onClick={() => setDismissed(true)}
            className="inline-flex min-h-10 items-center rounded-xl px-3 text-sm text-ink-3 hover:bg-raised hover:text-ink disabled:opacity-40"
          >
            Hide
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={onCancel}
            className="inline-flex min-h-10 items-center rounded-xl border border-line px-3.5 text-sm text-ink-2 hover:bg-raised disabled:opacity-40"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={disabled || selectedIndices.length === 0}
            onClick={() => onConfirm(selectedIndices)}
            className="inline-flex min-h-10 items-center rounded-xl bg-accent px-4 text-sm font-medium text-on-accent hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
          >
            Proceed with {selectedIndices.length} transaction{selectedIndices.length === 1 ? '' : 's'}
          </button>
        </div>
      </div>
    </div>
  );
}

function Reply({ turn, session, onAct, onContinueStopped, onAnswerHash, onAnswerFx, onConfirmBatch, onInitiate, onAnswerClarification, onCancelClarification, busy, savedAddresses, onSaveContact, approval, reminderActions }: {
  turn: Turn;
  session: Session | null;
  onAct: (turn: Turn, action: Action, opts?: ActOptions) => void;
  onContinueStopped?: (turn: Turn) => void;
  onAnswerHash: (turn: Turn, yes: boolean) => void;
  onAnswerFx: (turn: Turn, confirm: boolean) => void;
  onConfirmBatch?: (turn: Turn, confirm: boolean, selectedIndices?: number[]) => void;
  onInitiate?: (turn: Turn) => void;
  onAnswerClarification: (turn: Turn, slot: 'recipient' | 'amount' | 'asset' | 'spender' | 'chain' | 'limit' | 'period' | 'expiry', candidateId: string, label: string) => void;
  onCancelClarification?: (turn: Turn) => void;
  busy: boolean;
  savedAddresses?: ReadonlySet<string>;
  onSaveContact?: (paid: PaidAddress) => void;
  approval?: Approval | null;
  reminderActions?: ReminderActions;
}) {
  const v = turn.view;
  if (turn.error && turn.staleWallet) {
    return (
      <Note tone="warn" more={<button onClick={() => onAct(turn, 'stopWaiting')} className="mt-3 inline-flex min-h-11 items-center rounded-xl border border-line px-4 text-sm text-ink hover:bg-raised">Stop waiting</button>}>
        {turn.error}
      </Note>
    );
  }
  if (turn.error) return <Note tone="bad" more={<MoreInfo turn={turn} />}>{turn.error}</Note>;
  if (!v) return <p className="text-[15px] text-ink-2">Working through the pipeline…</p>;
  // Under a failure or a block: the details, and Retry when the server says this request may run again.
  const more = (
    <>
      <MoreInfo turn={turn} />
      {v.retried && <p className="mt-3 text-sm text-ink-2">Retried, see below.</p>}
      {v.retryable && <button onClick={() => onAct(turn, 'retry')} disabled={busy} className="mt-3 inline-flex min-h-11 items-center rounded-xl border border-line px-4 text-sm text-ink hover:bg-raised disabled:opacity-40">Retry</button>}
    </>
  );

  switch (v.state) {
    case 'BLOCKED_SECRET':
      return <Note tone="bad" more={<MoreInfo turn={turn} />}>I blocked this message because it contained a secret ({v.blocked?.kind.toLowerCase().replace(/_/g, ' ') ?? 'unknown'}). It was not stored, sent to a model, or shown again. Never share your recovery phrase.</Note>;
    case 'CLARIFYING':
      if (turn.hashAnswer === 'no') return <Note tone="neutral">Then I treat it as a private key: I stopped here and forgot the message. It never left this machine. Never paste a private key into any app.</Note>;
      if (turn.hashAnswer === 'yes') return <Note tone="neutral">Marked as a transaction hash. Running your message again below.</Note>;
      if (v.hash_question) return <HashQuestion disabled={busy} onAnswer={(yes) => onAnswerHash(turn, yes)} />;
      if (turn.fxAnswer === 'no') return <Note tone="neutral">Conversion cancelled. Nothing was prepared or signed.</Note>;
      if (turn.fxAnswer === 'yes') return <Note tone="neutral">Conversion rate confirmed. Preparing transaction below.</Note>;
      if (v.fx_question) return <FxQuestion question={v.fx_question} disabled={busy} onAnswer={(confirm) => onAnswerFx(turn, confirm)} />;
      if (turn.batchDecision?.confirmed === false || v.batch_cancelled) return <Note tone="neutral">Batch cancelled. Nothing was prepared or signed.</Note>;
      if (turn.batchDecision?.confirmed) return <Note tone="neutral">Confirmed {turn.batchDecision.count} of {turn.batchDecision.total} transaction{turn.batchDecision.count === 1 ? '' : 's'}. Preparing below.</Note>;
      if (v.batch_proposal) {
        return (
          <BatchConfirmDialog
            proposal={v.batch_proposal}
            disabled={busy}
            onConfirm={(indices) => onConfirmBatch?.(turn, true, indices)}
            onCancel={() => onConfirmBatch?.(turn, false)}
          />
        );
      }
      if (v.readiness) return <ReadinessAnswer readiness={v.readiness} disabled={busy} onInitiate={onInitiate ? () => onInitiate(turn) : undefined} />;
      if (turn.clarificationAnswer) return <Note tone="neutral">Selected: {turn.clarificationAnswer}. Continuing below.</Note>;
      if (turn.clarificationCancelled) return <Note tone="neutral">Cancelled. Send a new request whenever you are ready.</Note>;
      if (v.reminder_cancelled) return <Note tone="neutral">Reminder cancelled.</Note>;
      if (v.reminder_proposal && reminderActions) {
        return <ReminderProposalCard proposal={v.reminder_proposal} disabled={busy} onSave={(save, override) => reminderActions.onSaveDraft(turn, save, override)} />;
      }
      if (v.reminder_clarification && reminderActions) {
        return <ReminderClarifyCard clarify={v.reminder_clarification} disabled={busy} onPick={(dueAt) => reminderActions.onPickSchedule(turn, dueAt)} onCancel={() => onCancelClarification?.(turn)} />;
      }
      if (v.reminder_pay_question && reminderActions) {
        return turn.reminderPaySubmitted
          ? <Note tone="neutral">Payment details entered. Preparing transaction below.</Note>
          : <ReminderPayQuestionCard ask={v.reminder_pay_question} disabled={busy} onSubmit={(p) => reminderActions.onAnswerPay(turn, p)} onCancel={() => reminderActions.onCancelPay(turn)} />;
      }
      {
        const question = v.intent?.clarification_question ?? v.verdict?.clarification_question ?? 'I could not work out what to do from that. Try saying who to pay and how much.';
        const pc = v.pending_clarification;
        const isDocContactMatch = Boolean(pc && pc.options.length > 0 && pc.options.every((o) => o.candidate_id.startsWith('doc-contact:')));
        return (
          <div className="space-y-3">
            <Note tone="warn" details={v.clarification_details}>{question}</Note>
            {isDocContactMatch && pc && !turn.clarificationAnswer && !turn.clarificationCancelled && (
              <DocContactMatchDialog
                options={pc.options}
                disabled={busy}
                onConfirm={(opt) => onAnswerClarification(turn, pc.slot, opt.candidate_id, opt.label)}
                onReject={() => onCancelClarification?.(turn)}
              />
            )}
            <div className="flex flex-wrap gap-2">
              {pc?.options.map((opt) => (
                <button
                  key={opt.candidate_id}
                  type="button"
                  disabled={busy}
                  onClick={() => onAnswerClarification(turn, pc.slot, opt.candidate_id, opt.label)}
                  className="lift-flat inline-flex min-h-10 flex-col items-start justify-center rounded-xl border border-line bg-panel px-3.5 py-1.5 text-left text-sm font-medium text-ink shadow-card hover:border-ink-2 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <span>{opt.label}</span>
                  {/* Document text, untrusted: shown quoted as where the value came from, never as advice. */}
                  {opt.context && <span className="max-w-md text-xs font-normal text-ink-3">The document says: &ldquo;{opt.context}&rdquo;</span>}
                </button>
              ))}
              {v.defer_reminder && reminderActions && !v.reminder_saved && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => reminderActions.onSaveDeferred(turn)}
                  className="lift-flat inline-flex min-h-10 items-center rounded-xl border border-line bg-panel px-3.5 text-sm font-medium text-ink shadow-card hover:border-ink-2 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  Save reminder for {v.defer_reminder.due_display}
                </button>
              )}
              {onCancelClarification && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onCancelClarification(turn)}
                  className="inline-flex min-h-10 items-center rounded-xl px-3.5 text-sm text-ink-3 hover:bg-raised hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
                >
                  Cancel
                </button>
              )}
            </div>
          </div>
        );
      }
    case 'DENIED': {
      const reason = lastReason(turn);
      if (reason === 'USER_REJECTED') return <Note tone="neutral">Rejected. Nothing was signed.</Note>;
      // "Can you send…?" that the checks refuse: the answer is "No", with the reason.
      if (v.readiness) return <ReadinessAnswer readiness={v.readiness} disabled={busy} more={more} />;
      // The user's own preference stopped it (R18): say which sentence, in the user's words.
      const mine = v.verdict?.preferences?.filter((p) => p.effect === 'BLOCK') ?? [];
      if (mine.length) return <Note tone="bad" more={more}>Stopped by your preference “{mine[0]!.text}”: {mine[0]!.plain} Nothing was signed. You can change it in Settings.</Note>;
      // A stop after policy allowed it: the policy's own reason would read as if policy refused.
      return (
        <Note tone="bad" more={more}>
          {screenText(reason, 'DENIED') ?? v.verdict?.reason ?? 'Policy refused this request. Nothing was signed.'}
          {/* R15/R17: name the contact or site it resembles, so the user can tell which one to check. */}
          {(v.lookalike ?? []).map((m) => <span key={m} className="mt-1 block">{m}</span>)}
        </Note>
      );
    }
    case 'VERIFIED':
      return (
        <div className="space-y-3">
          {v.prepared_because && <Note tone="warn">{v.prepared_because}</Note>}
          <Note tone="neutral">Prepared and verified. Nothing has been signed. Sign it to see the confirmation screen.</Note>
          <button onClick={() => onAct(turn, 'resume')} disabled={turn.running} className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-accent px-4 text-sm font-medium text-on-accent hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40">
            Sign this request
          </button>
        </div>
      );
    case 'STOPPED':
      if (v.stopped) {
        return (
          <div className="space-y-3">
            <Note tone="neutral">Payment stopped. Nothing was signed or sent. Continue this one, or start a new payment?</Note>
            <div className="flex flex-wrap gap-2">
              {v.stopped.continuable && onContinueStopped && (
                <button onClick={() => onContinueStopped(turn)} disabled={busy} className="inline-flex min-h-11 items-center rounded-xl border border-line px-4 text-sm text-ink hover:bg-raised disabled:opacity-40">
                  Continue this payment
                </button>
              )}
              <button onClick={() => document.getElementById('composer')?.focus()} className="inline-flex min-h-11 items-center rounded-xl bg-accent px-4 text-sm font-medium text-on-accent hover:opacity-90">
                Start a new payment
              </button>
            </div>
          </div>
        );
      }
      return <Note tone="neutral">Stopped. Nothing was signed or sent.</Note>;
    case 'EXPLAINED': {
      if (v.batch_cancelled || turn.batchDecision?.confirmed === false) {
        return <Note tone="neutral">Batch cancelled. Nothing was prepared or signed.</Note>;
      }
      if (v.balance_answer) {
        const { lines, note } = balanceReply(v.balance_answer);
        return (
          <div className="space-y-2">
            {lines.length > 0 && (
              <ul className="space-y-0.5 font-mono text-[15px] tabular-nums text-ink">
                {lines.map((l) => <li key={l}>{l}</li>)}
              </ul>
            )}
            <p className="text-[12.5px] text-ink-3">{note}</p>
          </div>
        );
      }
      if (v.reminder_cancelled) {
        return <Note tone="neutral">Reminder cancelled. Nothing was saved or signed.</Note>;
      }
      if (v.reminder_saved) {
        return (
          <Note tone="neutral">
            Saved payment reminder: <span className="font-medium">{v.reminder_saved.summary}</span> ({v.reminder_saved.due_display}). When due, you will review all payment details and sign manually.
          </Note>
        );
      }
      const exp = v.explanation;
      if (!exp) {
        return <Note tone="neutral">Explain request completed. Nothing was signed.</Note>;
      }
      if (exp.status === 'HELP') return <HelpReply exp={exp} />;
      if (exp.status !== 'EXPLAINED') {
        return <Note tone="warn">{exp.note ?? 'Could not load the transaction or signature to explain.'}</Note>;
      }
      const hasRisk = (exp.risk_flags?.length ?? 0) > 0;
      return (
        <div className="space-y-3">
          {exp.summary_dropped ? (
            <>
              {exp.fallback_narrative ? (
                <Note tone={hasRisk ? 'warn' : 'neutral'}>{exp.fallback_narrative}</Note>
              ) : null}
              <p className="text-[12.5px] text-ink-3">
                Model prose was withheld by the G10 safety check{exp.rejection_reasons?.length ? ` (${exp.rejection_reasons.join('; ')})` : ''}; showing deterministic summary and verified facts.
              </p>
            </>
          ) : exp.rendered_narrative ? (
            <Note tone={hasRisk ? 'warn' : 'neutral'}>{exp.rendered_narrative}</Note>
          ) : null}
          {exp.facts_panel ? (
            <pre className="whitespace-pre-wrap rounded-xl border border-line bg-raised px-3.5 py-2.5 font-mono text-[12.5px] leading-relaxed text-ink-2">
              {exp.facts_panel}
            </pre>
          ) : null}
        </div>
      );
    }
    case 'AWAITING_CONFIRM':
      // Only the browser-wallet signing mode goes through an extension; the session-key signer is unaffected by which one is connected.
      return v.pending ? <Confirm turn={turn} pending={v.pending} verdict={v.verdict} metamask={session?.wallet === 'metamask'} canSign={Boolean(session?.from)} unverifiedWallet={session?.wallet === 'metamask' ? unverifiedSigningWallet() : null} onAct={onAct} approval={approval ?? null} /> : null;
    case 'SENT_TO_WALLET':
      if (v.sign_request) return <Note tone="warn">Confirm the transaction in MetaMask. MetaMask’s screen comes from your wallet, not from this app, so check the recipient and amount there against what you asked for, not against this page. If you cannot tell from MetaMask where the money goes, reject it there.</Note>;
      return <p className="text-[15px] text-ink-2">{turn.running ? 'Sent. Waiting for it to be mined…' : 'Handed to the wallet. No post-check for this payload kind yet.'}</p>;
    case 'POST_VERIFIED':
      if (v.permission_action === 'GRANT_PERMISSION') return <Note tone="neutral">Session permission granted and checked (K6): the delegation is inside what you approved. Turn on automatic signing in Settings to use it. You can revoke it there at any time.</Note>;
      if (v.permission_action === 'REVOKE_PERMISSION') return <Note tone="neutral">Session permission revoked: the DelegationManager now refuses it on chain. {v.tx_hash ? <TxLink hash={v.tx_hash} explorer={session?.explorer_url ?? null} /> : null}</Note>;
      return <Done view={v} explorer={session?.explorer_url ?? null} recipient={approvedRecipient(turn)} savedAddresses={savedAddresses} onSaveContact={onSaveContact} />;
    case 'FAILED':
      return <Note tone="bad" more={more}>{failure(lastReason(turn))}{v.tx_hash ? <> <TxLink hash={v.tx_hash} explorer={session?.explorer_url ?? null} /></> : null}</Note>;
    default:
      return <p className="text-[15px] text-ink-2">{turn.running ? 'Working through the pipeline…' : `Stopped at ${v.state}.`}</p>;
  }
}

const lastReason = (turn: Turn) => {
  for (const e of [...turn.events].reverse()) {
    const r = (e.data['detail'] as { reason?: unknown } | undefined)?.reason;
    if (typeof r === 'string') return r;
  }
  return null;
};

/**
 * [1a]'s question about a 32-byte value. A transaction hash and a private key look the same, and a hash may be looked
 * up on the network, so only the user can say which it is. The value itself is never shown back.
 */
function HashQuestion({ disabled, onAnswer }: { disabled: boolean; onAnswer: (yes: boolean) => void }) {
  return (
    <div className="rounded-xl border-l-2 border-warn/60 bg-warn/5 px-4 py-3 text-[15px]">
      <p>Your message has a 64-character hex value. A transaction hash and a private key look exactly the same. Is it a transaction hash?</p>
      <p className="mt-1 text-sm text-ink-2">If it is a private key, say no: it stays on this machine and is forgotten.</p>
      <div className="mt-3 flex flex-wrap gap-2">
        <button disabled={disabled} onClick={() => onAnswer(true)} className="min-h-11 rounded-xl bg-accent px-4 text-sm font-medium text-on-accent hover:opacity-90 disabled:opacity-40">Yes, a transaction hash</button>
        <button disabled={disabled} onClick={() => onAnswer(false)} className="min-h-11 rounded-xl border border-line px-4 text-sm text-ink hover:bg-raised disabled:opacity-40">No</button>
      </div>
    </div>
  );
}

function FxQuestion({ question, disabled, onAnswer }: { question: string; disabled: boolean; onAnswer: (confirm: boolean) => void }) {
  return (
    <div className="rounded-xl border-l-2 border-warn/60 bg-warn/5 px-4 py-3 text-[15px]">
      <p>{question}</p>
      <div className="mt-3 flex flex-wrap gap-2">
        <button disabled={disabled} onClick={() => onAnswer(true)} className="min-h-11 rounded-xl bg-accent px-4 text-sm font-medium text-on-accent hover:opacity-90 disabled:opacity-40">Confirm conversion</button>
        <button disabled={disabled} onClick={() => onAnswer(false)} className="min-h-11 rounded-xl border border-line px-4 text-sm text-ink hover:bg-raised disabled:opacity-40">Cancel</button>
      </div>
    </div>
  );
}

/** The yes-or-no answer to "can you send…?" (BUGS #110). Only a yes offers "Initiate payment", and only once. */
function ReadinessAnswer({ readiness, disabled, onInitiate, more }: { readiness: NonNullable<View['readiness']>; disabled: boolean; onInitiate?: () => void; more?: ReactNode }) {
  if (!readiness.ready) return <Note tone="warn" more={more}>{readiness.answer}</Note>;
  return (
    <Note tone="neutral" more={
      readiness.initiated
        ? <p className="mt-2 text-sm text-ink-2">Started below. Nothing is signed until you confirm it there.</p>
        : onInitiate && (
          <div className="mt-3">
            <button type="button" disabled={disabled} onClick={onInitiate} className="min-h-11 rounded-xl bg-accent px-4 text-sm font-medium text-on-accent hover:opacity-90 disabled:opacity-40">Initiate payment</button>
          </div>
        )
    }>
      {readiness.answer}
    </Note>
  );
}

const REMINDER_TOKENS =['ETH', 'USDC', 'USDT', 'DAI', 'WETH', 'WBTC', 'LINK', 'UNI'] as const;

function ReminderProposalCard({
  proposal,
  disabled,
  onSave,
}: {
  proposal: NonNullable<View['reminder_proposal']>;
  disabled: boolean;
  onSave: (save: boolean, override?: { date?: string; time?: string }) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [date, setDate] = useState('');
  const [time, setTime] = useState('');

  return (
    <section aria-label="Save payment reminder" className="lift-flat overflow-hidden rounded-2xl border border-line bg-panel shadow-card">
      <header className="flex items-center justify-between gap-2 border-b border-line px-5 py-3">
        <h3 className="text-[15px] font-semibold">Save payment reminder?</h3>
        <span className="rounded-md border border-line px-2 py-0.5 text-xs text-ink-2">No auto-sign</span>
      </header>
      <dl className="divide-y divide-line px-5 text-sm">
        <div className="grid grid-cols-[110px_minmax(0,1fr)] gap-3 py-2.5">
          <dt className="text-ink-3">Due</dt>
          <dd className="font-medium text-ink">
            {proposal.due_display}
            {!proposal.has_explicit_time && <span className="ml-2 text-xs font-normal text-ink-3">(default 00:00 AM)</span>}
          </dd>
        </div>
        <div className="grid grid-cols-[110px_minmax(0,1fr)] gap-3 py-2.5">
          <dt className="text-ink-3">Recipient</dt>
          <dd className="text-ink">
            {proposal.counterparty ? proposal.counterparty.label : <span className="text-ink-2">Ask when paying</span>}
            {proposal.pasted_recipient && <span className="ml-2 rounded border border-warn/50 px-1.5 py-0.5 text-[11px] text-warn">Pasted · re-checked at sign</span>}
          </dd>
        </div>
        <div className="grid grid-cols-[110px_minmax(0,1fr)] gap-3 py-2.5">
          <dt className="text-ink-3">Amount</dt>
          <dd className="text-ink">
            {proposal.amount_display ?? <span className="text-ink-2">Ask when paying</span>}
          </dd>
        </div>
        {proposal.documents_meta.length > 0 && (
          <div className="grid grid-cols-[110px_minmax(0,1fr)] gap-3 py-2.5">
            <dt className="text-ink-3">Documents</dt>
            <dd className="text-ink">{proposal.documents_meta.map((d) => d.label).join(', ')}</dd>
          </div>
        )}
      </dl>
      {proposal.pasted_input && (
        <p className="border-t border-line bg-warn/5 px-5 py-2.5 text-xs text-warn">
          Part of this reminder came from pasted text — verify the schedule, recipient, and amount carefully before saving.
        </p>
      )}
      {proposal.typo_warning && (
        <p className="border-t border-line bg-warn/5 px-5 py-2.5 text-xs text-warn">{proposal.typo_warning}</p>
      )}
      {editing && (
        <div className="grid grid-cols-2 gap-3 border-t border-line bg-raised/40 px-5 py-3 text-xs">
          <label className="flex flex-col gap-1">
            <span className="text-ink-2">Date (optional)</span>
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className="rounded-lg border border-line bg-panel px-2 py-1.5 text-sm text-ink" />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-ink-2">Time (default 00:00 AM)</span>
            <input type="time" value={time} onChange={(e) => setTime(e.target.value)} className="rounded-lg border border-line bg-panel px-2 py-1.5 text-sm text-ink" />
          </label>
        </div>
      )}
      <footer className="flex flex-wrap items-center gap-2 border-t border-line px-5 py-3">
        <button
          type="button"
          disabled={disabled}
          onClick={() => onSave(true, editing && (date || time) ? { ...(date ? { date } : {}), ...(time ? { time } : {}) } : undefined)}
          className="inline-flex min-h-10 items-center rounded-xl bg-accent px-4 text-sm font-medium text-on-accent hover:opacity-90 disabled:opacity-40"
        >
          Save reminder
        </button>
        <button
          type="button"
          disabled={disabled}
          onClick={() => setEditing((e) => !e)}
          className="min-h-10 rounded-xl border border-line px-3.5 text-sm text-ink hover:bg-raised disabled:opacity-40"
        >
          {editing ? 'Use original time' : 'Change date/time'}
        </button>
        <button
          type="button"
          disabled={disabled}
          onClick={() => onSave(false)}
          className="min-h-10 rounded-xl px-3.5 text-sm text-ink-3 hover:bg-raised hover:text-ink disabled:opacity-40"
        >
          Cancel
        </button>
      </footer>
    </section>
  );
}

function ReminderClarifyCard({
  clarify,
  disabled,
  onPick,
  onCancel,
}: {
  clarify: NonNullable<View['reminder_clarification']>;
  disabled: boolean;
  onPick: (due_at: string) => void;
  onCancel?: () => void;
}) {
  return (
    <div className="space-y-3">
      <Note
        tone="warn"
        details={
          clarify.ambiguous_options && clarify.ambiguous_options.length >= 2
            ? [`Two interpretations: ${clarify.ambiguous_options.map((o) => o.label).join(' vs ')}.`]
            : undefined
        }
      >
        {clarify.question}
      </Note>
      <div className="flex flex-wrap gap-2">
        {clarify.ambiguous_options?.map((o) => (
          <button
            key={o.due_at}
            type="button"
            disabled={disabled}
            onClick={() => onPick(o.due_at)}
            className="lift-flat inline-flex min-h-10 items-center rounded-xl border border-line bg-panel px-3.5 text-sm font-medium text-ink shadow-card hover:border-ink-2 disabled:opacity-40"
          >
            {o.label}
          </button>
        ))}
        {onCancel && (
          <button type="button" disabled={disabled} onClick={onCancel} className="inline-flex min-h-10 items-center rounded-xl px-3.5 text-sm text-ink-3 hover:bg-raised hover:text-ink disabled:opacity-40">
            Cancel
          </button>
        )}
      </div>
    </div>
  );
}

function ReminderPayQuestionCard({
  ask,
  disabled,
  onSubmit,
  onCancel,
}: {
  ask: NonNullable<View['reminder_pay_question']>;
  disabled: boolean;
  onSubmit: (payload: { amount?: string; token?: string; recipient?: string; recipient_pasted?: boolean }) => void;
  onCancel: () => void;
}) {
  const [amount, setAmount] = useState('');
  const [token, setToken] = useState('ETH');
  const [recipient, setRecipient] = useState('');
  const [recipientPasted, setRecipientPasted] = useState(false);

  const canGo = !disabled && (!ask.missing_amount || amount.trim().length > 0) && (!ask.missing_recipient || recipient.trim().length > 0);

  return (
    <section aria-label="Enter reminder payment details" className="lift-flat overflow-hidden rounded-2xl border border-warn/40 bg-panel shadow-card">
      <div className="border-b border-line bg-warn/5 px-5 py-3">
        <p className="text-sm font-medium text-ink">{ask.question}</p>
        {ask.contact_warning && <p className="mt-1 text-xs text-warn">{ask.contact_warning}</p>}
      </div>
      <div className="flex flex-col gap-3 px-5 py-4 text-sm">
        {ask.counterparty && (
          <p className="text-xs text-ink-2">
            Recipient: <span className="font-medium text-ink">{ask.counterparty.label}</span>
          </p>
        )}
        {ask.missing_recipient && (
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-ink-2">Recipient (contact, 0x address, or ENS)</span>
            <input
              value={recipient}
              onPaste={() => setRecipientPasted(true)}
              onChange={(e) => {
                setRecipient(e.target.value);
                if (!e.target.value) setRecipientPasted(false);
              }}
              placeholder="Alice or 0x..."
              className="rounded-lg border border-line bg-bg px-3 py-2 text-sm text-ink outline-none focus:border-accent"
            />
          </label>
        )}
        {ask.missing_amount && (
          <div className="grid grid-cols-[minmax(0,1fr)_100px] gap-2">
            <label className="flex flex-col gap-1">
              <span className="text-xs font-medium text-ink-2">Amount</span>
              <input
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                placeholder="e.g. 0.05"
                className="rounded-lg border border-line bg-bg px-3 py-2 text-sm text-ink outline-none focus:border-accent"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-xs font-medium text-ink-2">Token</span>
              <select
                value={token}
                onChange={(e) => setToken(e.target.value)}
                className="rounded-lg border border-line bg-bg px-2.5 py-2 text-sm text-ink outline-none focus:border-accent"
              >
                {REMINDER_TOKENS.map((t) => <option key={t} value={t}>{t}</option>)}
              </select>
            </label>
          </div>
        )}
      </div>
      <footer className="flex flex-wrap items-center gap-2 border-t border-line px-5 py-3">
        <button
          type="button"
          disabled={!canGo}
          onClick={() => onSubmit({
            ...(ask.missing_amount ? { amount: amount.trim(), token } : {}),
            ...(ask.missing_recipient ? { recipient: recipient.trim(), recipient_pasted: recipientPasted } : {}),
          })}
          className="inline-flex min-h-10 items-center rounded-xl bg-accent px-4 text-sm font-medium text-on-accent hover:opacity-90 disabled:opacity-40"
        >
          Review & Pay
        </button>
        <button type="button" disabled={disabled} onClick={onCancel} className="min-h-10 rounded-xl px-3.5 text-sm text-ink-3 hover:bg-raised hover:text-ink disabled:opacity-40">
          Cancel
        </button>
        <span className="ml-auto text-xs text-ink-3">Or type your answer in chat below</span>
      </footer>
    </section>
  );
}

const TONE = { bad: 'border-bad/60 bg-bad/5 text-ink', warn: 'border-warn/60 bg-warn/5 text-ink', neutral: 'border-line bg-panel text-ink' };
function Note({ tone, children, more, details }: { tone: keyof typeof TONE; children: ReactNode; more?: ReactNode; details?: readonly string[] }) {
  return (
    <div className={`lift rounded-xl border-l-2 px-4 py-3 text-[15px] leading-relaxed ${TONE[tone]}`}>
      <p>{children}</p>
      {details && details.length > 0 && (
        <ul className="mt-2 space-y-1 break-words border-t border-warn/20 pt-2 text-sm text-ink-2 [overflow-wrap:anywhere]">
          {details.map((d) => (
            <li key={d}>{d}</li>
          ))}
        </ul>
      )}
      {more}
    </div>
  );
}

/** "Click for more info" under an error: every reason the server recorded, plus the last steps from the trace. */
function MoreInfo({ turn }: { turn: Turn }) {
  const v = turn.view;
  const reason = lastReason(turn);
  const rows: Array<[string, string]> = [];
  if (turn.errorDetail) rows.push(['Error', turn.errorDetail]);
  if (turn.walletDetail) rows.push(['Wallet', turn.walletDetail]);
  if (v?.state) rows.push(['Stopped at', v.state]);
  if (reason) rows.push(['Reason code', reason]);
  const more = entryOf(reason)?.more;
  if (more) rows.push(['What it means', more]);
  if (v?.blocked) rows.push(['Blocked', `${v.blocked.kind} (${v.blocked.count} found)`]);
  if (v?.verdict) {
    rows.push(['Policy', `${v.verdict.status}: ${v.verdict.reason}`]);
    if (v.verdict.rule_ids.length) rows.push(['Rules', v.verdict.rule_ids.join(', ')]);
    for (const w of v.verdict.warnings) rows.push(['Warning', w]);
  }
  if (v?.tx_hash) rows.push(['Transaction', v.tx_hash]);
  return <Details rows={rows} steps={turn.events.slice(-5).map(describe)} />;
}

/** A native disclosure, so it works with keyboard and screen readers without extra state. */
export function Details({ rows, steps = [] }: { rows: Array<[string, string]>; steps?: string[] }) {
  if (rows.length === 0 && steps.length === 0) return null;
  return (
    <details className="group mt-2">
      <summary className="inline-flex min-h-8 cursor-pointer list-none items-center gap-1 text-xs text-ink-2 underline decoration-line underline-offset-4 hover:text-ink [&::-webkit-details-marker]:hidden">
        <span className="group-open:hidden">Click for more info</span>
        <span className="hidden group-open:inline">Hide details</span>
        <CaretDown size={12} className="transition-transform group-open:rotate-180" aria-hidden />
      </summary>
      <dl className="mt-2 grid grid-cols-[minmax(0,110px)_minmax(0,1fr)] gap-x-3 gap-y-1.5 rounded-lg bg-raised px-3 py-2 text-xs">
        {rows.map(([k, val], i) => (
          <Fragment key={i}>
            <dt className="text-ink-3">{k}</dt>
            <dd className={`text-ink-2 ${/^0x|^[A-Z0-9_]+$/.test(val) ? 'font-mono break-all' : 'break-words'}`}>{val}</dd>
          </Fragment>
        ))}
      </dl>
      {steps.length > 0 && (
        <>
          <p className="mt-2 text-[11px] text-ink-3">Last steps recorded</p>
          <ol className="mt-1 list-decimal pl-5 text-xs text-ink-2">{steps.map((st, i) => <li key={i}>{st}</li>)}</ol>
        </>
      )}
    </details>
  );
}

/** A help answer. When the post-check dropped it there is no model text: the manual and code texts, word for word. */
function HelpReply({ exp }: { exp: ExplanationView }) {
  const sections = exp.sections ?? [];
  const errors = exp.errors ?? [];
  if (!exp.answer) {
    return (
      <div className="space-y-2">
        <Note tone="neutral">
          {exp.rejection_reasons?.includes('PASTED')
            ? 'Your message contains pasted text, which help never passes to the model, so here is the manual text.'
            : "The answer couldn't be checked, so here is the manual text."}
        </Note>
        <HelpTexts sections={sections} errors={errors} open />
      </div>
    );
  }
  return <Note tone="neutral" more={<HelpTexts sections={sections} errors={errors} open={false} />}><span className="whitespace-pre-wrap">{exp.answer}</span></Note>;
}

function HelpTexts({ sections, errors, open }: { sections: NonNullable<ExplanationView['sections']>; errors: NonNullable<ExplanationView['errors']>; open: boolean }) {
  if (sections.length === 0 && errors.length === 0) return null;
  return (
    <div className="mt-2 space-y-3 text-sm">
      {sections.length > 0 && (
        <details open={open}>
          <summary className="inline-flex min-h-8 cursor-pointer items-center text-xs text-ink-2 underline decoration-line underline-offset-4 hover:text-ink">From the manual</summary>
          {sections.map((s) => (
            <section key={s.id} className="mt-2">
              <h3 className="text-[13px] font-medium">{s.title}</h3>
              <p className="whitespace-pre-wrap text-ink-2">{s.text}</p>
            </section>
          ))}
        </details>
      )}
      {errors.length > 0 && (
        <div>
          <p className="text-xs text-ink-3">About your last request</p>
          <dl className="mt-1 grid grid-cols-[minmax(0,140px)_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-xs">
            {errors.map((e) => (
              <Fragment key={e.code}>
                <dt className="font-mono break-all text-ink-3">{e.code}</dt>
                <dd className="text-ink-2">{e.text}</dd>
              </Fragment>
            ))}
          </dl>
        </div>
      )}
    </div>
  );
}

/** The catalogue's text for a code this screen has always used it for; any other code keeps the screen's own reply. */
const screenText = (code: string | null, screen: 'DENIED' | 'FAILED') => { const e = entryOf(code); return e?.screen === screen ? e.text : undefined; };
const failure = (reason: string | null) => screenText(reason, 'FAILED') ?? `The transaction did not complete (${reason ?? 'unknown reason'}).`;

function TxLink({ hash, explorer }: { hash: string; explorer: string | null }) {
  if (!explorer) return <span className="font-mono text-xs break-all text-ink-3">{hash}</span>;
  return (
    <a href={`${explorer}/tx/${hash}`} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 font-mono text-xs break-all text-ink-2 underline decoration-line underline-offset-4 hover:text-ink">
      {short(hash)} <ArrowSquareOut size={12} aria-hidden />
    </a>
  );
}

/** A paid address; `untrusted` when it came from pasted text or a document, so a saved contact is marked pasted. */
export interface PaidAddress { address: string; untrusted: boolean }

/** The recipient address the user approved, from the `approved` event's render model (the view drops it once sent). */
function approvedRecipient(turn: Turn): PaidAddress | null {
  const rm = turn.events.find((e) => e.event === 'approved')?.data['render_model'] as { fields?: RenderField[] } | undefined;
  const f = rm?.fields?.find((x) => x.key === 'recipient');
  return f && /^0x[0-9a-fA-F]{40}$/.test(f.canonical) ? { address: f.canonical, untrusted: f.untrusted } : null;
}

function Done({ view, explorer, recipient, savedAddresses, onSaveContact }: {
  view: View;
  explorer: string | null;
  recipient: PaidAddress | null;
  savedAddresses?: ReadonlySet<string>;
  onSaveContact?: (paid: PaidAddress) => void;
}) {
  const [copied, setCopied] = useState(false);
  const copy = (hash: string) => {
    void navigator.clipboard.writeText(hash).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }).catch(() => undefined);
  };
  const offerSave = recipient && onSaveContact && savedAddresses && !savedAddresses.has(recipient.address.toLowerCase());
  return (
    <div className="lift rounded-xl border border-ok/30 bg-ok/5 px-4 py-3 text-[15px]">
      <p className="flex items-center gap-2 font-medium text-ok"><ShieldCheck size={18} weight="fill" aria-hidden /> Sent and checked.</p>
      <p className="mt-1 text-sm text-ink-2">{view.automatic
        ? "Signed automatically by this app's session key, inside your session permission and its limit, with no wallet prompt. The mined transaction matches the verified payload (K6)."
        : 'The mined transaction matches the payload you approved (K6).'}</p>
      {view.tx_hash && (
        <p className="mt-2 flex flex-wrap items-center gap-2">
          <TxLink hash={view.tx_hash} explorer={explorer} />
          <button onClick={() => copy(view.tx_hash!)} className="inline-flex min-h-8 items-center gap-1 rounded-md px-1.5 text-xs text-ink-2 hover:bg-raised hover:text-ink" aria-label="Copy transaction hash">
            {copied ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />} <span aria-live="polite">{copied ? 'Copied' : 'Copy'}</span>
          </button>
        </p>
      )}
      {offerSave && (
        <button onClick={() => onSaveContact(recipient)} className="mt-3 inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-line px-3 text-sm text-ink hover:bg-raised">
          <UserPlus size={16} aria-hidden /> Save {recipient.address.slice(0, 6)}…{recipient.address.slice(-4)} as a contact
        </button>
      )}
    </div>
  );
}

/** What the page adds to the approval card: the fee, and the user's own ask-twice rule when it applies. */
export interface Approval {
  request_id: string;
  gas: string;
  estimating: boolean;
  quote: FeeQuote | null;
  /** The user's own ask-twice preferences that matched (R18, decided by the server). Empty: none. */
  double: FiredPreference[];
  /** The newest waiting request, the one whose fee is fetched. */
  latest: boolean;
}

/** The fee is not part of what is approved (the digest binds recipient, amount and calldata), so it can change with the gas speed. */
function NetworkFee({ approval: fee }: { approval: Approval | null }) {
  // Fees are fetched for the newest waiting request only; an older card shows none rather than a stale one.
  if (fee && !fee.latest) return null;
  const eth = (wei: string) => {
    const n = Number(formatEther(BigInt(wei)));
    return n > 0 && n < 0.000001 ? '<0.000001' : n.toLocaleString(undefined, { maximumSignificantDigits: 3 });
  };
  const q = fee?.quote;
  return (
    <p className="flex gap-2 text-ink-2" aria-live="polite">
      <GasPump size={16} className="mt-0.5 shrink-0 text-ink-3" aria-hidden />
      {!fee || fee.estimating ? 'Network fee: estimating…' : !q ? 'Network fee: could not be estimated right now. Your wallet shows it before sending.' : q.is_upper_bound ? (
        <span>
          Network fee at <span className="capitalize">{fee.gas}</span> speed: up to <span className="font-mono text-ink">{eth(q.likely_wei)} ETH</span>
          {q.max_wei !== q.likely_wei && <> (at most <span className="font-mono">{eth(q.max_wei)} ETH</span>)</>}
          <span className="text-ink-3"> (up to {BigInt(q.gas_units).toLocaleString()} gas; exact estimate runs after Confirm). Not part of what you approve.</span>
        </span>
      ) : (
        <span>
          Network fee at <span className="capitalize">{fee.gas}</span> speed: about <span className="font-mono text-ink">{eth(q.likely_wei)} ETH</span>
          {q.max_wei !== q.likely_wei && <>, at most <span className="font-mono">{eth(q.max_wei)} ETH</span></>}
          <span className="text-ink-3"> ({BigInt(q.gas_units).toLocaleString()} gas). Not part of what you approve.</span>
        </span>
      )}
    </p>
  );
}

const FIELD_LABEL: Record<string, string> = {
  chain_id: 'Network', action: 'Action', recipient: 'Recipient', spender: 'Spender', amount: 'Amount', token: 'Token', asset: 'Asset',
  // Session permissions: the scope, all from code (docs/session-permissions.md).
  delegate: 'Signs for you', period_cap: 'Limit', period: 'Period', expiry: 'Until', verifying_contract: 'Enforced by',
};

/** A batch shows one row per action (`item_1`, `item_2`, ...), each a full payment or approval. */
const fieldLabel = (key: string): string => {
  const item = /^item_(\d+)$/.exec(key);
  return item ? `Step ${item[1]}` : FIELD_LABEL[key] ?? key;
};

/** Green: your own words or a contact you typed. Amber: pasted or from a document. Grey: set by this app. */
function sourceTone(f: RenderField): string {
  if (f.untrusted || f.source.kind === 'DOCUMENT' || f.source.kind === 'ADDRESS_BOOK_FROM_EXTERNAL') return 'text-warn';
  if (f.source.kind === 'USER' || f.source.kind === 'ADDRESS_BOOK') return 'text-ok';
  return 'text-ink-3';
}

/** The policy verdict, coloured by what it means for you. */
const verdictTone = (status: string) => (status.startsWith('ALLOW') ? 'bg-ok/10 text-ok' : status.startsWith('DENY') || status.startsWith('BLOCK') ? 'bg-bad/10 text-bad' : 'bg-warn/10 text-warn');

/** Where the server says a value came from. Anything the user did not type themselves says so plainly. */
function source(f: RenderField): string {
  const s = f.source;
  if (s.kind === 'DOCUMENT') return 'From a document: check it';
  if (s.kind === 'ADDRESS_BOOK_FROM_EXTERNAL') return `Contact "${s.contact_label ?? ''}", saved from a paste: check it`;
  if (s.kind === 'ADDRESS_BOOK') return f.untrusted ? `Contact "${s.contact_label ?? ''}", pasted: check it` : `Contact "${s.contact_label ?? ''}"`;
  if (s.kind === 'USER') return f.untrusted ? 'Pasted: check it' : 'From your request';
  if (s.kind === 'COMPUTED') return 'Set by this app';
  return s.kind.toLowerCase().replace(/_/g, ' ');
}

/**
 * What the user's words were, for a request that needs a separate "Yes, send it" (render_model.words_check). Fixed
 * sentences; the quoted words come from the server's fixed patterns ("maybe", "actually", "dry run").
 */
export function wordsNotice(w: WordsCheckView): string {
  const quoted = w.words ? ` (“${w.words}”)` : '';
  if (w.kind === 'CORRECTION') return `Your message corrected itself${quoted}, so it was only prepared. Check that every value above is the one you mean before you send it.`;
  if (w.kind === 'EXPLAIN') return `Your message asked to explain, simulate or estimate this${quoted}, not to send it. Nothing is sent unless you say so here.`;
  return `Your message sounded unsure${quoted}, so it was only prepared. Send it only if you have decided to.`;
}

/**
 * The confirmation screen (§5.1). It shows the render model exactly as the server sent it: the approval digest binds
 * these fields, so the screen never reformats a value it did not receive.
 */
export function Confirm({ turn, pending, verdict, metamask, canSign, unverifiedWallet, onAct, approval }: {
  turn: Turn;
  pending: NonNullable<View['pending']>;
  verdict: View['verdict'];
  metamask: boolean;
  canSign: boolean;
  /** The connected wallet's name when signing with it is outside what this build covers (wallet.ts), else null. */
  unverifiedWallet: string | null;
  onAct: (turn: Turn, action: Action, opts?: ActOptions) => void;
  approval: Approval | null;
}) {
  const rm = pending.render_model;
  // The user's own "ask twice" preference: the first Sign press asks again instead of signing.
  const [again, setAgain] = useState(false);
  const double = approval?.double.length ? approval.double : null;
  // An ask-twice preference also raises the confirmation to explicit; the "came from pasted text" box is only for taint.
  const taint = rm.confirmation === 'TAINT_EXPLICIT' && (!double || rm.fields.some((f) => f.untrusted));
  const [ack, setAck] = useState(false);
  // A correction, an explain request or a hedge (BUGS #41): a separate "Yes, send it", checked by the server too.
  const words = rm.words_check;
  const [wordsAck, setWordsAck] = useState(false);
  const groups = digestGroups(pending.digest);
  const ready = canSign && (!taint || ack) && (!words || wordsAck) && !turn.running;

  return (
    <section aria-label="Review and sign" className="lift-flat overflow-hidden rounded-2xl border border-line bg-panel shadow-card">
      <header className="flex items-center justify-between gap-3 border-b border-line px-5 py-3">
        <h2 className="text-[15px] font-semibold">Review before signing</h2>
        {verdict && <span className={`hidden rounded-md px-1.5 py-0.5 font-mono text-[11px] sm:inline ${verdictTone(verdict.status)}`} title={`Policy verdict, rules ${verdict.rule_ids.join(' ')}`}>{verdict.status} · {verdict.rule_ids.join(' ')}</span>}
      </header>

      <dl className="divide-y divide-line px-5">
        {rm.fields.map((f) => (
          <div key={f.key} className="nudge grid grid-cols-[96px_minmax(0,1fr)] gap-x-4 gap-y-1 py-3 sm:grid-cols-[120px_minmax(18ch,1fr)_minmax(0,14rem)]">
            <dt className="text-sm text-ink-3">{fieldLabel(f.key)}</dt>
            <dd className={`min-w-0 text-sm break-all ${/^0x|^\d+$/.test(f.display) ? 'font-mono text-[13px]' : ''}`}>{f.display}</dd>
            <dd className={`col-start-2 text-xs sm:col-start-3 sm:self-center sm:text-right ${sourceTone(f)}`}>{source(f)}</dd>
          </div>
        ))}
      </dl>

      <div className="flex flex-col gap-2.5 border-t border-line px-5 py-4 text-sm leading-relaxed">
        {double?.map((p) => <p key={p.id} className="flex gap-2 text-warn"><Warning size={16} className="mt-0.5 shrink-0" aria-hidden />Your preference “{p.text}” asks you to confirm this twice.</p>)}
        {rm.warnings.map((w) => <p key={w} className="flex gap-2 text-warn"><Warning size={16} className="mt-0.5 shrink-0" aria-hidden />{w}</p>)}
        {rm.assertions_plain.map((a) => <p key={a} className="flex gap-2 text-ink-2"><ShieldCheck size={16} className="mt-0.5 shrink-0 text-ok" aria-hidden />{a}</p>)}
        <p className="flex gap-2 text-ink-2"><ArrowSquareOut size={16} className="mt-0.5 shrink-0 text-ink-3" aria-hidden />Public on chain: {rm.public_disclosure.join(', ')}.</p>
        <NetworkFee approval={approval} />
      </div>

      <div className="border-t border-line bg-raised/60 px-5 py-4">
        <p className="text-xs text-ink-3">Approval digest. The wallet gets exactly the payload bound to it.</p>
        {/* As many columns as the chat column fits (not the window: a wide window can hold a narrow chat), never
            narrower than a chunk, so the 8-character groups wrap whole instead of overlapping. */}
        <p className={DIGEST_GRID} aria-label={`Digest ${pending.digest}`}>
          {groups.map((g, i) => <span key={i} className={`whitespace-nowrap ${i === 0 ? 'rounded bg-accent px-1 text-on-accent' : 'px-1 text-ink-2'}`}>{g}</span>)}
        </p>
      </div>

      {words && (
        <div role="note" aria-label="Your words" className="flex flex-col gap-2 border-t border-warn/30 bg-warn/5 px-5 py-3 text-sm">
          <p className="flex gap-2 text-warn"><Warning size={16} className="mt-0.5 shrink-0" aria-hidden />{wordsNotice(words)}</p>
          <label className="flex min-h-11 items-start gap-3">
            <input type="checkbox" checked={wordsAck} onChange={(e) => setWordsAck(e.target.checked)} className="mt-0.5 size-4 accent-[var(--warn)]" />
            <span>Yes, send it. I want exactly what is shown above signed.</span>
          </label>
        </div>
      )}

      {taint && (
        <label className="flex min-h-11 items-start gap-3 border-t border-warn/30 bg-warn/5 px-5 py-3 text-sm">
          <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} className="mt-0.5 size-4 accent-[var(--warn)]" />
          <span>{rm.fields.some((f) => f.untrusted) ? 'Part of this came from pasted text or a document. I checked the recipient myself.' : 'I checked every character of the address myself.'}</span>
        </label>
      )}

      <footer className="flex flex-wrap items-center gap-2 border-t border-line px-5 py-3">
        {double && again ? (
          <div role="alertdialog" aria-label="Confirm again" className="flex w-full flex-col gap-2 rounded-xl border border-warn/40 px-4 py-3">
            <p className="text-sm">You asked: “{double[0]!.text}”. Sign this one?</p>
            <div className="flex flex-wrap gap-2">
              <button onClick={() => onAct(turn, 'confirm', { taint_ack: ack, words_ack: wordsAck, confirm_twice: true })} disabled={!ready} autoFocus className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-accent px-4 text-sm font-medium text-on-accent hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40">
                Yes, sign <span className="font-mono">{groups[0]}</span>
              </button>
              <button onClick={() => setAgain(false)} className="min-h-11 rounded-xl border border-line px-4 text-sm text-ink hover:bg-raised">Not yet</button>
            </div>
          </div>
        ) : (
          <button onClick={() => (double ? setAgain(true) : onAct(turn, 'confirm', { taint_ack: ack, words_ack: wordsAck }))} disabled={!ready} className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-accent px-4 text-sm font-medium text-on-accent hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40">
            {metamask ? 'Sign in MetaMask' : 'Sign'} <span className="font-mono">{groups[0]}</span>
          </button>
        )}
        <button onClick={() => onAct(turn, 'reject')} disabled={turn.running} className="min-h-11 rounded-xl border border-line px-4 text-sm text-ink hover:bg-raised disabled:opacity-40">
          Reject
        </button>
        {!canSign && <p className="w-full text-xs text-ink-3 sm:ml-2 sm:w-auto">Connect a wallet to sign.</p>}
        {canSign && unverifiedWallet && (
          <p className="flex w-full gap-2 text-xs text-warn">
            <Warning size={14} className="mt-0.5 shrink-0" aria-hidden />
            {unverifiedWallet} is not MetaMask, and signing with it has not been tested in this build. It is asked only for standard wallet calls; a session permission is asked for as an EIP-712 delegation, not ERC-7715. The checks above, and the check of the mined transaction against what you approved (K6), are the same whichever wallet you use.
          </p>
        )}
        {metamask && canSign && !unverifiedWallet && <p className="w-full text-xs text-ink-3">MetaMask cannot check this digest itself. Its own screen is the one check this app cannot draw: compare the recipient and amount there with what you asked for. After the transaction is mined, K6 checks it matches what you approved.</p>}
      </footer>
    </section>
  );
}

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
