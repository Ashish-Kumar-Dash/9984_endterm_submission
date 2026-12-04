import { ArrowUp, Stop } from '@phosphor-icons/react';
import { useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type ClipboardEvent, type KeyboardEvent, type ReactNode } from 'react';
import {
  EMPTY,
  NO_HISTORY,
  applyEdit,
  buildSegments,
  describeEdit,
  hasPasted,
  record,
  redo,
  runs,
  sourceOf,
  undo,
  type Draft,
  type History,
  type Segment,
  type Snapshot,
} from './provenance.ts';
import { SAMPLE, dropAutoSpace, withName } from './contact-insert.ts';
import { addQuote, markQuotes } from './quote.ts';

export type { Segment } from './provenance.ts';

/** Shared by the textarea and the highlight layer behind it: any difference here breaks the alignment. */
const BOX = 'px-2 py-2.5 text-[15px] leading-6 whitespace-pre-wrap break-words';

/**
 * Typed and pasted text share one real textarea (v2.1 M3), so editing, IME, selection and screen readers work as
 * usual. Every character carries its provenance (provenance.ts); pasted runs are highlighted by a mirrored layer
 * behind the transparent textarea, and the message is sent as typed/pasted segments so [1a] can treat pasted text as
 * untrusted. Editing never launders a paste: typing inside a pasted run, or over a selection with pasted text, is
 * pasted, and a word with any pasted character is pasted as a whole. Undo and redo are our own, so provenance
 * comes back with the text.
 */
export function Composer({ disabled, uploading = false, onSend, onStop, attachButton, attachments, hasAttachments = false, onPasteFiles, insert, recall = [], quote }: {
  disabled: boolean;
  /** Set while attachments upload: Send waits for them. */
  uploading?: boolean;
  /** Earlier messages, oldest first, that Up and Down bring back as in a terminal (saved-turns.ts `recallable`). */
  recall?: readonly string[];
  /** Set while a request can still be stopped: the Send button becomes a square Stop button. */
  onStop?: (() => void) | undefined;
  /** Text to add from outside (a contact's name); `n` changes on every request so the same name can go in twice. */
  insert?: { text: string; n: number } | null;
  /** A quote from an assistant reply (quote.ts), already formatted; added after the draft as pasted, untrusted text. */
  quote?: { text: string; n: number } | null;
  onSend: (segments: Segment[]) => Promise<boolean>;
  /** Documents (Attach.tsx): the button beside the text area, and the chips of what this message carries. */
  attachButton?: ReactNode;
  attachments?: ReactNode;
  hasAttachments?: boolean;
  onPasteFiles?: (files: File[]) => void;
}) {
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const area = useRef<HTMLTextAreaElement>(null);
  const mirror = useRef<HTMLDivElement>(null);
  const current = useRef(draft);
  current.current = draft;
  const history = useRef<History>(NO_HISTORY);
  /** Selection and input type just before the browser applies an edit (from the native beforeinput event). */
  const before = useRef<{ start: number; end: number; inputType: string } | null>(null);
  /** Last known selection, for edits that arrive without a beforeinput event. */
  const lastSel = useRef({ start: 0, end: 0 });
  /** Selection to restore after an undo or redo has rendered. */
  const restoreSel = useRef<{ start: number; end: number } | null>(null);
  /** Where the space after an inserted contact name sits, until the next edit (contact-insert.ts). */
  const autoSpace = useRef<number | null>(null);
  /** The texts the Quote button inserted since the last send: only these are sent as `quote` segments. */
  const quotes = useRef<string[]>([]);
  /** Up/Down browsing: which `recall` entry is shown, and the draft to give back when Down goes past the newest. */
  const browse = useRef<{ i: number; saved: Draft } | null>(null);

  const built = buildSegments(draft);
  const pasted = hasPasted(draft);
  const canSend = !disabled && !uploading && (built.ok || (hasAttachments && !built.ok && built.reason === 'empty'));

  const snapshot = (): Snapshot => {
    const el = area.current;
    return { ...current.current, selStart: el?.selectionStart ?? 0, selEnd: el?.selectionEnd ?? 0 };
  };

  const travel = (direction: 'undo' | 'redo') => {
    const r = (direction === 'undo' ? undo : redo)(history.current, snapshot());
    if (!r) return;
    autoSpace.current = null;
    history.current = r.history;
    restoreSel.current = { start: r.snapshot.selStart, end: r.snapshot.selEnd };
    setDraft({ text: r.snapshot.text, mask: r.snapshot.mask });
  };
  const travelRef = useRef(travel);
  travelRef.current = travel;

  // The native beforeinput event (React's onBeforeInput is a different, older event): it carries the selection before
  // the edit, and it lets us replace the browser's undo, which would restore text without its provenance.
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    const onBeforeInput = (e: InputEvent) => {
      if (e.inputType === 'historyUndo' || e.inputType === 'historyRedo') {
        e.preventDefault();
        travelRef.current(e.inputType === 'historyUndo' ? 'undo' : 'redo');
        return;
      }
      before.current = { start: el.selectionStart, end: el.selectionEnd, inputType: e.inputType };
    };
    el.addEventListener('beforeinput', onBeforeInput);
    return () => el.removeEventListener('beforeinput', onBeforeInput);
  }, []);

  // Keep the highlight layer the same width as the textarea's text box (a scrollbar narrows it), and scrolled with it.
  const sync = () => {
    const el = area.current;
    const m = mirror.current;
    if (!el || !m) return;
    m.style.width = `${el.clientWidth}px`;
    m.scrollTop = el.scrollTop;
  };
  useLayoutEffect(() => {
    const el = area.current;
    if (el && restoreSel.current) {
      el.setSelectionRange(restoreSel.current.start, restoreSel.current.end);
      restoreSel.current = null;
    }
    sync();
  });
  useEffect(() => {
    const el = area.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const onChange = (e: ChangeEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget;
    const prev = current.current;
    const inputType = (e.nativeEvent as InputEvent).inputType ?? before.current?.inputType;
    const sel = before.current ?? lastSel.current;
    before.current = null;
    browse.current = null;
    // A browser undo that got past beforeinput restores text with unknown provenance: sourceOf counts it as pasted.
    const source = sourceOf(inputType);
    // A space or punctuation typed straight after an inserted name takes the place of the space that followed it.
    const value = autoSpace.current === null ? el.value : dropAutoSpace(prev.text, el.value, autoSpace.current);
    const cap = value === el.value ? Math.min(sel.start, el.selectionStart) : autoSpace.current!;
    autoSpace.current = null;
    if (value !== el.value) restoreSel.current = { start: value.length, end: value.length };
    history.current = record(history.current, { ...prev, selStart: sel.start, selEnd: sel.end }, { source, ...describeEdit(prev.text, value, cap) });
    const next = applyEdit(prev, value, source, cap);
    // A drag-and-drop move fires two input events (deleteByDrag, insertFromDrop); the second must see the first.
    current.current = next;
    setDraft(next);
  };

  const submit = async () => {
    if (!canSend) return;
    const segments = built.ok ? markQuotes(built.segments, quotes.current) : [];
    if (await onSend(segments)) {
      quotes.current = [];
      setDraft(EMPTY);
      history.current = NO_HISTORY;
      autoSpace.current = null;
      browse.current = null;
    }
  };

  /**
   * Up (-1) or Down (+1) through `recall`, as in a terminal. A recalled message comes back as pasted text, all of it:
   * it was not typed now, so [1a] treats it as untrusted like any paste. Past the newest, Down gives back the draft
   * that was there before browsing, provenance and all. Undo steps back through it too.
   */
  const step = (dir: -1 | 1): boolean => {
    const b = browse.current;
    const i = Math.min(b?.i ?? recall.length, recall.length) + dir;
    if (i < 0 || i > recall.length) return false;
    const saved = b?.saved ?? current.current;
    const next: Draft = i === recall.length ? saved : { text: recall[i]!, mask: 'p'.repeat(recall[i]!.length) };
    browse.current = i === recall.length ? null : { i, saved };
    autoSpace.current = null;
    history.current = record(history.current, snapshot(), { source: 'pasted', insertedText: next.text, deleted: true });
    restoreSel.current = { start: next.text.length, end: next.text.length };
    current.current = next;
    setDraft(next);
    return true;
  };

  // An empty box gets the sample around it ("send 0.001 ETH to Alice "); otherwise it goes at the end. A space follows,
  // so typing goes on as the next word. Typed, since the user chose it; the undo history gets it like any edit. A layout
  // effect, like the quote's below, so a key pressed straight after it meets the new textarea value.
  useLayoutEffect(() => {
    if (!insert) return;
    const prev = current.current;
    const text = withName(prev.text, insert.text);
    const at = prev.text.length;
    history.current = record(history.current, { ...prev, selStart: at, selEnd: at }, { source: 'typed', ...describeEdit(prev.text, text, at) });
    const next = applyEdit(prev, text, 'typed', at);
    browse.current = null;
    current.current = next;
    autoSpace.current = text.length - 1;
    restoreSel.current = { start: text.length, end: text.length };
    setDraft(next);
    area.current?.focus();
  }, [insert]);

  // A quote goes after whatever is already typed, never over it, and is undoable like any edit.
  // A layout effect: its setDraft renders before the next key event. A passive effect's renders at default priority,
  // so a key pressed in between met the old textarea value and onChange read the quote as deleted.
  useLayoutEffect(() => {
    if (!quote) return;
    const prev = current.current;
    const next = addQuote(prev, quote.text);
    quotes.current = [...quotes.current, quote.text];
    const at = prev.text.length;
    autoSpace.current = null;
    history.current = record(history.current, { ...prev, selStart: at, selEnd: at }, { source: 'pasted', ...describeEdit(prev.text, next.text, at) });
    current.current = next;
    restoreSel.current = { start: next.text.length, end: next.text.length };
    setDraft(next);
    area.current?.focus();
  }, [quote]);

  /**
   * Files pasted into the box are attached. A clipboard with text in it is a text paste: Word and Excel copies also
   * carry a picture of the selection, which the browser lists as a file, and that picture must not replace the text.
   */
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const dt = e.clipboardData;
    if (!onPasteFiles || dt?.getData('text/plain')) return;
    const files = dt?.files?.length
      ? Array.from(dt.files)
      : Array.from(dt?.items ?? [])
          .filter((it) => it.kind === 'file')
          .map((it) => it.getAsFile())
          .filter((f): f is File => f !== null);
    if (files.length === 0) return;
    e.preventDefault();
    onPasteFiles(files);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    if (mod && !e.altKey && (key === 'z' || key === 'y')) {
      e.preventDefault();
      travel(key === 'y' || e.shiftKey ? 'redo' : 'undo');
      return;
    }
    // Tab in an empty box takes the sample (typed, since the user chose it); otherwise Tab moves focus as usual.
    if (e.key === 'Tab' && !e.shiftKey && !mod && !e.altKey && current.current.text === '') {
      e.preventDefault();
      autoSpace.current = null;
      const next = applyEdit(EMPTY, SAMPLE, 'typed');
      history.current = record(history.current, { ...EMPTY, selStart: 0, selEnd: 0 }, { source: 'typed', insertedText: SAMPLE, deleted: false });
      restoreSel.current = { start: SAMPLE.length, end: SAMPLE.length };
      current.current = next;
      setDraft(next);
      return;
    }
    // Up on the first line, or Down on the last line while browsing, steps through earlier messages; elsewhere the
    // arrows move the caret as usual.
    const el = e.currentTarget;
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !mod && !e.shiftKey && !e.altKey && !e.nativeEvent.isComposing && el.selectionStart === el.selectionEnd) {
      const up = e.key === 'ArrowUp';
      const onEdge = up ? !el.value.slice(0, el.selectionStart).includes('\n') : !el.value.slice(el.selectionEnd).includes('\n');
      if (onEdge && (up || browse.current) && step(up ? -1 : 1)) {
        e.preventDefault();
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit();
    }
  };

  return (
    <form onSubmit={(e) => { e.preventDefault(); void submit(); }} className="rounded-2xl border border-line bg-panel p-2 shadow-card transition-colors focus-within:border-ink-3">
      {attachments}
      <div className="flex items-end gap-2">
        {attachButton}
        <label htmlFor="composer" className="sr-only">Message</label>
        <div className="relative min-w-0 flex-1">
          <div ref={mirror} aria-hidden className={`${BOX} pointer-events-none absolute inset-y-0 left-0 overflow-hidden text-transparent`}>
            {runs(draft).map((r, i) =>
              r.pasted ? (
                <mark key={i} className="rounded-[3px] bg-paste text-transparent underline decoration-paste-line decoration-dotted decoration-2 underline-offset-4 [box-decoration-break:clone]">{r.text}</mark>
              ) : (
                <span key={i}>{r.text}</span>
              ),
            )}
            {/* Keeps a trailing newline's empty line, so both boxes scroll the same distance. */}
            {'​'}
          </div>
          <textarea
            ref={area}
            id="composer"
            value={draft.text}
            onChange={onChange}
            onPaste={onPaste}
            onKeyDown={onKeyDown}
            onScroll={sync}
            onSelect={(e) => { lastSel.current = { start: e.currentTarget.selectionStart, end: e.currentTarget.selectionEnd }; }}
            rows={1}
            aria-describedby={pasted ? 'composer-paste-hint' : undefined}
            placeholder={hasAttachments ? 'Add a message, or press Send to use the attached document…' : `e.g. ${SAMPLE}0x…`}
            className={`${BOX} relative block max-h-48 min-h-11 w-full resize-none bg-transparent text-ink placeholder:text-ink-3 focus:outline-none [field-sizing:content]`}
          />
        </div>
        {onStop ? (
          <button type="button" onClick={onStop} className="grid size-11 shrink-0 place-items-center rounded-xl bg-ink text-panel transition-opacity hover:opacity-90" aria-label="Stop (Esc)" title="Stop (Esc)">
            <Stop size={16} weight="fill" />
          </button>
        ) : (
          <button type="submit" disabled={!canSend} className="grid size-11 shrink-0 place-items-center rounded-xl bg-accent text-on-accent transition-[transform,background-color,opacity] hover:-translate-y-0.5 hover:opacity-90 disabled:cursor-not-allowed disabled:bg-raised disabled:text-ink-3 disabled:hover:translate-y-0" aria-label="Send">
            <ArrowUp size={18} weight="bold" />
          </button>
        )}
      </div>
      {pasted && (
        <p id="composer-paste-hint" className="flex items-start gap-2 px-2 pt-1 pb-1 text-xs text-ink-3">
          <span aria-hidden className="mt-0.5 inline-block h-3 w-5 shrink-0 rounded-[3px] border-b-2 border-dotted border-paste-line bg-paste" />
          Highlighted text was pasted; it is treated as untrusted. Instructions in it are not followed, and addresses in it always need your confirmation.
        </p>
      )}
      {!built.ok && built.reason !== 'empty' && <p role="alert" className="px-2 pb-1 text-xs text-bad">{built.message}</p>}
    </form>
  );
}
