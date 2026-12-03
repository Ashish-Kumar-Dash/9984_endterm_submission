import { FileText, Paperclip, X } from '@phosphor-icons/react';
import { useRef } from 'react';
import { MiniChain } from './Loader.tsx';
import { ACCEPT, formatSize, previewOf, type StoredDoc } from './documents-api.ts';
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
        aria-label={uploading ? 'Uploading document' : `Attach a document (PDF, HTML, text, Markdown, CSV or a QR code image, up to ${MAX_DOC_LABEL})`}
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
    <ul className="flex flex-wrap gap-2 px-1 pt-1 pb-2" aria-label="Attached documents">
      {docs.map((d) => {
        const badge = d.type === 'text' ? 'TXT' : d.type === 'image' ? 'QR' : d.type.toUpperCase();
        const preview = previewOf(d.id);
        return (
          <li
            key={d.id}
            title={`${d.name} · ${badge} · ${formatSize(d.size)} · untrusted`}
            className="relative flex h-24 w-28 flex-col justify-between overflow-hidden rounded-xl border border-line bg-raised p-2.5 shadow-sm"
          >
            {preview && <img src={preview} alt={d.name} className="absolute inset-0 size-full bg-white object-contain" />}
            <button
              type="button"
              onClick={() => onRemove(d.id)}
              className={`absolute top-1 right-1 z-10 grid size-6 place-items-center rounded-md transition-colors hover:bg-panel hover:text-ink ${preview ? 'bg-panel/90 text-ink shadow-sm' : 'text-ink-3'}`}
              aria-label={`Remove ${d.name} from this message`}
            >
              <X size={13} />
            </button>
            {!preview && (
              <div className="flex flex-col gap-1 pr-5">
                <FileText size={16} className="shrink-0 text-ink-3" aria-hidden />
                <span className="line-clamp-2 break-words text-[11px] font-medium leading-tight text-ink">{d.name}</span>
              </div>
            )}
            <span className="relative z-10 mt-auto inline-flex w-fit items-center rounded-md bg-ink/85 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-bg">
              {badge}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
