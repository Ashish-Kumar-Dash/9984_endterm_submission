import { ArrowClockwise, ArrowSquareOut, Bell, BellRinging, Check, PencilSimple, Plus, Trash, Warning } from '@phosphor-icons/react';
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

interface ReminderDraft {
  recipient: string;
  recipientPasted: boolean;
  amount: string;
  token: string;
  date: string;
  time: string;
}

interface EditDraft extends ReminderDraft {
  reminderId: string;
  initialDate: string;
  initialTime: string;
  noteFallback: string;
}

const EMPTY_DRAFT: ReminderDraft = {
  recipient: '',
  recipientPasted: false,
  amount: '',
  token: 'ETH',
  date: '',
  time: '',
};

function formatDateTimeParts(dueAt: string, timeZone?: string): { date: string; time: string } {
  const d = new Date(dueAt);
  if (Number.isNaN(d.getTime())) return { date: '', time: '' };
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZone || undefined,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(d);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
    const hour = get('hour') === '24' ? '00' : get('hour');
    const date = `${get('year')}-${get('month')}-${get('day')}`;
    const time = `${hour}:${get('minute')}`;
    if (/^\d{4}-\d{2}-\d{2}$/.test(date) && /^\d{2}:\d{2}$/.test(time)) return { date, time };
  } catch { /* fall back to browser local parts */ }
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    time: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
  };
}

function draftFromReminder(r: ReminderItem): EditDraft {
  const rawText = r.segments.map((s) => s.text).join('');
  const recipient = r.counterparty?.kind === 'ADDRESS'
    ? (r.counterparty.address ?? r.counterparty.label)
    : (r.counterparty?.label ?? '');
  const textNoHex = rawText.replace(/\b0x[a-fA-F0-9]+\b/g, ' ');
  const tokMatch = /(?:^|\b)(\d+(?:[.,]\d+)?)\s*(ETH|USDC|USDT|DAI|WETH|WBTC|LINK|UNI)\b/i.exec(textNoHex);
  const numMatch = r.has_amount ? /(?:^|\b)(\d+(?:[.,]\d+)?)\b/.exec(textNoHex) : null;
  const amount = tokMatch?.[1] ?? numMatch?.[1] ?? '';
  const token = tokMatch?.[2] ? tokMatch[2].toUpperCase() : 'ETH';
  const { date, time } = formatDateTimeParts(r.due_at, r.timezone);
  return {
    reminderId: r.reminder_id,
    recipient,
    recipientPasted: Boolean(r.counterparty?.pasted),
    amount,
    token,
    date,
    time,
    initialDate: date,
    initialTime: time,
    noteFallback: !recipient && !amount ? rawText.trim() : '',
  };
}

function reminderFormErrorText(err: unknown): string {
  const code = err instanceof ApiError ? err.code : null;
  if (code === 'blocked_secret') return 'Blocked: secret material detected. Nothing was saved.';
  if (code === 'due_at_in_past') return 'That date and time is already in the past.';
  if (code === 'missing_payment_context') return 'Enter at least a payee or an amount.';
  return 'Could not save reminder.';
}

function ReminderForm({
  draft,
  onChange,
  onSubmit,
  onCancel,
  saving,
  error,
  submitLabel,
}: {
  draft: ReminderDraft;
  onChange: (next: ReminderDraft) => void;
  onSubmit: (e: FormEvent) => void;
  onCancel: () => void;
  saving: boolean;
  error: string | null;
  submitLabel: string;
}) {
  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-2.5 rounded-2xl border border-line bg-panel p-3.5 text-sm shadow-card">
      <label className="flex flex-col gap-1">
        <span className="text-xs font-medium text-ink-2">Payee (contact name, 0x address, or ENS)</span>
        <input
          list="acl-reminder-contacts"
          value={draft.recipient}
          onPaste={() => onChange({ ...draft, recipientPasted: true })}
          onChange={(e) => onChange({
            ...draft,
            recipient: e.target.value,
            ...(e.target.value ? {} : { recipientPasted: false }),
          })}
          placeholder="Alice or 0x..."
          className="rounded-lg border border-line bg-bg px-2.5 py-1.5 text-sm text-ink outline-none focus:border-accent"
        />
      </label>
      <div className="grid grid-cols-[minmax(0,1fr)_90px] gap-2">
        <label className="flex flex-col gap-1">
          <span className="text-xs font-medium text-ink-2">Amount (optional)</span>
          <input
            value={draft.amount}
            onChange={(e) => onChange({ ...draft, amount: e.target.value })}
            placeholder="Ask when due"
            className="rounded-lg border border-line bg-bg px-2.5 py-1.5 text-sm text-ink outline-none focus:border-accent"
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs font-medium text-ink-2">Token</span>
          <select
            value={draft.token}
            onChange={(e) => onChange({ ...draft, token: e.target.value })}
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
            value={draft.date}
            onChange={(e) => onChange({ ...draft, date: e.target.value })}
            className="rounded-lg border border-line bg-bg px-2 py-1.5 text-sm text-ink outline-none focus:border-accent"
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs font-medium text-ink-2">Time (default 00:00 AM)</span>
          <input
            type="time"
            value={draft.time}
            onChange={(e) => onChange({ ...draft, time: e.target.value })}
            className="rounded-lg border border-line bg-bg px-2 py-1.5 text-sm text-ink outline-none focus:border-accent"
          />
        </label>
      </div>
      {error && <p className="text-xs text-bad">{error}</p>}
      <div className="flex justify-end gap-2 pt-1">
        <button type="button" onClick={onCancel} className="min-h-9 rounded-lg border border-line px-3 text-xs text-ink hover:bg-raised">Cancel</button>
        <button type="submit" disabled={saving} className="min-h-9 rounded-lg bg-accent px-3.5 text-xs font-medium text-on-accent hover:opacity-90 disabled:opacity-40">
          {saving ? 'Saving…' : submitLabel}
        </button>
      </div>
    </form>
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
  const [newDraft, setNewDraft] = useState<ReminderDraft>(EMPTY_DRAFT);
  const [formErr, setFormErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [editing, setEditing] = useState<EditDraft | null>(null);
  const [editErr, setEditErr] = useState<string | null>(null);
  const [editSaving, setEditSaving] = useState(false);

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
    if (!newDraft.date && !newDraft.time) {
      setFormErr('Pick a date or time (date without time defaults to 00:00 AM; time only schedules today or tomorrow).');
      return;
    }
    setSaving(true);
    setFormErr(null);
    try {
      await client.createReminder({
        ...(newDraft.recipient.trim() ? { recipient: newDraft.recipient.trim(), recipient_pasted: newDraft.recipientPasted } : {}),
        ...(newDraft.amount.trim() ? { amount: newDraft.amount.trim(), token: newDraft.token } : {}),
        ...(newDraft.date ? { date: newDraft.date } : {}),
        ...(newDraft.time ? { time: newDraft.time } : {}),
      });
      setNewDraft(EMPTY_DRAFT);
      setShowNew(false);
      await refresh();
    } catch (err) {
      setFormErr(reminderFormErrorText(err));
    } finally {
      setSaving(false);
    }
  };

  const startEdit = (r: ReminderItem) => {
    setShowNew(false);
    setEditErr(null);
    setEditing(draftFromReminder(r));
  };

  const saveEdit = async (e: FormEvent) => {
    e.preventDefault();
    if (!client || !editing) return;
    const scheduleChanged = editing.date !== editing.initialDate || editing.time !== editing.initialTime;
    if (scheduleChanged && !editing.date && !editing.time) {
      setEditErr('Pick a date or time.');
      return;
    }
    setEditSaving(true);
    setEditErr(null);
    try {
      const recip = editing.recipient.trim();
      const amt = editing.amount.trim();
      await client.updateReminder({
        reminder_id: editing.reminderId,
        ...(recip ? { recipient: recip, recipient_pasted: editing.recipientPasted } : {}),
        ...(amt ? { amount: amt, token: editing.token } : {}),
        ...(!recip && !amt && editing.noteFallback ? { note: editing.noteFallback } : {}),
        ...(scheduleChanged ? { ...(editing.date ? { date: editing.date } : {}), ...(editing.time ? { time: editing.time } : {}) } : {}),
      });
      setEditing(null);
      await refresh();
    } catch (err) {
      setEditErr(reminderFormErrorText(err));
    } finally {
      setEditSaving(false);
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
    if (editing?.reminderId === r.reminder_id) setEditing(null);
    await refresh();
  };

  const dueItems = reminders.filter((r) => r.is_due);
  const upcoming = reminders.filter((r) => !r.is_due && (r.status === 'PENDING' || r.status === 'SNOOZED' || r.status === 'TRIGGERED'));
  const closed = reminders.filter((r) => r.status === 'PAID' || r.status === 'DISMISSED');

  return (
    <div className="flex flex-col gap-4">
      <datalist id="acl-reminder-contacts">
        {contacts.map((c) => <option key={c.contact_id} value={c.label} />)}
      </datalist>

      {dueItems.length > 0 && (
        <ReminderSection
          title={`Due now (${dueItems.length})`}
          items={dueItems}
          highlightDue
          busy={busy}
          explorer={explorer}
          editing={editing}
          editErr={editErr}
          editSaving={editSaving}
          onPay={onPay}
          onSnooze={snooze}
          onEdit={startEdit}
          onEditChange={(next) => editing && setEditing({ ...editing, ...next })}
          onSaveEdit={saveEdit}
          onCancelEdit={() => { setEditing(null); setEditErr(null); }}
          onDismiss={dismiss}
        />
      )}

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
          onClick={() => { setShowNew((s) => !s); setEditing(null); setFormErr(null); }}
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
        <ReminderForm
          draft={newDraft}
          onChange={setNewDraft}
          onSubmit={(e) => void create(e)}
          onCancel={() => setShowNew(false)}
          saving={saving}
          error={formErr}
          submitLabel="Save reminder"
        />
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
          {upcoming.length > 0 && (
            <ReminderSection
              title={`Upcoming (${upcoming.length})`}
              items={upcoming}
              busy={busy}
              explorer={explorer}
              editing={editing}
              editErr={editErr}
              editSaving={editSaving}
              onPay={onPay}
              onSnooze={snooze}
              onEdit={startEdit}
              onEditChange={(next) => editing && setEditing({ ...editing, ...next })}
              onSaveEdit={saveEdit}
              onCancelEdit={() => { setEditing(null); setEditErr(null); }}
              onDismiss={dismiss}
            />
          )}
          {closed.length > 0 && (
            <ReminderSection
              title={`Past (${closed.length})`}
              items={closed}
              busy={busy}
              explorer={explorer}
              editing={editing}
              editErr={editErr}
              editSaving={editSaving}
              onPay={onPay}
              onSnooze={snooze}
              onEdit={startEdit}
              onEditChange={(next) => editing && setEditing({ ...editing, ...next })}
              onSaveEdit={saveEdit}
              onCancelEdit={() => { setEditing(null); setEditErr(null); }}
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
  highlightDue = false,
  busy,
  explorer,
  editing,
  editErr,
  editSaving,
  onPay,
  onSnooze,
  onEdit,
  onEditChange,
  onSaveEdit,
  onCancelEdit,
  onDismiss,
}: {
  title: string;
  items: ReminderItem[];
  highlightDue?: boolean;
  busy: boolean;
  explorer: string | null;
  editing: EditDraft | null;
  editErr: string | null;
  editSaving: boolean;
  onPay: (r: ReminderItem) => void;
  onSnooze: (r: ReminderItem, opts: { minutes?: number; date?: string; time?: string }) => void;
  onEdit: (r: ReminderItem) => void;
  onEditChange: (next: ReminderDraft) => void;
  onSaveEdit: (e: FormEvent) => void;
  onCancelEdit: () => void;
  onDismiss: (r: ReminderItem) => void;
}) {
  return (
    <section aria-label={highlightDue ? 'Due payment reminders' : title}>
      <h3 className={`mb-2 flex items-center gap-1.5 text-xs font-semibold tracking-wide uppercase ${highlightDue ? 'text-warn' : 'text-ink-3'}`}>
        {highlightDue && <BellRinging size={14} weight="bold" aria-hidden />}
        {title}
      </h3>
      <ul className={`divide-y overflow-hidden rounded-2xl border shadow-card ${highlightDue ? 'divide-warn/25 border-warn/45 bg-warn/8' : 'divide-line border-line bg-panel'}`}>
        {items.map((r) => {
          const active = r.status === 'PENDING' || r.status === 'SNOOZED' || r.status === 'TRIGGERED';
          const isEditing = editing?.reminderId === r.reminder_id;
          return (
            <li key={r.reminder_id} className="flex flex-col gap-1.5 px-3.5 py-3">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-ink">{r.summary}</p>
                  <p className="text-xs text-ink-3">{highlightDue ? `${overdueText(r.due_at)} · ${r.due_display}` : r.due_display}</p>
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
              {active && isEditing && editing && (
                <div className="mt-1">
                  <ReminderForm
                    draft={editing}
                    onChange={onEditChange}
                    onSubmit={(e) => void onSaveEdit(e)}
                    onCancel={onCancelEdit}
                    saving={editSaving}
                    error={editErr}
                    submitLabel="Save changes"
                  />
                </div>
              )}
              {active && !isEditing && (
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
                    onClick={() => onEdit(r)}
                    className="inline-flex min-h-8 items-center gap-1 rounded-lg border border-line px-2 text-xs text-ink hover:bg-raised disabled:opacity-40"
                  >
                    <PencilSimple size={13} aria-hidden /> Edit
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
