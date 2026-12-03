/** Client for /api/contacts/* (src/contacts.ts), and the hook the Contacts tab and the chat commands share. */
import { useCallback, useEffect, useMemo, useState } from 'react';

export type Provenance = 'ADDRESS_BOOK' | 'ADDRESS_BOOK_FROM_EXTERNAL';

export interface Contact {
  contact_id: string;
  label: string;
  address: string;
  provenance: Provenance;
  added_at: string;
}

export interface SavePreview {
  label: string;
  address: string;
  groups: string[];
  provenance: Provenance;
  warnings: Array<{ code: string; message: string }>;
}

/** A refusal from the server: a stable code and a message saying what is wrong. */
export class ContactError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const FALLBACK: Record<number, string> = {
  409: 'A request is running. Contacts can change once it finishes.',
  400: 'The server could not read that.',
};

export function contactsApi(token: string) {
  const post = async <T>(route: string, body: unknown = {}): Promise<T> => {
    let res: Response;
    try {
      res = await fetch(`/api/contacts/${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-ef-token': token },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new ContactError(0, 'offline', 'Could not reach the local server.');
    }
    const json = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
    if (!res.ok) throw new ContactError(res.status, json.error ?? 'error', json.message ?? FALLBACK[res.status] ?? 'That did not work. Nothing was changed.');
    return json as T;
  };
  type Listing = { chain_id: number; contacts: Contact[] };
  return {
    list: () => post<Listing & { renamed: Array<{ from: string; to: string }> }>('list'),
    preview: (label: string, address: string, pasted: boolean) => post<{ preview: SavePreview }>('save', { label, address, pasted, confirm: false }).then((r) => r.preview),
    save: (label: string, address: string, pasted: boolean) => post<Listing & { contact: Contact }>('save', { label, address, pasted, confirm: true }),
    rename: (contact_id: string, label: string) => post<Listing & { contact: Contact }>('rename', { contact_id, label }),
    remove: (contact_id: string) => post<Listing>('delete', { contact_id }),
  };
}

export type ContactsClient = ReturnType<typeof contactsApi>;

/** A to Z by name, ignoring case and accents, with numbers in order ("Morgan 2" before "Morgan 10"). */
export const byName = (list: readonly Contact[]): Contact[] =>
  [...list].sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base', numeric: true }));

/** The book as the page knows it. Every change returns the new list, so the tab and /contacts never go stale. */
export function useContacts(token: string | null) {
  const client = useMemo(() => (token ? contactsApi(token) : null), [token]);
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [loaded, setLoaded] = useState(false);
  // Names the server renamed when it loaded the book (older names with spaces or other characters). It sends them once.
  const [renamed, setRenamed] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!client) return [];
    const r = await client.list();
    if (r.renamed.length) setRenamed(`Contact names now use only letters, digits and _, so these were renamed: ${r.renamed.map((x) => `${x.from} → ${x.to}`).join(', ')}.`);
    const sorted = byName(r.contacts);
    setContacts(sorted);
    setLoaded(true);
    return sorted;
  }, [client]);

  useEffect(() => { void refresh().catch(() => undefined); }, [refresh]);

  const ops = useMemo(() => client && {
    preview: client.preview,
    save: async (label: string, address: string, pasted: boolean) => { const r = await client.save(label, address, pasted); setContacts(byName(r.contacts)); return r.contact; },
    rename: async (id: string, label: string) => { const r = await client.rename(id, label); setContacts(byName(r.contacts)); return r.contact; },
    remove: async (id: string) => { const r = await client.remove(id); setContacts(byName(r.contacts)); },
  }, [client]);

  return useMemo(() => ({ contacts, loaded, renamed, refresh, ops }), [contacts, loaded, renamed, refresh, ops]);
}

export type ContactsState = ReturnType<typeof useContacts>;
