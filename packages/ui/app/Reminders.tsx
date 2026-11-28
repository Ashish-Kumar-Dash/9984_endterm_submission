import { ArrowClockwise, ArrowSquareOut, Bell, BellRinging, Check, Clock, Plus, Trash, Warning, X } from '@phosphor-icons/react';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { ApiError, type ReminderItem, type RemindersResponse } from './api.ts';
import type { Contact } from './contacts-api.ts';

type ClientApi = ReturnType<typeof import('./api.ts').api>;

const TOKENS = ['ETH', 'USDC', 'USDT', 'DAI', 'WETH', 'WBTC', 'LINK', 'UNI'] as const;

export function useReminders(client: ClientApi | null, scopeKey: string | null) {
  const [data, setData] = useState<RemindersResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const notifiedIds = useRef(new Set<string>());

  const refresh = useCallback(async () => {
    if (!client || !scopeKey) {
      setData(null);
      return;
    }
    try {
      const res = await client.reminders();
      setData(res);
      setError(null);
      setNowTick(Date.now());
    } catch {
      setError('Could not load reminders from the local server.');
    }
  }, [client, scopeKey]);

  // Fetch on login/network change and when the tab regains focus.
  useEffect(() => {
    void refresh();
    if (!client || !scopeKey) return;
    const onFocus = () => void refresh();
    const onVis = () => { if (document.visibilityState === 'visible') void refresh(); };
    addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [client, scopeKey, refresh]);

  // Periodic tick + exact timer for the soonest upcoming reminder while the tab remains open.
  useEffect(() => {
    if (!client || !scopeKey) return;
    const interval = setInterval(() => {
      setNowTick(Date.now());
      void refresh();
    }, 30_000);

    const nextDue = (data?.reminders ?? [])
      .filter((r) => (r.status === 'PENDING' || r.status === 'SNOOZED') && new Date(r.due_at).getTime() > Date.now())
      .map((r) => new Date(r.due_at).getTime())
      .sort((a, b) => a - b)[0];

    let exactTimer: ReturnType<typeof setTimeout> | undefined;
    if (nextDue !== undefined) {
      const delay = Math.min(Math.max(250, nextDue - Date.now() + 200), 24 * 60 * 60 * 1000);
      exactTimer = setTimeout(() => {
        setNowTick(Date.now());
        void refresh();
      }, delay);
    }
    return () => {
      clearInterval(interval);
      if (exactTimer) clearTimeout(exactTimer);
    };
  }, [client, scopeKey, data?.reminders, refresh]);

  const reminders = useMemo(() => {
    const raw = data?.reminders ?? [];
    return raw.map((r) => {
      const isDue = (r.status === 'PENDING' || r.status === 'SNOOZED' || r.status === 'TRIGGERED')
        && new Date(r.due_at).getTime() <= nowTick;
      return { ...r, is_due: isDue };
    });
  }, [data?.reminders, nowTick]);

  const due = useMemo(() => reminders.filter((r) => r.is_due), [reminders]);

  // Opt-in local browser Notification when already granted by the user (zero remote calls).
  useEffect(() => {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    for (const r of due) {
      if (notifiedIds.current.has(r.reminder_id)) continue;
      notifiedIds.current.add(r.reminder_id);
      try {
        new Notification('Payment reminder due', {
          body: `${r.summary} (${r.due_display})`,
          tag: `acl-reminder-${r.reminder_id}`,
        });
      } catch { /* browser blocked notification constructor */ }
    }
  }, [due]);

  return {
    reminders,
    due,
    dueCount: due.length,
    loaded: data !== null,
    error,
    refresh,
  };
}

function overdueText(dueAt: string): string {
  const diffMs = Date.now() - new Date(dueAt).getTime();
  if (diffMs < 60_000) return 'Due now';
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return `Due ${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `Overdue by ${hrs}h`;
  const days = Math.floor(hrs / 24);
  return `Overdue by ${days}d`;
}

function nextMidnightIso(): { date: string; time: string } {
  const now = new Date();
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const y = tomorrow.getFullYear();
  const m = String(tomorrow.getMonth() + 1).padStart(2, '0');
  const d = String(tomorrow.getDate()).padStart(2, '0');
  return { date: `${y}-${m}-${d}`, time: '00:00' };
}

export function DueReminderBanner({ due, busy, onPay, onSnooze, onDismiss, onOpenAll }: {
  due: ReminderItem[];
  busy: boolean;
  onPay: (r: ReminderItem) => void;
  onSnooze: (r: ReminderItem, opts: { minutes?: number; date?: string; time?: string }) => void;
  onDismiss: (r: ReminderItem) => void;
  onOpenAll: () => void;
}) {
  if (due.length === 0) return null;
  const first = due[0]!;
  return (
    <section aria-label="Due payment reminders" className="mx-auto w-full max-w-[760px] px-4 pt-3 lg:px-6">
      <div className="rounded-2xl border border-warn/45 bg-warn/8 p-3.5 shadow-card">
        <div className="flex flex-wrap items-start gap-3">
          <span className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-xl bg-warn/15 text-warn">
            <BellRinging size={18} weight="bold" aria-hidden />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold tracking-wide text-warn uppercase">{overdueText(first.due_at)}</span>
              <span className="text-xs text-ink-3">· {first.due_display}</span>
              {due.length > 1 && (
                <button type="button" onClick={onOpenAll} className="rounded-md bg-panel/80 px-2 py-0.5 text-xs font-medium text-ink underline decoration-line underline-offset-2 hover:bg-raised">
                  +{due.length - 1} more due
                </button>
              )}
            </div>
            <p className="mt-1 text-[15px] font-medium text-ink">{first.summary}</p>
            {!first.has_amount && (
              <p className="mt-0.5 text-xs text-ink-2">No amount set — click Pay now to enter the amount and review before signing.</p>
            )}
            {first.contact_warning && (
              <p className="mt-1 flex items-center gap-1.5 text-xs text-warn">
                <Warning size={14} aria-hidden /> {first.contact_warning}
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={busy}
              onClick={() => onPay(first)}
              className="inline-flex min-h-9 items-center gap-1.5 rounded-xl bg-accent px-3.5 text-xs font-medium text-on-accent hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
            >
              Pay now
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => onSnooze(first, { minutes: 60 })}
              className="inline-flex min-h-9 items-center gap-1 rounded-xl border border-line bg-panel px-2.5 text-xs text-ink hover:bg-raised disabled:opacity-40"
              title="Snooze for 1 hour"
            >
              <Clock size={13} aria-hidden /> 1h
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => onSnooze(first, nextMidnightIso())}
              className="inline-flex min-h-9 items-center gap-1 rounded-xl border border-line bg-panel px-2.5 text-xs text-ink hover:bg-raised disabled:opacity-40"
              title="Snooze until tomorrow 00:00 AM"
            >
              Tomorrow
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => onDismiss(first)}
              className="grid size-9 place-items-center rounded-xl text-ink-3 hover:bg-raised hover:text-ink disabled:opacity-40"
              aria-label="Dismiss reminder"
              title="Dismiss reminder"
            >
              <X size={15} />
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}

export function RemindersTab({
  client,
  state,
  contacts,
  busy,
  connected,
  explorer,
  onPay,
}: {
  client: ClientApi | null;
  state: ReturnType<typeof useReminders>;
  contacts: readonly Contact[];
  busy: boolean;
  connected: boolean;
  explorer: string | null;
  onPay: (r: ReminderItem) => void;
}) {
  const { reminders, error, refresh } = state;
  const [showNew, setShowNew] = useState(false);
  const [recipient, setRecipient] = useState('');
  const [recipientPasted, setRecipientPasted] = useState(false);
  const [amount, setAmount] = useState('');
  const [token, setToken] = useState('ETH');
  const [date, setDate] = useState('');
  const [time, setTime] = useState('');
  const [formErr, setFormErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [notifState, setNotifState] = useState<NotificationPermission | 'unsupported'>(() =>
    typeof Notification === 'undefined' ? 'unsupported' : Notification.permission,
  );

  const askNotifications = async () => {
    if (typeof Notification === 'undefined') return;
    const perm = await Notification.requestPermission().catch(() => Notification.permission);
    setNotifState(perm);
  };

  const create = async (e: FormEvent) => {
    e.preventDefault();
    if (!client) return;
    if (!date && !time) {
      setFormErr('Pick a date or time (date without time defaults to 00:00 AM; time only schedules today or tomorrow).');
      return;
    }
    setSaving(true);
    setFormErr(null);
    try {
      await client.createReminder({
        ...(recipient.trim() ? { recipient: recipient.trim(), recipient_pasted: recipientPasted } : {}),
        ...(amount.trim() ? { amount: amount.trim(), token } : {}),
        ...(date ? { date } : {}),
        ...(time ? { time } : {}),
      });
      setRecipient('');
      setRecipientPasted(false);
      setAmount('');
      setDate('');
      setTime('');
      setShowNew(false);
      await refresh();
    } catch (err) {
      const code = err instanceof ApiError ? err.code : null;
      setFormErr(
        code === 'blocked_secret'
          ? 'Blocked: secret material detected. Nothing was saved.'
          : code === 'due_at_in_past'
            ? 'That date and time is already in the past.'
            : code === 'missing_payment_context'
              ? 'Enter at least a payee or an amount.'
              : 'Could not save reminder.',
      );
    } finally {
      setSaving(false);
    }
  };

  const snooze = async (r: ReminderItem, opts: { minutes?: number; date?: string; time?: string }) => {
    if (!client) return;
    await client.snoozeReminder(r.reminder_id, opts).catch(() => undefined);
    await refresh();
  };

  const dismiss = async (r: ReminderItem) => {
    if (!client) return;
    await client.dismissReminder(r.reminder_id).catch(() => undefined);
    await refresh();
  };

  const dueItems = reminders.filter((r) => r.is_due);
  const upcoming = reminders.filter((r) => !r.is_due && (r.status === 'PENDING' || r.status === 'SNOOZED' || r.status === 'TRIGGERED'));
  const closed = reminders.filter((r) => r.status === 'PAID' || r.status === 'DISMISSED');

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-start gap-2">
        <p className="flex-1 text-xs text-ink-3">
          Say <span className="font-mono">“remind me to pay 0.05 ETH to Alice tomorrow”</span> or{' '}
          <span className="font-mono">“remind me to pay to Alice tomorrow”</span> in chat. Nothing signs automatically — you review and sign when due.
        </p>
        <button onClick={() => void refresh()} className="grid size-9 shrink-0 place-items-center rounded-md text-ink-2 hover:bg-raised hover:text-ink" aria-label="Refresh reminders" title="Refresh">
          <ArrowClockwise size={16} />
        </button>
      </div>

      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={!connected}
          onClick={() => { setShowNew((s) => !s); setFormErr(null); }}
          className="lift-flat inline-flex min-h-9 flex-1 items-center justify-center gap-1.5 rounded-xl border border-line bg-panel px-3 text-sm font-medium text-ink shadow-card hover:bg-raised disabled:opacity-40"
        >
          <Plus size={15} aria-hidden /> {showNew ? 'Hide form' : 'New reminder'}
        </button>
        {notifState === 'default' && (
          <button
            type="button"
            onClick={() => void askNotifications()}
            className="inline-flex min-h-9 items-center gap-1.5 rounded-xl border border-line bg-panel px-3 text-xs text-ink-2 hover:bg-raised hover:text-ink"
            title="Show local browser notifications when reminders come due while this tab is open"
          >
            <Bell size={14} aria-hidden /> Desktop alerts
          </button>
        )}
      </div>

      {showNew && (
        <form onSubmit={(e) => void create(e)} className="flex flex-col gap-2.5 rounded-2xl border border-line bg-panel p-3.5 text-sm shadow-card">
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-ink-2">Payee (contact name, 0x address, or ENS)</span>
            <input
              list="acl-reminder-contacts"
              value={recipient}
              onPaste={() => setRecipientPasted(true)}
              onChange={(e) => {
                setRecipient(e.target.value);
                if (!e.target.value) setRecipientPasted(false);
              }}
              placeholder="Alice or 0x..."
              className="rounded-lg border border-line bg-bg px-2.5 py-1.5 text-sm text-ink outline-none focus:border-accent"
            />
            <datalist id="acl-reminder-contacts">
              {contacts.map((c) => <option key={c.contact_id} value={c.label} />)}
            </datalist>
          </label>
          <div className="grid grid-cols-[minmax(0,1fr)_90px] gap-2">
            <label className="flex flex-col gap-1">
              <span className="text-xs font-medium text-ink-2">Amount (optional)</span>
              <input
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                placeholder="Ask when due"
                className="rounded-lg border border-line bg-bg px-2.5 py-1.5 text-sm text-ink outline-none focus:border-accent"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-xs font-medium text-ink-2">Token</span>
              <select
                value={token}
                onChange={(e) => setToken(e.target.value)}
                className="rounded-lg border border-line bg-bg px-2 py-1.5 text-sm text-ink outline-none focus:border-accent"
              >
                {TOKENS.map((t) => <option key={t} value={t}>{t}</option>)}
              </select>
            </label>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <label className="flex flex-col gap-1">
              <span className="text-xs font-medium text-ink-2">Date (optional if time set)</span>
              <input
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
                className="rounded-lg border border-line bg-bg px-2 py-1.5 text-sm text-ink outline-none focus:border-accent"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-xs font-medium text-ink-2">Time (default 00:00 AM)</span>
              <input
                type="time"
                value={time}
                onChange={(e) => setTime(e.target.value)}
                className="rounded-lg border border-line bg-bg px-2 py-1.5 text-sm text-ink outline-none focus:border-accent"
              />
            </label>
          </div>
          {formErr && <p className="text-xs text-bad">{formErr}</p>}
          <div className="flex justify-end gap-2 pt-1">
            <button type="button" onClick={() => setShowNew(false)} className="min-h-9 rounded-lg border border-line px-3 text-xs text-ink hover:bg-raised">Cancel</button>
            <button type="submit" disabled={saving} className="min-h-9 rounded-lg bg-accent px-3.5 text-xs font-medium text-on-accent hover:opacity-90 disabled:opacity-40">
              {saving ? 'Saving…' : 'Save reminder'}
            </button>
          </div>
        </form>
      )}

      {error && <p role="status" className="text-sm text-warn">{error}</p>}
      {!connected ? (
        <p className="rounded-xl border border-dashed border-line px-4 py-6 text-center text-sm text-ink-3">Connect your wallet to see your reminders.</p>
      ) : reminders.length === 0 ? (
        <p className="rounded-xl border border-dashed border-line px-4 py-6 text-center text-sm text-ink-3">
          <Bell size={20} className="mx-auto mb-2" aria-hidden />
          No payment reminders yet.
        </p>
      ) : (
        <div className="flex flex-col gap-4">
          {dueItems.length > 0 && (
            <ReminderSection
              title={`Due now (${dueItems.length})`}
              items={dueItems}
              busy={busy}
              explorer={explorer}
              onPay={onPay}
              onSnooze={snooze}
              onDismiss={dismiss}
            />
          )}
          {upcoming.length > 0 && (
            <ReminderSection
              title={`Upcoming (${upcoming.length})`}
              items={upcoming}
              busy={busy}
              explorer={explorer}
              onPay={onPay}
              onSnooze={snooze}
              onDismiss={dismiss}
            />
          )}
          {closed.length > 0 && (
            <ReminderSection
              title={`Past (${closed.length})`}
              items={closed}
              busy={busy}
              explorer={explorer}
              onPay={onPay}
              onSnooze={snooze}
              onDismiss={dismiss}
            />
          )}
        </div>
      )}
    </div>
  );
}

function ReminderSection({
  title,
  items,
  busy,
  explorer,
  onPay,
  onSnooze,
  onDismiss,
}: {
  title: string;
  items: ReminderItem[];
  busy: boolean;
  explorer: string | null;
  onPay: (r: ReminderItem) => void;
  onSnooze: (r: ReminderItem, opts: { minutes?: number; date?: string; time?: string }) => void;
  onDismiss: (r: ReminderItem) => void;
}) {
  return (
    <section>
      <h3 className="mb-2 text-xs font-semibold tracking-wide text-ink-3 uppercase">{title}</h3>
      <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-panel shadow-card">
        {items.map((r) => {
          const active = r.status === 'PENDING' || r.status === 'SNOOZED' || r.status === 'TRIGGERED';
          return (
            <li key={r.reminder_id} className="flex flex-col gap-1.5 px-3.5 py-3">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-ink">{r.summary}</p>
                  <p className="text-xs text-ink-3">{r.due_display}</p>
                </div>
                <span className={`shrink-0 rounded-md border px-1.5 py-0.5 text-[11px] font-medium ${
                  r.status === 'PAID'
                    ? 'border-ok/50 text-ok'
                    : r.is_due
                      ? 'border-warn/50 text-warn'
                      : 'border-line text-ink-2'
                }`}>
                  {r.status === 'PAID' ? 'Paid' : r.status === 'DISMISSED' ? 'Dismissed' : r.is_due ? 'Due' : r.status === 'SNOOZED' ? 'Snoozed' : 'Scheduled'}
                </span>
              </div>
              {!r.has_amount && active && (
                <p className="text-xs text-ink-3">Amount asks when you click Pay.</p>
              )}
              {r.contact_warning && active && (
                <p className="flex items-center gap-1 text-xs text-warn"><Warning size={13} aria-hidden /> {r.contact_warning}</p>
              )}
              {r.status === 'PAID' && r.paid_tx_hash && (
                <p className="text-xs text-ok">
                  <Check size={12} className="mr-1 inline" aria-hidden />
                  {explorer ? (
                    <a href={`${explorer}/tx/${r.paid_tx_hash}`} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 font-mono underline decoration-line underline-offset-2 hover:text-ink">
                      {r.paid_tx_hash.slice(0, 8)}…{r.paid_tx_hash.slice(-6)} <ArrowSquareOut size={11} aria-hidden />
                    </a>
                  ) : (
                    <span className="font-mono">{r.paid_tx_hash.slice(0, 10)}…</span>
                  )}
                </p>
              )}
              {active && (
                <div className="mt-1 flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onPay(r)}
                    className="inline-flex min-h-8 items-center rounded-lg bg-accent px-2.5 text-xs font-medium text-on-accent hover:opacity-90 disabled:opacity-40"
                  >
                    {r.is_due ? 'Pay now' : 'Pay early'}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onSnooze(r, { minutes: 60 })}
                    className="inline-flex min-h-8 items-center rounded-lg border border-line px-2 text-xs text-ink hover:bg-raised disabled:opacity-40"
                  >
                    +1h
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onSnooze(r, nextMidnightIso())}
                    className="inline-flex min-h-8 items-center rounded-lg border border-line px-2 text-xs text-ink hover:bg-raised disabled:opacity-40"
                  >
                    Tomorrow
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void onDismiss(r)}
                    className="ml-auto grid size-8 place-items-center rounded-lg text-ink-3 hover:bg-raised hover:text-ink disabled:opacity-40"
                    aria-label="Dismiss reminder"
                    title="Dismiss reminder"
                  >
                    <Trash size={14} />
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
