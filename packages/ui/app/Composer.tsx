import { ArrowUp, ClipboardText, FileText, Paperclip, X } from '@phosphor-icons/react';
import { useRef, useState, type ChangeEvent, type ClipboardEvent, type KeyboardEvent } from 'react';

export interface Segment {
  text: string;
  pasted: boolean;
  /** Set when the text came from an attached file. Display only; the server sees a pasted segment. */
  file?: string;
}

const MAX_TEXT = 4000;
/** Read at most this much from a file; anything longer would not fit in a message anyway. */
const MAX_FILE_BYTES = 64 * 1024;
const FILE_TYPES = '.txt,.md,.csv,.json,.log,text/plain';

/**
 * Typed text and pasted text are kept apart (v2.1 M3): a paste never lands in the textarea, it becomes its own
 * block, and the server receives the message as typed/pasted segments so [1a] can quarantine what was pasted.
 * An attached file is read as text and sent the same way as a paste: untrusted.
 */
export function Composer({ disabled, onSend }: { disabled: boolean; onSend: (segments: Segment[]) => Promise<boolean> }) {
  const [typed, setTyped] = useState('');
  const [pastes, setPastes] = useState<Array<{ text: string; file?: string }>>([]);
  const [fileError, setFileError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const segments: Segment[] = [
    ...(typed.trim() ? [{ text: typed.trim(), pasted: false }] : []),
    ...pastes.map((p) => ({ ...p, pasted: true })),
  ];
  // A typed space between parts, so they never run together and no pasted run is altered.
  const parts = segments.flatMap((s, i) => (i === 0 ? [s] : [{ text: ' ', pasted: false }, s]));
  const length = parts.reduce((n, s) => n + s.text.length, 0);
  const canSend = !disabled && parts.length > 0 && length <= MAX_TEXT;

  const submit = async () => {
    if (!canSend) return;
    if (await onSend(parts)) {
      setTyped('');
      setPastes([]);
      setFileError(null);
    }
  };

  // The server takes at most 40 segments; 10 pastes plus their separators stays well under it.
  const addPaste = (p: { text: string; file?: string }) => setPastes((ps) => (ps.length < 10 ? [...ps, p] : ps));

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const text = e.clipboardData.getData('text/plain');
    if (!text) return;
    e.preventDefault();
    addPaste({ text });
  };

  const onFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = ''; // so the same file can be picked again
    if (!f) return;
    setFileError(null);
    if (f.size > MAX_FILE_BYTES) return setFileError(`${f.name} is too large (${Math.ceil(f.size / 1024)} KB). Attach a text file under ${MAX_FILE_BYTES / 1024} KB.`);
    const text = await f.text().catch(() => null);
    if (text === null) return setFileError(`Could not read ${f.name}.`);
    if (text.includes('\0')) return setFileError(`${f.name} is not a text file. Only plain text (.txt, .md, .csv, .json) can be attached.`);
    if (!text.trim()) return setFileError(`${f.name} is empty.`);
    addPaste({ text, file: f.name });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit();
    }
  };

  return (
    <form onSubmit={(e) => { e.preventDefault(); void submit(); }} className="rounded-2xl border border-line bg-panel p-2 focus-within:border-ink-3">
      <div className="flex items-end gap-2">
        <input ref={fileInput} type="file" accept={FILE_TYPES} onChange={(e) => void onFile(e)} className="hidden" tabIndex={-1} aria-hidden />
        <button type="button" onClick={() => fileInput.current?.click()} disabled={disabled} className="grid size-11 shrink-0 place-items-center rounded-xl text-ink-2 hover:bg-raised hover:text-ink disabled:opacity-40" aria-label="Attach a text file" title="Attach a text file">
          <Paperclip size={18} />
        </button>
        <label htmlFor="composer" className="sr-only">Message</label>
        <textarea
          id="composer"
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          onPaste={onPaste}
          onKeyDown={onKeyDown}
          rows={1}
          maxLength={MAX_TEXT}
          placeholder="e.g. send 0.001 ETH to 0x…"
          className="max-h-48 min-h-11 flex-1 resize-none bg-transparent px-2 py-2.5 text-[15px] text-ink placeholder:text-ink-3 focus:outline-none [field-sizing:content]"
        />
        <button type="submit" disabled={!canSend} className="grid size-11 shrink-0 place-items-center rounded-xl bg-accent text-on-accent transition-colors hover:opacity-90 disabled:cursor-not-allowed disabled:bg-raised disabled:text-ink-3" aria-label="Send">
          <ArrowUp size={18} weight="bold" />
        </button>
      </div>
      {pastes.length > 0 && (
        <ul className="flex flex-col gap-1.5 p-1">
          {pastes.map((p, i) => (
            <li key={i} className="flex items-start gap-2 rounded-lg border border-dashed border-line bg-raised px-3 py-2">
              {p.file ? <FileText size={16} className="mt-0.5 shrink-0 text-ink-3" aria-hidden /> : <ClipboardText size={16} className="mt-0.5 shrink-0 text-ink-3" aria-hidden />}
              <div className="min-w-0 flex-1">
                <p className="truncate text-[11px] font-medium text-ink-3">{p.file ? `Attached ${p.file}, treated as untrusted` : 'Pasted, sent after your text and treated as untrusted'}</p>
                <p className="truncate font-mono text-xs text-ink-2">{p.text}</p>
              </div>
              <button type="button" onClick={() => setPastes((ps) => ps.filter((_, j) => j !== i))} className="-m-1 grid size-8 shrink-0 place-items-center rounded-md text-ink-3 hover:bg-panel hover:text-ink" aria-label={p.file ? `Remove ${p.file}` : 'Remove pasted text'}>
                <X size={14} />
              </button>
            </li>
          ))}
        </ul>
      )}
      {fileError && <p role="alert" className="px-2 pb-1 text-xs text-bad">{fileError}</p>}
      {length > MAX_TEXT && <p className="px-2 pb-1 text-xs text-bad">Message is too long ({length} of {MAX_TEXT} characters).</p>}
    </form>
  );
}
