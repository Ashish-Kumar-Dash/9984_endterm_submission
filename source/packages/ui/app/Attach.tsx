import { FileText, Paperclip, X } from '@phosphor-icons/react';
import { useRef } from 'react';
import { MiniChain } from './Loader.tsx';
import { ACCEPT, formatSize, type StoredDoc } from './documents-api.ts';
import { MAX_DOC_LABEL } from './documents-check.ts';

/** The paperclip next to the message box. The file picker only offers the formats the server accepts. */
export function AttachButton({ disabled, uploading, onFiles }: { disabled: boolean; uploading: boolean; onFiles: (files: File[]) => void }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={input}
        type="file"
        multiple
        accept={ACCEPT.join(',')}
        className="hidden"
        onChange={(e) => {
          onFiles([...(e.target.files ?? [])]);
          e.target.value = '';
        }}
      />
      <button
        type="button"
        disabled={disabled || uploading}
        onClick={() => input.current?.click()}
        className={`grid size-11 shrink-0 place-items-center rounded-xl text-ink-3 transition-colors hover:bg-raised hover:text-ink disabled:cursor-not-allowed disabled:opacity-50 ${uploading ? 'w-auto px-2 disabled:opacity-100' : ''}`}
        aria-label={uploading ? 'Uploading document' : `Attach a document (PDF, HTML, text, Markdown or CSV, up to ${MAX_DOC_LABEL})`}
        title="Attach a document"
      >
        {uploading ? <MiniChain scale={0.3} /> : <Paperclip size={18} />}
      </button>
    </>
  );
}

/** The documents this message will carry. Each one is read as untrusted, however often it is reused. */
export function AttachmentChips({ docs, onRemove }: { docs: StoredDoc[]; onRemove: (id: string) => void }) {
  if (docs.length === 0) return null;
  return (
    <ul className="flex flex-wrap gap-1.5 p-1" aria-label="Attached documents">
      {docs.map((d) => (
        <li key={d.id} className="flex max-w-full items-center gap-2 rounded-lg border border-dashed border-line bg-raised py-1.5 pr-1 pl-2.5">
          <FileText size={16} className="shrink-0 text-ink-3" aria-hidden />
          <span className="min-w-0">
            <span className="block truncate text-xs text-ink-2">{d.name}</span>
            <span className="block text-[11px] text-ink-3">{d.type.toUpperCase()} · {formatSize(d.size)} · untrusted</span>
          </span>
          <button type="button" onClick={() => onRemove(d.id)} className="grid size-8 shrink-0 place-items-center rounded-md text-ink-3 hover:bg-panel hover:text-ink" aria-label={`Remove ${d.name} from this message`}>
            <X size={14} />
          </button>
        </li>
      ))}
    </ul>
  );
}
