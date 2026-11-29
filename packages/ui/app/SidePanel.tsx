import { AddressBook, Bell, ChatsCircle, ClockCounterClockwise, Files, ListChecks, X } from '@phosphor-icons/react';
import { useEffect, useRef, type ReactNode } from 'react';

export type PanelTab = 'session' | 'contacts' | 'reminders' | 'history' | 'documents' | 'audit';

const TABS: Array<{ id: PanelTab; label: string; icon: ReactNode }> = [
  { id: 'session', label: 'Session', icon: <ChatsCircle size={16} aria-hidden /> },
  { id: 'contacts', label: 'Contacts', icon: <AddressBook size={16} aria-hidden /> },
  { id: 'reminders', label: 'Reminders', icon: <Bell size={16} aria-hidden /> },
  { id: 'history', label: 'History', icon: <ClockCounterClockwise size={16} aria-hidden /> },
  { id: 'documents', label: 'Documents', icon: <Files size={16} aria-hidden /> },
  { id: 'audit', label: 'Audit', icon: <ListChecks size={16} aria-hidden /> },
];

const TAB_KEY = 'acl.panelTab';

/** The last tab the user had open, remembered in this browser only. */
export function initialPanelTab(): PanelTab {
  try {
    const t = localStorage.getItem(TAB_KEY);
    if (t === 'session' || t === 'contacts' || t === 'reminders' || t === 'history' || t === 'documents' || t === 'audit') return t;
  } catch { /* storage blocked */ }
  return 'contacts';
}

export function rememberPanelTab(t: PanelTab): void {
  try { localStorage.setItem(TAB_KEY, t); } catch { /* not critical */ }
}

/**
 * The panel on the left: Contacts, History, Documents and the Audit log. Docked (wide screens) it is a column of the page with a drag
 * edge (`edge`); otherwise a dialog over the chat, closed by Escape or the backdrop.
 */
export function SidePanel({ open, docked, tab, onTab, onClose, dueReminders = 0, edge, children }: {
  open: boolean;
  docked: boolean;
  tab: PanelTab;
  onTab: (t: PanelTab) => void;
  onClose: () => void;
  dueReminders?: number;
  edge?: ReactNode;
  children: ReactNode;
}) {
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open || docked) return;
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [open, docked, onClose]);
  if (!open) return null;

  const body = (
    <>
        {/* Sized by the panel, not the screen: narrower, only the open tab keeps its label; narrowest, icons only (labels stay for screen readers). */}
        <header className="@container flex h-14 shrink-0 items-center gap-1 border-b border-line px-2">
          <div role="tablist" aria-label="Panel" className="flex min-w-0 flex-1 gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {TABS.map((t) => (
              <button
                key={t.id}
                role="tab"
                aria-selected={tab === t.id}
                onClick={() => onTab(t.id)}
                title={t.label}
                className={`inline-flex min-h-10 min-w-9 shrink-0 items-center justify-center gap-1.5 rounded-lg px-2 text-sm ${tab === t.id ? 'bg-raised font-medium text-ink' : 'text-ink-2 hover:bg-raised/60 hover:text-ink'}`}
              >
                {t.icon}
                <span className={tab === t.id ? 'sr-only @[20rem]:not-sr-only' : 'sr-only @[30rem]:not-sr-only'}>{t.label}</span>
                {t.id === 'reminders' && dueReminders > 0 && (
                  <span className="ml-0.5 inline-flex min-w-4 items-center justify-center rounded-full bg-warn px-1 text-[10px] leading-4 font-semibold text-bg tabular-nums">
                    {dueReminders}
                  </span>
                )}
              </button>
            ))}
          </div>
          {/* Docked, it hides the column; the header's panel button brings it back. */}
          <button ref={closeRef} onClick={onClose} className="grid size-9 shrink-0 place-items-center rounded-lg text-ink-2 hover:bg-raised hover:text-ink" aria-label="Hide panel" title={docked ? 'Hide the panel (bring it back with the button at the top left)' : 'Close'}>
            <X size={16} />
          </button>
        </header>
        <div role="tabpanel" className="scroll-thin min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4">
          {children}
        </div>
    </>
  );

  if (docked) {
    return (
      <section aria-label="Contacts, history and documents" className="panel-in relative flex min-h-0 flex-col border-r border-line bg-panel/30">
        {body}
        {edge}
      </section>
    );
  }
  return (
    <div className="fixed inset-0 z-40 flex justify-start bg-black/30" onClick={onClose}>
      <section role="dialog" aria-modal="true" aria-label="Contacts, history and documents" className="flex h-full w-full max-w-[440px] flex-col border-r border-line bg-bg shadow-xl" onClick={(e) => e.stopPropagation()}>
        {body}
      </section>
    </div>
  );
}
