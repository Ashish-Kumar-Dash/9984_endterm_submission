import { FileText, Plus, Trash, X } from '@phosphor-icons/react';
import { useCallback, useEffect, useState } from 'react';
import { formatSize, precheck, uploadError, type DocumentsApi, type StoredDoc } from './documents-api.ts';

/** Most documents one message carries (the server enforces the same limit). */
export const MAX_ATTACHMENTS = 3;

/**
 * Stored documents and the ones attached to the next message. Stored documents live in the local server's encrypted
 * database; attaching one sends only its id, and the server normalises the stored bytes again on every use.
 */
export function useDocuments(client: DocumentsApi | null) {
  const [docs, setDocs] = useState<StoredDoc[]>([]);
  const [attached, setAttached] = useState<StoredDoc[]>([]);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!client) return;
    try {
      setDocs(await client.list());
    } catch {
      setError('Could not load your documents.');
    }
  }, [client]);
  useEffect(() => { void refresh(); }, [refresh]);

  const attach = useCallback((d: StoredDoc) => {
    setAttached((a) => (a.some((x) => x.id === d.id) || a.length >= MAX_ATTACHMENTS ? a : [...a, d]));
  }, []);

  const upload = useCallback(async (files: File[]) => {
    if (!client) return;
    setError(null);
    setUploading(true);
    try {
      for (const file of files) {
        const refused = precheck(file);
        if (refused) {
          setError(refused);
          continue;
        }
        try {
          attach(await client.upload(file));
        } catch (e) {
          setError(uploadError(file.name, e));
        }
      }
    } finally {
      setUploading(false);
      void refresh();
    }
  }, [client, attach, refresh]);

  const remove = useCallback(async (id: string) => {
    if (!client) return;
    try {
      await client.remove(id);
      setAttached((a) => a.filter((x) => x.id !== id));
    } catch {
      setError('Could not delete that document.');
    }
    void refresh();
  }, [client, refresh]);

  return {
    docs, attached, uploading, error, upload, attach, remove,
    detach: (id: string) => setAttached((a) => a.filter((x) => x.id !== id)),
    clearAttached: () => setAttached([]),
    clearError: () => setError(null),
  };
}

/** The Documents panel: every stored document, to reuse in a new message or delete for good. */
export function Documents({ open, onClose, docs, attachedIds, canAttach, onUse, onDelete }: {
  open: boolean;
  onClose: () => void;
  docs: StoredDoc[];
  attachedIds: ReadonlySet<string>;
  canAttach: boolean;
  onUse: (d: StoredDoc) => void;
  onDelete: (id: string) => void;
}) {
  const [confirming, setConfirming] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    setConfirming(null);
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [open, onClose]);
  if (!open) return null;

  return (
    <div className="fixed inset-0 z-40 flex justify-end bg-black/30" onClick={onClose}>
      <section role="dialog" aria-modal="true" aria-labelledby="documents-title" className="flex h-full w-full max-w-md flex-col border-l border-line bg-bg" onClick={(e) => e.stopPropagation()}>
        <header className="flex h-14 items-center gap-2 border-b border-line px-4">
          <h2 id="documents-title" className="text-sm font-semibold">Documents</h2>
          <button onClick={onClose} className="ml-auto grid size-10 place-items-center rounded-lg text-ink-2 hover:bg-raised hover:text-ink" aria-label="Close documents">
            <X size={18} />
          </button>
        </header>
        <p className="border-b border-line px-4 py-3 text-xs text-ink-3">
          Stored encrypted on this machine. A document is always read as untrusted: reusing it runs the full check again, and its contents never count as your own words.
        </p>
        {docs.length === 0 ? (
          <p className="px-4 py-8 text-sm text-ink-2">No documents yet. Attach one with the paperclip next to the message box.</p>
        ) : (
          <ul className="min-h-0 flex-1 divide-y divide-line overflow-y-auto">
            {docs.map((d) => (
              <li key={d.id} className="flex items-center gap-3 px-4 py-3">
                <FileText size={20} className="shrink-0 text-ink-3" aria-hidden />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm text-ink" title={d.name}>{d.name}</p>
                  <p className="text-xs text-ink-3">
                    {d.type.toUpperCase()} · {formatSize(d.size)} · added {new Date(d.added_at).toLocaleString()}
                  </p>
                </div>
                {confirming === d.id ? (
                  <div className="flex shrink-0 items-center gap-1">
                    <button onClick={() => { setConfirming(null); onDelete(d.id); }} className="min-h-9 rounded-md bg-bad px-2.5 text-xs font-medium text-white hover:opacity-90">Delete</button>
                    <button onClick={() => setConfirming(null)} className="min-h-9 rounded-md px-2.5 text-xs text-ink-2 hover:bg-raised">Keep</button>
                  </div>
                ) : (
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      disabled={!canAttach || attachedIds.has(d.id)}
                      onClick={() => onUse(d)}
                      className="inline-flex min-h-9 items-center gap-1 rounded-md border border-line px-2.5 text-xs text-ink-2 hover:border-ink-3 hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <Plus size={12} aria-hidden /> {attachedIds.has(d.id) ? 'Attached' : 'Use'}
                    </button>
                    <button onClick={() => setConfirming(d.id)} className="grid size-9 place-items-center rounded-md text-ink-3 hover:bg-raised hover:text-bad" aria-label={`Delete ${d.name}`}>
                      <Trash size={16} />
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
