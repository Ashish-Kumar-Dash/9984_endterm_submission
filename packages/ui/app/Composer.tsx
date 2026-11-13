import { ArrowUp, ClipboardText, X } from '@phosphor-icons/react';
import { useState, type ClipboardEvent, type KeyboardEvent, type ReactNode } from 'react';

export interface Segment {
  text: string;
  pasted: boolean;
}

const MAX_TEXT = 4000;

/**
 * Typed text and pasted text are kept apart (v2.1 M3): a paste never lands in the textarea, it becomes its own
 * block, and the server receives the message as typed/pasted segments so [1a] can quarantine what was pasted.
 */
export function Composer({ disabled, onSend, attachButton, attachments }: {
  disabled: boolean;
  onSend: (segments: Segment[]) => Promise<boolean>;
  /** Documents (Attach.tsx): the button beside the text area, and the chips of what this message carries. */
  attachButton?: ReactNode;
  attachments?: ReactNode;
}) {
  const [typed, setTyped] = useState('');
  const [pastes, setPastes] = useState<string[]>([]);

  const segments: Segment[] = [
    ...(typed.trim() ? [{ text: typed.trim(), pasted: false }] : []),
    ...pastes.map((text) => ({ text, pasted: true })),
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
    }
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const text = e.clipboardData.getData('text/plain');
    if (!text) return;
    e.preventDefault();
    // The server takes at most 40 segments; 10 pastes plus their separators stays well under it.
    setPastes((p) => (p.length < 10 ? [...p, text] : p));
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
        {attachButton}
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
              <ClipboardText size={16} className="mt-0.5 shrink-0 text-ink-3" aria-hidden />
              <div className="min-w-0 flex-1">
                <p className="text-[11px] font-medium text-ink-3">Pasted, sent after your text and treated as untrusted</p>
                <p className="truncate font-mono text-xs text-ink-2">{p}</p>
              </div>
              <button type="button" onClick={() => setPastes((ps) => ps.filter((_, j) => j !== i))} className="-m-1 grid size-8 shrink-0 place-items-center rounded-md text-ink-3 hover:bg-panel hover:text-ink" aria-label="Remove pasted text">
                <X size={14} />
              </button>
            </li>
          ))}
        </ul>
      )}
      {attachments}
      {length > MAX_TEXT && <p className="px-2 pb-1 text-xs text-bad">Message is too long ({length} of {MAX_TEXT} characters).</p>}
    </form>
  );
}
