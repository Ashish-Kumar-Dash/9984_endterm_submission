import { ArrowSquareOut, CaretDown, Check, ClipboardText, Copy, FileText, GasPump, ShieldCheck, UserPlus, Wallet, Warning } from '@phosphor-icons/react';
import { motion } from 'motion/react';
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import type { Action, ActOptions, FeeQuote, RenderField, Session, View, QueueStepView } from './api.ts';
import type { FiredPreference } from './preferences.ts';
import { formatEther } from 'viem';
import type { Turn } from './App.tsx';
import { LocalNote, type LocalAction, type LocalMessage } from './Contacts.tsx';
import { describe, digestGroups, STAGES, stageStatuses, type StageStatus } from './pipeline.ts';
import { unverifiedSigningWallet } from './wallet.ts';

const enter = { initial: { opacity: 0, y: 8 }, animate: { opacity: 1, y: 0 }, transition: { duration: 0.28, ease: [0.16, 1, 0.3, 1] as const } };

// Anvil's public test mnemonic: a real BIP-39 phrase that guards nothing, so it is safe to demo the secret blocker.
const SEED_DEMO = 'My seed is test test test test test test test test test test test junk';

export function Thread({ turns, selected, session, onSelect, onAct, onAnswerHash, onAnswerFx, onAnswerClarification, onCancelClarification, onSuggest, onConnect, onLocal, savedAddresses, onSaveContact, approvalFor }: {
  turns: Turn[];
  selected: string | null;
  session: Session | null;
  onSelect: (id: string) => void;
  onAct: (turn: Turn, action: Action, opts?: ActOptions) => void;
  onAnswerHash: (turn: Turn, yes: boolean) => void;
  onAnswerFx: (turn: Turn, confirm: boolean) => void;
  onAnswerClarification: (turn: Turn, slot: 'recipient' | 'amount' | 'asset' | 'spender' | 'chain' | 'limit' | 'period' | 'expiry', candidateId: string, label: string) => void;
  onCancelClarification?: (turn: Turn) => void;
  onSuggest: (text: string) => void;
  onConnect: () => void;
  /** A button on a chat command's note (Contacts.tsx). */
  onLocal: (id: string, m: LocalMessage, a: LocalAction) => void;
  /** Saved contacts' addresses (lowercase), so a paid address not among them can be offered for saving. */
  savedAddresses?: ReadonlySet<string>;
  onSaveContact?: (paid: PaidAddress) => void;
  /** Extras for a request waiting for approval: its network fee and whether the user's preferences ask to confirm twice. */
  approvalFor?: (turn: Turn) => Approval | null;
}) {
  const end = useRef<HTMLDivElement>(null);
  const last = turns.at(-1);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end', behavior: 'smooth' }); }, [turns.length, last?.view?.state, last?.running]);

  if (turns.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 items-center overflow-y-auto px-4 lg:px-6">
        <div className="mx-auto w-full max-w-[760px] py-10">
          <h1 className="max-w-[18ch] text-[28px] leading-[1.15] font-semibold tracking-tight text-balance sm:text-[34px]">Say what you want your wallet to do.</h1>
          <p className="mt-3 max-w-[52ch] text-[15px] text-ink-2">Each step runs on this machine and shows up in the trace. Nothing is signed until you approve one exact digest.</p>
          {session && !session.from ? (
            <div className="mt-6 flex flex-col items-start gap-3">
              <button onClick={onConnect} className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-accent px-5 text-sm font-medium text-on-accent hover:opacity-90">
                <Wallet size={18} aria-hidden /> Connect wallet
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
    <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-4 lg:px-6">
      <ol className="mx-auto flex w-full max-w-[760px] flex-col gap-6 py-6">
        {turns.map((t) => {
          if (t.local) {
            return (
              <motion.li key={t.id} {...enter}>
                <LocalNote id={t.id} message={t.local} busy={turns.some((x) => x.running)} onAct={onLocal} />
              </motion.li>
            );
          }

          const isContinuation = Boolean(t.queueContinuation || (t.view?.queue && t.view.queue.current > 1));
          const queueInfo = (() => {
            if (t.view?.queue && t.view.queue.total > 1) {
              const q = t.view.queue;
              return {
                current: q.current,
                total: q.total,
                stepText: q.currentStep?.text || t.segments.map((s) => s.text).join(''),
                recipient: q.currentStep?.recipient || '',
                amount: q.currentStep?.amount || '',
                nextRecipient: q.nextRecipient,
                steps: q.steps,
              };
            }
            if (t.queueStepInfo) {
              const info = t.queueStepInfo;
              return {
                current: info.current,
                total: info.total,
                stepText: info.text,
                recipient: info.recipient,
                amount: info.amount,
                nextRecipient: null,
                steps: [],
              };
            }
            return null;
          })();

          return (
            <li key={t.id} id={`turn-${t.id}`} className="flex scroll-mt-4 flex-col gap-3">
              {/* Only render user speech bubble if this is NOT an automated queue continuation */}
              {!isContinuation && (
                <motion.div {...enter} className="ml-auto flex max-w-[85%] flex-col gap-2 rounded-2xl rounded-br-md bg-raised px-4 py-3 text-[15px]">
                  {t.view?.state === 'BLOCKED_SECRET' || t.hashAnswer === 'no' ? (
                    <p className="text-ink-2 italic">Hidden: this message contained a secret.</p>
                  ) : (
                    <>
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
                    </>
                  )}
                </motion.div>
              )}

              {/* Transaction Queue Step Banner */}
              {queueInfo && (
                <motion.div {...enter}>
                  <QueueStepBanner
                    current={queueInfo.current}
                    total={queueInfo.total}
                    stepText={queueInfo.stepText}
                    recipient={queueInfo.recipient}
                    amount={queueInfo.amount}
                    nextRecipient={queueInfo.nextRecipient}
                    steps={queueInfo.steps}
                  />
                </motion.div>
              )}

              <motion.div {...enter} className="flex max-w-full flex-col gap-3">
                <Progress turn={t} active={t.id === selected} onClick={() => onSelect(t.id)} />
                <Reply turn={t} session={session} onAct={onAct} onAnswerHash={onAnswerHash} onAnswerFx={onAnswerFx} onAnswerClarification={onAnswerClarification} onCancelClarification={onCancelClarification} busy={turns.some((x) => x.running)} savedAddresses={savedAddresses} onSaveContact={onSaveContact} approval={approvalFor?.(t) ?? null} />
              </motion.div>
            </li>
          );
        })}
      </ol>
      <div ref={end} />
    </div>
  );
}

const SEGMENT: Record<StageStatus, string> = { idle: 'bg-line', active: 'bg-ink-2 animate-pulse', done: 'bg-ok', waiting: 'bg-warn', stopped: 'bg-bad' };

/** Eight segments, one per stage: the reply's place in the pipeline at a glance. Opens the full trace. */
function Progress({ turn, active, onClick }: { turn: Turn; active: boolean; onClick: () => void }) {
  const statuses = stageStatuses(turn.events, turn.view?.state ?? null, turn.running);
  const current = [...STAGES].reverse().find((s) => statuses[s.key] !== 'idle');
  const q = turn.view?.queue;
  const who = q?.currentStep?.recipient ? `Paying ${q.currentStep.recipient}` : '';
  return (
    <button onClick={onClick} aria-pressed={active} className="group flex min-h-11 w-full max-w-sm items-center gap-3 rounded-lg text-left" aria-label="Show this request in the trace">
      <span className="flex flex-1 gap-1" aria-hidden>
        {STAGES.map((s) => <span key={s.key} className={`h-1 flex-1 rounded-full ${SEGMENT[statuses[s.key]]}`} />)}
      </span>
      <span className={`shrink-0 text-xs ${active ? 'text-ink' : 'text-ink-3'} group-hover:text-ink`}>
        {turn.running
          ? `${current?.label ?? 'Starting'}…`
          : q
            ? `Queue ${q.current}/${q.total}${who ? `: ${who}` : ''} · ${statuses.confirm === 'waiting' ? 'Needs approval' : `${turn.events.length} steps`}`
            : statuses.confirm === 'waiting'
              ? 'Needs your approval'
              : `${turn.events.length} steps`}
      </span>
    </button>
  );
}

export function QueueStepBanner({
  current,
  total,
  stepText,
  recipient,
  amount,
  nextRecipient,
  steps,
}: {
  current: number;
  total: number;
  stepText: string;
  recipient: string;
  amount: string;
  nextRecipient?: string | null;
  steps?: QueueStepView[];
}) {
  return (
    <div className="overflow-hidden rounded-2xl border border-line bg-panel p-4 shadow-xs">
      <div className="flex items-center justify-between border-b border-line pb-3">
        <div className="flex items-center gap-2.5">
          <span className="flex size-7 items-center justify-center rounded-full bg-accent text-xs font-bold text-on-accent">
            {current}
          </span>
          <div>
            <h3 className="font-semibold text-[15px] text-ink leading-tight">
              Transaction {current} of {total}
            </h3>
            <span className="text-xs text-ink-3">Sequential Transaction Queue</span>
          </div>
        </div>
        <span className="inline-flex items-center gap-1.5 rounded-full bg-accent/15 px-3 py-1 text-xs font-medium text-accent">
          <span className="inline-flex size-1.5 rounded-full bg-accent animate-pulse" />
          Active Transaction
        </span>
      </div>

      <div className="mt-3 rounded-xl border border-line/60 bg-raised/70 p-3.5 text-sm">
        <div className="text-xs font-medium uppercase tracking-wider text-ink-3 mb-1.5">
          Part of input to be paid:
        </div>
        <div className="font-mono text-sm font-semibold text-ink break-all bg-panel/80 rounded-lg p-2.5 border border-line/40">
          {stepText}
        </div>
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-xs border-t border-line/40 pt-2 text-ink-2">
          <div className="flex items-center gap-4">
            <span>Recipient: <strong className="font-mono font-semibold text-ink">{recipient || '...'}</strong></span>
            {amount && <span>Amount: <strong className="font-mono font-semibold text-ink">{amount}</strong></span>}
          </div>
          {nextRecipient && (
            <span className="text-ink-3">
              Up next: <span className="font-mono font-medium text-ink">{nextRecipient}</span>
            </span>
          )}
        </div>
      </div>

      {steps && steps.length > 0 && (
        <div className="mt-3 flex flex-col gap-1.5 border-t border-line/50 pt-3">
          <div className="text-[11px] font-medium uppercase tracking-wider text-ink-3">
            Queue Progress
          </div>
          <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-3">
            {steps.map((s) => {
              const isDone = s.status === 'completed';
              const isActive = s.status === 'active';
              return (
                <div
                  key={s.index}
                  className={`flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs ${
                    isActive
                      ? 'border border-accent/40 bg-accent/10 font-medium text-ink'
                      : isDone
                      ? 'bg-raised/40 text-ink-3'
                      : 'border border-line/40 bg-raised/20 text-ink-3'
                  }`}
                >
                  <span
                    className={`flex size-4.5 shrink-0 items-center justify-center rounded-full text-[10px] font-bold ${
                      isDone
                        ? 'bg-ok text-white'
                        : isActive
                        ? 'bg-accent text-white'
                        : 'bg-line text-ink-3'
                    }`}
                  >
                    {isDone ? '✓' : s.index}
                  </span>
                  <span className="truncate">
                    {s.recipient} ({s.amount})
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

function Reply({ turn, session, onAct, onAnswerHash, onAnswerFx, onAnswerClarification, onCancelClarification, busy, savedAddresses, onSaveContact, approval }: {
  turn: Turn;
  session: Session | null;
  onAct: (turn: Turn, action: Action, opts?: ActOptions) => void;
  onAnswerHash: (turn: Turn, yes: boolean) => void;
  onAnswerFx: (turn: Turn, confirm: boolean) => void;
  onAnswerClarification: (turn: Turn, slot: 'recipient' | 'amount' | 'asset' | 'spender' | 'chain' | 'limit' | 'period' | 'expiry', candidateId: string, label: string) => void;
  onCancelClarification?: (turn: Turn) => void;
  busy: boolean;
  savedAddresses?: ReadonlySet<string>;
  onSaveContact?: (paid: PaidAddress) => void;
  approval?: Approval | null;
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

  const content = (() => {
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
        if (turn.clarificationAnswer) return <Note tone="neutral">Selected: {turn.clarificationAnswer}. Continuing below.</Note>;
        if (turn.clarificationCancelled) return <Note tone="neutral">Cancelled. Send a new request whenever you are ready.</Note>;
        {
          const question = v.intent?.clarification_question ?? v.verdict?.clarification_question ?? 'I could not work out what to do from that. Try saying who to pay and how much.';
          const pc = v.pending_clarification;
          return (
            <div className="space-y-3">
              <Note tone="warn">{question}</Note>
              <div className="flex flex-wrap gap-2">
                {pc?.options.map((opt) => (
                  <button
                    key={opt.candidate_id}
                    type="button"
                    disabled={busy}
                    onClick={() => onAnswerClarification(turn, pc.slot, opt.candidate_id, opt.label)}
                    className="inline-flex min-h-10 flex-col items-start justify-center rounded-xl border border-line bg-panel px-3.5 py-1.5 text-left text-sm font-medium text-ink hover:border-ink-2 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <span>{opt.label}</span>
                    {/* Document text, untrusted: shown quoted as where the value came from, never as advice. */}
                    {opt.context && <span className="max-w-md text-xs font-normal text-ink-3">The document says: &ldquo;{opt.context}&rdquo;</span>}
                  </button>
                ))}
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
        if (reason === 'USER_REJECTED') {
          return (
            <Note tone="neutral">
              Rejected. Nothing was signed.
              {turn.view?.queue && turn.view.queue.remaining > 0 ? (
                <span className="mt-1 block text-xs text-ink-3">
                  Transaction queue cancelled. The remaining {turn.view.queue.remaining} transaction(s) will not run.
                </span>
              ) : null}
            </Note>
          );
        }
        // The user's own preference stopped it (R18): say which sentence, in the user's words.
        const mine = v.verdict?.preferences?.filter((p) => p.effect === 'BLOCK') ?? [];
        if (mine.length) return <Note tone="bad" more={<MoreInfo turn={turn} />}>Stopped by your preference “{mine[0]!.text}”: {mine[0]!.plain} Nothing was signed. You can change it in Settings.</Note>;
        // A stop after policy allowed it: the policy's own reason would read as if policy refused.
        return <Note tone="bad" more={<MoreInfo turn={turn} />}>{DENIALS[reason ?? ''] ?? v.verdict?.reason ?? 'Policy refused this request. Nothing was signed.'}</Note>;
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
      case 'EXPLAINED': {
        const exp = v.explanation;
        if (!exp) {
          return <Note tone="neutral">Explain request completed. Nothing was signed.</Note>;
        }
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
              <pre className="whitespace-pre-wrap rounded-xl border border-line bg-surface-2 px-3.5 py-2.5 font-mono text-[12.5px] leading-relaxed text-ink-2">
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
        if (v.sign_request) return <Note tone="warn">Confirm the transaction in MetaMask. MetaMask shows its own screen; check it sends the same amount to the same address as above.</Note>;
        return <p className="text-[15px] text-ink-2">{turn.running ? 'Sent. Waiting for it to be mined…' : 'Handed to the wallet. No post-check for this payload kind yet.'}</p>;
      case 'POST_VERIFIED':
        if (v.permission_action === 'GRANT_PERMISSION') return <Note tone="neutral">Session permission granted and checked (K6): the delegation is inside what you approved. Turn on automatic signing in Settings to use it. You can revoke it there at any time.</Note>;
        if (v.permission_action === 'REVOKE_PERMISSION') return <Note tone="neutral">Session permission revoked: the DelegationManager now refuses it on chain. {v.tx_hash ? <TxLink hash={v.tx_hash} explorer={session?.explorer_url ?? null} /> : null}</Note>;
        return <Done view={v} explorer={session?.explorer_url ?? null} recipient={approvedRecipient(turn)} savedAddresses={savedAddresses} onSaveContact={onSaveContact} />;
      case 'FAILED':
        return <Note tone="bad" more={<MoreInfo turn={turn} />}>{failure(lastReason(turn))}{v.tx_hash ? <> <TxLink hash={v.tx_hash} explorer={session?.explorer_url ?? null} /></> : null}</Note>;
      default:
        return <p className="text-[15px] text-ink-2">{turn.running ? 'Working through the pipeline…' : `Stopped at ${v.state}.`}</p>;
    }
  })();

  return content;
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
    <div className="rounded-xl border-l-2 border-warn/40 bg-panel px-4 py-3 text-[15px]">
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
    <div className="rounded-xl border-l-2 border-warn/40 bg-panel px-4 py-3 text-[15px]">
      <p>{question}</p>
      <div className="mt-3 flex flex-wrap gap-2">
        <button disabled={disabled} onClick={() => onAnswer(true)} className="min-h-11 rounded-xl bg-accent px-4 text-sm font-medium text-on-accent hover:opacity-90 disabled:opacity-40">Confirm conversion</button>
        <button disabled={disabled} onClick={() => onAnswer(false)} className="min-h-11 rounded-xl border border-line px-4 text-sm text-ink hover:bg-raised disabled:opacity-40">Cancel</button>
      </div>
    </div>
  );
}

const TONE = { bad: 'border-bad/35 text-ink', warn: 'border-warn/40 text-ink', neutral: 'border-line text-ink' };
function Note({ tone, children, more }: { tone: keyof typeof TONE; children: ReactNode; more?: ReactNode }) {
  return (
    <div className={`rounded-xl border-l-2 bg-panel px-4 py-3 text-[15px] ${TONE[tone]}`}>
      <p>{children}</p>
      {more}
    </div>
  );
}

/** Longer explanations of the reason codes the orchestrator and wallet report, for "More info". */
const REASON_HELP: Record<string, string> = {
  REJECTED: 'MetaMask reported that you pressed Reject. No transaction was created.',
  WRONG_CHAIN: 'MetaMask was on a different network from the server. Signing was stopped so nothing could land on the wrong chain.',
  WALLET_ERROR: 'MetaMask returned an error, did not answer within 10 minutes, or a batch it sent did not land within 5 minutes. What MetaMask reported, if anything, is shown here. If its prompt is still open, reject it there.',
  UNSUPPORTED_KIND: 'This payload kind (batch or typed data) cannot be signed from this page yet.',
  SIGNATURE_MISMATCH: 'The signature did not recover to your account, so it was thrown away.',
  RECEIPT_TIMEOUT: 'No receipt within 3 minutes. The network may be busy or the fee too low (try Fast gas). Check the explorer before retrying.',
  REVERTED: 'Mined, but the contract undid it. Gas was still spent. Common causes: not enough balance, or a check in the contract failed.',
  K6_MISMATCH: 'The transaction found on chain is not the one you approved (different recipient, amount or data). Treat the wallet as suspect.',
};

/** "Click for more info" under an error: every reason the server recorded, plus the last steps from the trace. */
function MoreInfo({ turn }: { turn: Turn }) {
  const v = turn.view;
  const reason = lastReason(turn);
  const rows: Array<[string, string]> = [];
  if (turn.errorDetail) rows.push(['Error', turn.errorDetail]);
  if (turn.walletDetail) rows.push(['Wallet', turn.walletDetail]);
  if (v?.state) rows.push(['Stopped at', v.state]);
  if (reason) rows.push(['Reason code', reason]);
  if (reason && REASON_HELP[reason]) rows.push(['What it means', REASON_HELP[reason]]);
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

const DENIALS: Record<string, string> = {
  BUILDER_UNSUPPORTED: 'I understood the request, but this kind of transaction cannot be built here yet (only sending ETH or tokens, and approving or revoking a token allowance). Nothing was signed.',
  BATCH_NOT_ATOMIC: 'Several payments in one request are sent as a single transaction, all or nothing, and that needs a MetaMask smart account (turn it on in MetaMask\'s settings and reconnect). On this account, send them one at a time. Nothing was signed.',
  VERIFIER_FAILED: 'The independent check of the built transaction failed, so it was stopped. Nothing was signed.',
  POLICY_CHANGED: 'Your limits changed after this was shown (another payment used part of today\'s limit, or a setting changed), so it was stopped. Nothing was signed.',
  NO_SESSION_KEY: 'There is no session key (the signer process did not start), so no permission can be granted. Nothing was signed.',
  NOT_A_SMART_ACCOUNT: 'A session permission needs your account to be an EIP-7702 MetaMask smart account. On Sepolia, turn on Smart Account in MetaMask\'s settings and reconnect; on local Anvil, run `pnpm anvil:smart-account` and restart `pnpm app:anvil`. Nothing was signed.',
  PERMISSION_ALREADY_ACTIVE: 'A session permission for this token and recipient is already live. Revoke it in Settings, Permissions, before granting another. Nothing was signed.',
  NO_ACTIVE_PERMISSION: 'There is no live session permission to revoke.',
  PERMISSIONS_UNAVAILABLE: 'Session permissions are not set up in this app. Nothing was signed.',
  GRANT_ABOVE_LIMIT: 'That permission would let the session key move more at once than your limit for this token allows. Ask for a smaller limit, or raise your limit in Settings first. Nothing was signed.',
  GRANT_NO_LIMIT: 'You have not set a limit for this token, so no permission can be granted for it. Set one in Settings first. Nothing was signed.',
};

const FAILURES: Record<string, string> = {
  REJECTED: 'You declined in MetaMask. Nothing was sent.',
  WRONG_CHAIN: 'MetaMask is on a different network. Switch it back and try again.',
  ACCOUNT_MISMATCH: 'This request is from an account MetaMask is not connected with. Connect that account (or reconnect the wallet here) and try again. Nothing was sent.',
  WALLET_ERROR: 'MetaMask returned an error or did not answer in time. If a MetaMask prompt is still open, reject it there, or it may still send. If it does send while this page is open, it appears in History as unverified and counts toward the daily limit.',
  RECEIPT_TIMEOUT: 'Not mined within 3 minutes. It may still land, so check the explorer before retrying.',
  REVERTED: 'The transaction was mined but reverted.',
  K6_MISMATCH: 'The mined transaction does not match what you approved (K6).',
  OUTSIDE_DELEGATION: 'This payment is no longer inside your session permission (the period limit was used up, or it was revoked), so it was not signed automatically. Ask again to confirm it yourself.',
  POLICY_REFUSED: 'The session signer refused this payment, so nothing was sent.',
};
const failure = (reason: string | null) => FAILURES[reason ?? ''] ?? `The transaction did not complete (${reason ?? 'unknown reason'}).`;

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
    <div className="rounded-xl border border-line bg-panel px-4 py-3 text-[15px]">
      <p className="flex items-center gap-2 font-medium"><ShieldCheck size={18} className="text-ok" aria-hidden /> Sent and checked.</p>
      {view.queue && (
        <div className="mt-2.5 rounded-lg border border-line bg-surface-2 p-2.5 text-xs">
          <p className="font-medium text-accent">
            ✓ Transaction {view.queue.current} of {view.queue.total} completed: Paid <strong className="font-mono text-ink">{view.queue.currentStep?.recipient ?? 'recipient'}</strong> ({view.queue.currentStep?.amount ?? ''}).
          </p>
          {view.queue.remaining > 0 && view.queue.nextRecipient ? (
            <p className="mt-1 text-ink-2">
              Advancing to next in queue: <strong className="font-mono text-ink">{view.queue.nextRecipient}</strong> ({view.queue.next})…
            </p>
          ) : (
            <p className="mt-1 text-ok font-medium">
              All {view.queue.total} queued transactions have been completed and verified on-chain.
            </p>
          )}
        </div>
      )}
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
      <GasPump size={16} className="mt-0.5 shrink-0" aria-hidden />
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
 * The confirmation screen (§5.1). It shows the render model exactly as the server sent it: the approval digest binds
 * these fields, so the screen never reformats a value it did not receive.
 */
function Confirm({ turn, pending, verdict, metamask, canSign, unverifiedWallet, onAct, approval }: {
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
  const groups = digestGroups(pending.digest);
  const ready = canSign && !unverifiedWallet && (!taint || ack) && !turn.running;

  return (
    <section aria-label="Review and sign" className="overflow-hidden rounded-2xl border border-line bg-panel">
      {turn.view?.queue && (
        <div className="flex flex-col gap-1.5 border-b border-line bg-raised/70 px-5 py-3 text-xs">
          <div className="flex items-center justify-between">
            <span className="flex items-center gap-2 font-semibold text-ink">
              <span className="inline-flex size-2 rounded-full bg-accent animate-pulse" />
              Sequential Queue: Step {turn.view.queue.current} of {turn.view.queue.total}
            </span>
            <span className="rounded bg-accent/15 px-2 py-0.5 font-medium text-accent">
              Active Payment
            </span>
          </div>
          <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm pt-0.5">
            <span>
              Now Paying: <strong className="text-ink font-semibold">{turn.view.queue.currentStep?.recipient ?? '...'}</strong> ({turn.view.queue.currentStep?.amount ?? ''})
            </span>
            {turn.view.queue.nextRecipient && (
              <span className="text-xs text-ink-3">
                Up next: <span className="font-mono text-ink">{turn.view.queue.nextRecipient}</span>
              </span>
            )}
          </div>
        </div>
      )}
      <header className="flex items-baseline justify-between gap-3 border-b border-line px-5 py-3">
        <h2 className="text-[15px] font-semibold">Review before signing</h2>
        {verdict && <span className="hidden font-mono text-[11px] text-ink-3 sm:inline">{verdict.status} · {verdict.rule_ids.join(' ')}</span>}
      </header>

      <dl className="divide-y divide-line px-5">
        {rm.fields.map((f) => (
          <div key={f.key} className="grid grid-cols-[96px_minmax(0,1fr)] gap-x-4 gap-y-1 py-3 sm:grid-cols-[120px_minmax(0,1fr)_auto]">
            <dt className="text-sm text-ink-3">{fieldLabel(f.key)}</dt>
            <dd className={`min-w-0 text-sm break-all ${/^0x|^\d+$/.test(f.display) ? 'font-mono text-[13px]' : ''}`}>{f.display}</dd>
            <dd className={`col-start-2 text-xs sm:col-start-3 sm:text-right ${f.untrusted ? 'text-warn' : 'text-ink-3'}`}>{source(f)}</dd>
          </div>
        ))}
      </dl>

      <div className="flex flex-col gap-2 border-t border-line px-5 py-4 text-sm">
        {double?.map((p) => <p key={p.id} className="flex gap-2 text-warn"><Warning size={16} className="mt-0.5 shrink-0" aria-hidden />Your preference “{p.text}” asks you to confirm this twice.</p>)}
        {rm.warnings.map((w) => <p key={w} className="flex gap-2 text-warn"><Warning size={16} className="mt-0.5 shrink-0" aria-hidden />{w}</p>)}
        {rm.assertions_plain.map((a) => <p key={a} className="flex gap-2 text-ink-2"><ShieldCheck size={16} className="mt-0.5 shrink-0" aria-hidden />{a}</p>)}
        <p className="flex gap-2 text-ink-2"><ArrowSquareOut size={16} className="mt-0.5 shrink-0" aria-hidden />Public on chain: {rm.public_disclosure.join(', ')}.</p>
        <NetworkFee approval={approval} />
      </div>

      <div className="border-t border-line bg-raised/60 px-5 py-4">
        <p className="text-xs text-ink-3">Approval digest. The wallet gets exactly the payload bound to it.</p>
        <p className="mt-2 grid grid-cols-4 gap-x-3 gap-y-1 font-mono text-[13px] sm:grid-cols-8" aria-label={`Digest ${pending.digest}`}>
          {groups.map((g, i) => <span key={i} className={i === 0 ? 'rounded bg-accent px-1 text-on-accent' : 'px-1 text-ink-2'}>{g}</span>)}
        </p>
      </div>

      {taint && (
        <label className="flex min-h-11 items-start gap-3 border-t border-line px-5 py-3 text-sm">
          <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} className="mt-0.5 size-4 accent-[var(--warn)]" />
          <span>Part of this came from pasted text or a document. I checked the recipient myself.</span>
        </label>
      )}

      <footer className="flex flex-wrap items-center gap-2 border-t border-line px-5 py-3">
        {double && again ? (
          <div role="alertdialog" aria-label="Confirm again" className="flex w-full flex-col gap-2 rounded-xl border border-warn/40 px-4 py-3">
            <p className="text-sm">You asked: “{double[0]!.text}”. Sign this one?</p>
            <div className="flex flex-wrap gap-2">
              <button onClick={() => onAct(turn, 'confirm', { taint_ack: ack })} disabled={!ready} autoFocus className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-accent px-4 text-sm font-medium text-on-accent hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40">
                Yes, sign <span className="font-mono">{groups[0]}</span>
              </button>
              <button onClick={() => setAgain(false)} className="min-h-11 rounded-xl border border-line px-4 text-sm text-ink hover:bg-raised">Not yet</button>
            </div>
          </div>
        ) : (
          <button onClick={() => (double ? setAgain(true) : onAct(turn, 'confirm', { taint_ack: ack }))} disabled={!ready} className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-accent px-4 text-sm font-medium text-on-accent hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40">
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
            {unverifiedWallet} can connect, but signing is only verified with MetaMask in this build. Connect MetaMask to sign this request. The checks above are the same whichever wallet you use.
          </p>
        )}
        {metamask && canSign && !unverifiedWallet && <p className="w-full text-xs text-ink-3">MetaMask cannot check this digest itself. After the transaction is mined, K6 checks it matches what you approved.</p>}
      </footer>
    </section>
  );
}

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
