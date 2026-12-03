import { AddressBook, Check, ClipboardText, Keyboard, PencilSimple, Trash, UserPlus, Warning, X } from '@phosphor-icons/react';
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent, type ReactNode } from 'react';
import type { PaidAddress } from './Chat.tsx';
import { MiniChain } from './Loader.tsx';
import { NAME_MAX, nameProblem } from '../src/contact-name.ts';
import { HELP, parseCommand, REFUSALS, type CommandSegment } from './commands.ts';
import { ContactError, type Contact, type ContactsState, type Provenance, type SavePreview } from './contacts-api.ts';

/* ---------------------------------------------------------------------------------------------------------------- */
/* Shared bits                                                                                                       */
/* ---------------------------------------------------------------------------------------------------------------- */

const PROVENANCE: Record<Provenance, { label: string; title: string; icon: ReactNode; tone: string }> = {
  ADDRESS_BOOK: {
    label: 'Saved by you',
    title: 'You saved this contact yourself (typed, or pasted and checked when you saved it).',
    icon: <Keyboard size={12} aria-hidden />,
    tone: 'border-line text-ink-2',
  },
  ADDRESS_BOOK_FROM_EXTERNAL: {
    label: 'Pasted',
    title: 'Saved from a paste before 2026-12-03, so it may have come from a message or a document. Payments to it ask you to check it again. Delete it and save it again to clear this.',
    icon: <ClipboardText size={12} aria-hidden />,
    tone: 'border-warn/50 text-warn',
  },
};

export function ProvenanceBadge({ provenance }: { provenance: Provenance }) {
  const p = PROVENANCE[provenance];
  return (
    <span title={p.title} className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-medium ${p.tone}`}>
      {p.icon}
      {p.label}
    </span>
  );
}

/** The checksummed address in groups of four, the first group highlighted, as on the confirmation screen. */
function Grouped({ groups }: { groups: string[] }) {
  return (
    <p className="flex flex-wrap gap-x-2 gap-y-1 font-mono text-[13px]" aria-label={`Address ${groups.join('')}`}>
      {groups.map((g, i) => <span key={i} className={i === 1 ? 'rounded bg-accent px-1 text-on-accent' : 'px-0.5 text-ink'}>{g}</span>)}
    </p>
  );
}

const groupsOf = (address: string) => ['0x', ...(address.slice(2).match(/.{4}/g) ?? [])];

function Warnings({ warnings }: { warnings: SavePreview['warnings'] }) {
  if (!warnings.length) return null;
  return (
    <ul className="flex flex-col gap-1.5">
      {warnings.map((w) => (
        <li key={w.code} className="flex gap-2 text-sm text-warn">
          <Warning size={16} className="mt-0.5 shrink-0" aria-hidden />
          <span>{w.message}</span>
        </li>
      ))}
    </ul>
  );
}

/** The name rule checked in the page, so a bad name is explained before anything is sent; the server checks again. */
const nameError = (name: string) => nameProblem(name.trim())?.message ?? null;
const errorText = (e: unknown) => (e instanceof ContactError ? e.message : 'That did not work. Nothing was changed.');

const button = {
  primary: 'inline-flex min-h-10 items-center gap-2 rounded-lg bg-accent px-3 text-sm font-medium text-on-accent hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40',
  quiet: 'inline-flex min-h-10 items-center gap-2 rounded-lg border border-line px-3 text-sm text-ink hover:bg-raised disabled:opacity-40',
  icon: 'grid size-10 shrink-0 place-items-center rounded-lg text-ink-3 hover:bg-raised hover:text-ink disabled:opacity-40',
};

/* ---------------------------------------------------------------------------------------------------------------- */
/* The Contacts tab                                                                                                  */
/* ---------------------------------------------------------------------------------------------------------------- */

export function Contacts({ state, busy, network, prefill, onUse }: { state: ContactsState; busy: boolean; network: string | null; prefill?: PaidAddress | null; onUse?: (c: Contact) => void }) {
  const { contacts, loaded } = state;
  return (
    <div className="flex flex-col gap-5">
      <p className="text-xs text-ink-3">
        Save a name once, then write “send 5 USDC to Alice”. Contacts are stored on this computer only{network ? `, for ${network}` : ''}. In the chat, <span className="font-mono">/save</span>, <span className="font-mono">/contacts</span> and <span className="font-mono">/forget</span> do the same.
      </p>

      <AddContact state={state} busy={busy} prefill={prefill ?? null} />

      <section aria-label="Saved contacts">
        <h3 className="mb-2 text-sm font-medium text-ink-2">{loaded ? `${contacts.length} saved` : 'Loading…'}</h3>
        {loaded && contacts.length === 0 ? (
          <p className="rounded-xl border border-dashed border-line px-4 py-6 text-center text-sm text-ink-3">No contacts yet.</p>
        ) : (
          <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-panel shadow-card">
            {contacts.map((c) => <ContactRow key={c.contact_id} contact={c} state={state} busy={busy} onUse={onUse} />)}
          </ul>
        )}
      </section>
    </div>
  );
}

/**
 * Add form. A paste, a drop or an autofill into the address field marks the address as pasted, and only emptying the
 * field clears that. A pasted address is still saved as a contact of yours (ADDRESS_BOOK, decision 2026-12-03); the mark
 * only makes the preview ask the user to check it first.
 */
function AddContact({ state, busy, prefill }: { state: ContactsState; busy: boolean; prefill: PaidAddress | null }) {
  const [label, setLabel] = useState('');
  const [address, setAddress] = useState('');
  const [pasted, setPasted] = useState(false);
  const [preview, setPreview] = useState<SavePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);

  const reset = () => { setPreview(null); setError(null); setSaved(null); };
  const nameInput = useRef<HTMLInputElement>(null);

  // "Save as a contact" on a sent payment: the paid address, keeping whether it came from untrusted text.
  useEffect(() => {
    if (!prefill) return;
    setAddress(prefill.address);
    setPasted(prefill.untrusted);
    reset();
    nameInput.current?.focus();
  }, [prefill]);

  const onAddress = (e: ChangeEvent<HTMLInputElement>) => {
    const v = e.target.value;
    const kind = (e.nativeEvent as InputEvent).inputType ?? '';
    if (kind.startsWith('insertFrom') || kind === 'insertReplacementText') setPasted(true);
    if (!v) setPasted(false);
    setAddress(v);
    reset();
  };

  const commit = async (p: SavePreview) => {
    if (!state.ops) return;
    const c = await state.ops.save(p.label, p.address, pasted);
    setSaved(c.label);
    setLabel('');
    setAddress('');
    setPasted(false);
    setPreview(null);
  };

  // One step: the server checks the contact and it saves at once. It stops for the user only on a warning that can mean
  // address poisoning (a look-alike, or an address already saved under another name). "Pasted" is only a note: the
  // contact keeps that mark and payments to it ask for a re-check.
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!state.ops || working) return;
    reset();
    const bad = nameError(label);
    if (bad) return setError(bad);
    setWorking(true);
    try {
      const p = await state.ops.preview(label, address, pasted);
      if (p.warnings.some((w) => w.code !== 'FROM_EXTERNAL')) setPreview(p);
      else await commit(p);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setWorking(false);
    }
  };

  const save = async () => {
    if (!preview || working) return;
    setWorking(true);
    try {
      await commit(preview);
    } catch (err) {
      setError(errorText(err));
      setPreview(null);
    } finally {
      setWorking(false);
    }
  };

  return (
    <section aria-label="Add a contact" className="@container rounded-2xl border border-line bg-panel shadow-card">
      <form onSubmit={submit} className="flex flex-col gap-3 p-4 sm:p-5">
        <h2 className="flex items-center gap-2 text-[15px] font-semibold"><UserPlus size={18} aria-hidden /> Add a contact</h2>
        <div className="grid gap-3 @md:grid-cols-[minmax(0,10rem)_minmax(0,1fr)]">
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-ink-3">Name</span>
            <input
              ref={nameInput}
              value={label}
              onChange={(e) => { setLabel(e.target.value); reset(); }}
              maxLength={NAME_MAX}
              autoComplete="off"
              spellCheck={false}
              placeholder="Alice"
              className="min-h-11 rounded-lg border border-line bg-bg px-3 text-[15px] text-ink placeholder:text-ink-3 focus:border-ink-3"
            />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span className="flex items-center justify-between gap-2 text-ink-3">
              Address {pasted && <span className="text-xs text-warn" title="Pasted addresses are where address-poisoning scams start. Compare it with the person before saving.">Pasted: check it</span>}
            </span>
            <input
              value={address}
              onChange={onAddress}
              onPaste={() => setPasted(true)}
              onDrop={() => setPasted(true)}
              maxLength={42}
              autoComplete="off"
              spellCheck={false}
              placeholder="0x…"
              className="min-h-11 rounded-lg border border-line bg-bg px-3 font-mono text-[13px] text-ink placeholder:text-ink-3 focus:border-ink-3"
            />
          </label>
        </div>
        {!preview && (
          <div className="flex flex-wrap items-center gap-3">
            <button type="submit" disabled={busy || working || !label.trim() || !address.trim()} className={button.primary}>{working ? 'Saving…' : 'Save'}</button>
            {working && <MiniChain />}
            {busy && <p className="text-xs text-ink-3">A request is running. You can save once it finishes.</p>}
          </div>
        )}
        {error && <p role="alert" className="text-sm text-bad">{error}</p>}
        {saved && <p role="status" className="flex items-center gap-2 text-sm text-ok"><Check size={16} aria-hidden /> Saved {saved}.</p>}
      </form>

      {preview && (
        <div className="flex flex-col gap-3 border-t border-line bg-raised/60 p-4 sm:p-5">
          <p className="text-sm text-ink-2">Not saved yet. Check the address against where you got it, group by group.</p>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[15px] font-semibold">{preview.label}</span>
            <ProvenanceBadge provenance={preview.provenance} />
          </div>
          <Grouped groups={preview.groups} />
          <Warnings warnings={preview.warnings} />
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => void save()} disabled={busy || working} className={button.primary}>Save anyway</button>
            <button type="button" onClick={() => setPreview(null)} disabled={working} className={button.quiet}>Edit</button>
          </div>
        </div>
      )}
    </section>
  );
}

function ContactRow({ contact, state, busy, onUse }: { contact: Contact; state: ContactsState; busy: boolean; onUse?: (c: Contact) => void }) {
  const [mode, setMode] = useState<'view' | 'rename' | 'delete'>('view');
  const [draft, setDraft] = useState(contact.label);
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);

  const run = async (f: () => Promise<unknown>) => {
    if (working) return;
    setWorking(true);
    setError(null);
    try {
      await f();
      setMode('view');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setWorking(false);
    }
  };

  return (
    <li className="nudge flex flex-col gap-2 px-4 py-3 hover:bg-raised/40 sm:px-5">
      <div className="flex items-start gap-2">
        {mode === 'view' && onUse ? (
          // The name, not the address, goes into the message: the resolver then pays the saved address and keeps the
          // contact's provenance (a pasted contact stays pasted), which a raw address in the text would not.
          <button type="button" onClick={() => onUse(contact)} title={`Write ${contact.label} into the message`} className="-mx-2 -my-1 min-w-0 flex-1 rounded-lg px-2 py-1 text-left hover:bg-raised">
            <span className="flex flex-wrap items-center gap-2">
              <span className="text-[15px] font-medium break-words">{contact.label}</span>
              <ProvenanceBadge provenance={contact.provenance} />
            </span>
            <span className="mt-1 block font-mono text-xs break-normal text-ink-2">{groupsOf(contact.address).join(' ')}</span>
          </button>
        ) : (
        <div className="min-w-0 flex-1">
          {mode === 'rename' ? (
            <form onSubmit={(e) => { e.preventDefault(); const bad = nameError(draft); if (bad) setError(bad); else void run(() => state.ops!.rename(contact.contact_id, draft)); }} className="flex flex-wrap items-center gap-2">
              <label className="sr-only" htmlFor={`rename-${contact.contact_id}`}>New name</label>
              <input id={`rename-${contact.contact_id}`} value={draft} onChange={(e) => setDraft(e.target.value)} maxLength={NAME_MAX} autoComplete="off" spellCheck={false} autoFocus className="min-h-10 w-full max-w-[16rem] rounded-lg border border-line bg-bg px-3 text-[15px] text-ink focus:border-ink-3" />
              <button type="submit" disabled={busy || working || !draft.trim()} className={button.primary}>{working ? 'Saving…' : 'Save'}</button>
              {working && <MiniChain />}
              <button type="button" onClick={() => { setMode('view'); setDraft(contact.label); setError(null); }} className={button.quiet}>Cancel</button>
            </form>
          ) : (
            <p className="flex flex-wrap items-center gap-2">
              <span className="text-[15px] font-medium break-words">{contact.label}</span>
              <ProvenanceBadge provenance={contact.provenance} />
            </p>
          )}
          <p className="mt-1 font-mono text-xs break-normal text-ink-2" title={contact.address}>{groupsOf(contact.address).join(' ')}</p>
        </div>
        )}
        {mode === 'view' && (
          <div className="flex shrink-0">
            <button onClick={() => { setDraft(contact.label); setMode('rename'); }} disabled={busy} className={button.icon} aria-label={`Rename ${contact.label}`}><PencilSimple size={16} /></button>
            <button onClick={() => setMode('delete')} disabled={busy} className={button.icon} aria-label={`Delete ${contact.label}`}><Trash size={16} /></button>
          </div>
        )}
      </div>
      {mode === 'delete' && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-bad/35 px-3 py-2">
          <p className="mr-auto text-sm">Delete {contact.label}? Requests can no longer use this name.</p>
          <button onClick={() => void run(() => state.ops!.remove(contact.contact_id))} disabled={busy || working} className="inline-flex min-h-10 items-center rounded-lg bg-bad px-3 text-sm font-medium text-bg hover:opacity-90 disabled:opacity-40">{working ? 'Deleting…' : 'Delete'}</button>
          {working && <MiniChain />}
          <button onClick={() => { setMode('view'); setError(null); }} className={button.quiet}>Keep</button>
        </div>
      )}
      {error && <p role="alert" className="text-sm text-bad">{error}</p>}
    </li>
  );
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* Chat commands: results as local notes in the thread                                                               */
/* ---------------------------------------------------------------------------------------------------------------- */

export type LocalMessage =
  | { kind: 'help'; intro?: string }
  | { kind: 'contacts'; contacts: Contact[] }
  | { kind: 'refused'; text: string }
  | { kind: 'save'; pasted: boolean; status: 'checking' | 'ask' | 'saving' | 'saved' | 'cancelled' | 'failed'; preview?: SavePreview; message?: string }
  | { kind: 'forget'; contact: Contact; status: 'ask' | 'deleting' | 'deleted' | 'cancelled' | 'failed'; message?: string };

export type LocalAction = 'confirm' | 'cancel';

/**
 * Runs a chat command. `append` adds a local note to the thread and `update` changes one; neither ever puts what the
 * user typed into the thread: a note shows only values the server accepted, or fixed text.
 */
export function useCommands(state: ContactsState, append: (m: LocalMessage) => string, update: (id: string, m: LocalMessage) => void) {
  const handle = useCallback(async (segments: CommandSegment[]) => {
    const cmd = parseCommand(segments);
    switch (cmd.kind) {
      case 'help':
        append({ kind: 'help' });
        return;
      case 'refused':
        if (cmd.reason === 'UNKNOWN') append({ kind: 'help', intro: REFUSALS.UNKNOWN });
        else append({ kind: 'refused', text: cmd.detail ? `Not saved. ${cmd.detail}` : REFUSALS[cmd.reason] });
        return;
      case 'contacts':
        try {
          append({ kind: 'contacts', contacts: await state.refresh() });
        } catch (e) {
          append({ kind: 'refused', text: errorText(e) });
        }
        return;
      case 'save': {
        const id = append({ kind: 'save', pasted: cmd.pasted, status: 'checking' });
        if (!state.ops) return update(id, { kind: 'save', pasted: cmd.pasted, status: 'failed', message: 'Not connected to the local server.' });
        try {
          const preview = await state.ops.preview(cmd.label, cmd.address, cmd.pasted);
          update(id, { kind: 'save', pasted: cmd.pasted, status: 'ask', preview });
        } catch (e) {
          update(id, { kind: 'save', pasted: cmd.pasted, status: 'failed', message: errorText(e) });
        }
        return;
      }
      case 'forget': {
        let list: Contact[];
        try {
          list = await state.refresh();
        } catch (e) {
          append({ kind: 'refused', text: errorText(e) });
          return;
        }
        const contact = list.find((c) => c.label.toLowerCase() === cmd.label.toLowerCase());
        if (!contact) append({ kind: 'refused', text: 'No contact has that name. /contacts lists them.' });
        else append({ kind: 'forget', contact, status: 'ask' });
        return;
      }
    }
  }, [state, append, update]);

  const act = useCallback(async (id: string, m: LocalMessage, action: LocalAction) => {
    if (m.kind === 'save' && m.status === 'ask' && m.preview) {
      if (action === 'cancel') return update(id, { ...m, status: 'cancelled' });
      update(id, { ...m, status: 'saving' });
      try {
        await state.ops!.save(m.preview.label, m.preview.address, m.pasted);
        update(id, { ...m, status: 'saved' });
      } catch (e) {
        update(id, { ...m, status: 'failed', message: errorText(e) });
      }
    } else if (m.kind === 'forget' && m.status === 'ask') {
      if (action === 'cancel') return update(id, { ...m, status: 'cancelled' });
      update(id, { ...m, status: 'deleting' });
      try {
        await state.ops!.remove(m.contact.contact_id);
        update(id, { ...m, status: 'deleted' });
      } catch (e) {
        update(id, { ...m, status: 'failed', message: errorText(e) });
      }
    }
  }, [state, update]);

  return useMemo(() => ({ handle, act }), [handle, act]);
}

function Card({ title, children, tone = 'neutral' }: { title: string; children: ReactNode; tone?: 'neutral' | 'bad' | 'ok' }) {
  const border = tone === 'bad' ? 'border-bad/35' : tone === 'ok' ? 'border-ok/40' : 'border-line';
  return (
    <section className={`flex flex-col gap-3 rounded-xl border-l-2 bg-panel px-4 py-3 text-[15px] ${border}`}>
      <p className="flex items-center gap-2 text-xs font-medium text-ink-3"><AddressBook size={14} aria-hidden /> {title} · only on this computer</p>
      {children}
    </section>
  );
}

/** A command's result in the thread. Buttons only on a note that still waits for the user. */
export function LocalNote({ id, message: m, busy, onAct }: { id: string; message: LocalMessage; busy: boolean; onAct: (id: string, m: LocalMessage, a: LocalAction) => void }) {
  switch (m.kind) {
    case 'help':
      return (
        <Card title="Commands">
          {m.intro && <p className="text-ink-2">{m.intro}</p>}
          <dl className="grid gap-x-4 gap-y-2 text-sm sm:grid-cols-[auto_minmax(0,1fr)]">
            {HELP.map(([cmd, what]) => (
              <div key={cmd} className="contents">
                <dt className="font-mono text-[13px] text-ink">{cmd}</dt>
                <dd className="text-ink-2">{what}</dd>
              </div>
            ))}
          </dl>
        </Card>
      );
    case 'refused':
      return <Card title="Command" tone="bad"><p>{m.text}</p></Card>;
    case 'contacts':
      return (
        <Card title="/contacts">
          {m.contacts.length === 0 ? <p className="text-ink-2">No contacts saved. Add one with /save &lt;name&gt; &lt;address&gt; or in the Contacts tab.</p> : (
            <ul className="flex flex-col gap-2">
              {m.contacts.map((c) => (
                <li key={c.contact_id} className="flex flex-col gap-0.5">
                  <span className="flex flex-wrap items-center gap-2 font-medium">{c.label} <ProvenanceBadge provenance={c.provenance} /></span>
                  <span className="font-mono text-xs break-normal text-ink-2">{groupsOf(c.address).join(' ')}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      );
    case 'save': {
      const p = m.preview;
      if (m.status === 'checking') return <Card title="/save"><p className="flex items-center gap-3 text-ink-2"><MiniChain /> Checking…</p></Card>;
      if (!p) return <Card title="/save" tone="bad"><p>{m.message ?? 'Not saved.'} Nothing was stored.</p></Card>;
      return (
        <Card title="/save" tone={m.status === 'failed' ? 'bad' : m.status === 'saved' ? 'ok' : 'neutral'}>
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold">{p.label}</span>
            <ProvenanceBadge provenance={p.provenance} />
          </div>
          <Grouped groups={p.groups} />
          {m.status === 'ask' && <Warnings warnings={p.warnings} />}
          {m.status === 'ask' && (
            <div className="flex flex-wrap items-center gap-2">
              <button onClick={() => onAct(id, m, 'confirm')} disabled={busy} className={button.primary}>Save contact</button>
              <button onClick={() => onAct(id, m, 'cancel')} className={button.quiet}>Cancel</button>
              <p className="w-full text-xs text-ink-3">Check the address against where you got it before saving.</p>
            </div>
          )}
          {m.status === 'saving' && <p className="flex items-center gap-3 text-sm text-ink-2"><MiniChain /> Saving…</p>}
          {m.status === 'saved' && <p className="flex items-center gap-2 text-sm text-ok"><Check size={16} aria-hidden /> Saved. Try “send 1 USDC to {p.label}”.</p>}
          {m.status === 'cancelled' && <p className="flex items-center gap-2 text-sm text-ink-2"><X size={16} aria-hidden /> Not saved.</p>}
          {m.status === 'failed' && <p className="text-sm text-bad">{m.message}</p>}
        </Card>
      );
    }
    case 'forget':
      return (
        <Card title="/forget" tone={m.status === 'failed' ? 'bad' : 'neutral'}>
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold">{m.contact.label}</span>
            <ProvenanceBadge provenance={m.contact.provenance} />
          </div>
          <p className="font-mono text-xs break-normal text-ink-2">{groupsOf(m.contact.address).join(' ')}</p>
          {m.status === 'ask' && (
            <div className="flex flex-wrap gap-2">
              <button onClick={() => onAct(id, m, 'confirm')} disabled={busy} className="inline-flex min-h-10 items-center rounded-lg bg-bad px-3 text-sm font-medium text-bg hover:opacity-90 disabled:opacity-40">Delete contact</button>
              <button onClick={() => onAct(id, m, 'cancel')} className={button.quiet}>Keep</button>
            </div>
          )}
          {m.status === 'deleting' && <p className="flex items-center gap-3 text-sm text-ink-2"><MiniChain /> Deleting…</p>}
          {m.status === 'deleted' && <p className="flex items-center gap-2 text-sm text-ok"><Check size={16} aria-hidden /> Deleted.</p>}
          {m.status === 'cancelled' && <p className="text-sm text-ink-2">Kept.</p>}
          {m.status === 'failed' && <p className="text-sm text-bad">{m.message}</p>}
        </Card>
      );
  }
}
