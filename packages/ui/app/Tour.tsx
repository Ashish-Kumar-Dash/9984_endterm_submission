import { CaretLeft, CaretRight, HandPointing, Moon, Sun, X } from '@phosphor-icons/react';
import { motion } from 'motion/react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';

/**
 * The guided demo: everything is blurred except one control at a time, and a card points at it saying what it does.
 * Steps run from what people use most to least. A step whose control is not on screen right now (no wallet connected,
 * a panel hidden, Sepolia-only menus on Anvil) is skipped. Reads the page only; it changes nothing.
 */

interface Step { target: string; title: string; text: string }

/** Most used first. `target` is a CSS selector; header controls carry data-tour attributes (App.tsx). */
export const TOUR_STEPS: readonly Step[] = [
  { target: '#composer', title: 'Say what you want', text: 'Type a request in plain words, like "send 0.001 ETH to Alice". Pasted text is highlighted and treated as untrusted. Tab fills in a sample, Enter sends.' },
  { target: '[aria-label="Send"]', title: 'Send', text: 'Sends your message through the checks. Nothing is signed yet: you always see a review card first.' },
  { target: '[data-tour="model"]', title: 'The model', text: 'The language model that reads your words, and where it runs: green on this computer, amber when prompts leave it.' },
  { target: '[data-tour="wallet"]', title: 'Your wallet', text: 'Connect a wallet here. Once connected, the 0x button shows your full address and copies it.' },
  { target: '[data-tour="pipeline"]', title: 'The pipeline', text: 'Every check for the selected request, live: green done, amber waiting for you, red stopped. Click a line to see what was recorded.' },
  { target: '[role="tab"][title="Contacts"]', title: 'Contacts', text: 'Save people once, then pay them by name. Contacts are sorted A to Z; a pasted address is marked and checked again on every payment.' },
  { target: '[role="tab"][title="History"]', title: 'History', text: 'Every transaction you approved, with its status. The Statement button gives a month-by-month statement to download.' },
  { target: '[data-tour="gas"]', title: 'Gas speed', text: 'Slow, Medium or Fast for the next transaction. It never changes the recipient or the amount.' },
  { target: '[data-tour="balance"]', title: 'Balance', text: 'Your ETH balance. Click it for every token and how much of each daily limit is left.' },
  { target: '[title="Attach a document"]', title: 'Attach an invoice', text: 'Add a PDF, HTML, text, Markdown or CSV file and say what to do with it, like "pay this invoice".' },
  { target: '[data-tour="clear"]', title: 'Clear chat', text: 'Empties the conversation on screen. Your History keeps every transaction.' },
  { target: '[role="tab"][title="Session"]', title: 'This session', text: 'The requests in this conversation, newest first. Name the session, search it, or jump to a request.' },
  { target: '[role="tab"][title="Documents"]', title: 'Documents', text: 'Files you attached, stored encrypted on this computer. Use one again or delete it.' },
  { target: '[role="tab"][title="Audit"]', title: 'Audit log', text: 'What the app did for each request: proposed, authorised, signed, and what left this computer. The hash chain is checked every time.' },
  { target: '[data-tour="network"]', title: 'Network', text: 'The chain you are on. When switching is allowed, pick Anvil or Sepolia here; the server restarts on the other chain.' },
  { target: '[data-tour="layer"]', title: 'How reads are checked', text: 'Tier 1 verifies reads with a light client; Tier 2 asks two providers and refuses if they disagree.' },
  { target: '[data-tour="settings"]', title: 'Settings', text: 'How transactions are signed, limits per token, session permissions, privacy and your own rules.' },
  { target: '[data-tour="manual"]', title: 'User manual', text: 'The full guide, as a book you can page through.' },
  { target: '[data-tour="theme"]', title: 'Light or dark', text: 'Switches the theme. It is remembered in this browser.' },
  { target: '[data-tour="left-toggle"]', title: 'Side panel', text: 'Hides or shows the left panel. Its X does the same.' },
  { target: '[data-tour="right-toggle"]', title: 'Pipeline panel', text: 'Hides or shows the pipeline on the right.' },
  { target: '[data-tour="disconnect"]', title: 'Disconnect', text: 'Forgets the connected wallet account here. Not possible while a request runs.' },
  { target: '[data-tour="demo"]', title: 'Replay this demo', text: 'Open this tour again any time from here.' },
];

const PAD = 6;
const GAP = 14;
const CARD_W = 340;
const GLIDE = { duration: 0.38, ease: [0.22, 1, 0.36, 1] as const };

interface Box { top: number; left: number; width: number; height: number }

/** The visible element for a step, or null when it is missing, hidden or has no size. */
function find(selector: string): HTMLElement | null {
  for (const el of document.querySelectorAll<HTMLElement>(selector)) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden') return el;
  }
  return null;
}

/** Where the card goes: below, else above, else beside a tall target; always inside the window. */
export function placeCard(hole: Box, card: { w: number; h: number }, view: { w: number; h: number }): { left: number; top: number; side: 'below' | 'above' | 'left' | 'right' } {
  const clampX = (x: number) => Math.min(Math.max(12, x), view.w - card.w - 12);
  const clampY = (y: number) => Math.min(Math.max(12, y), view.h - card.h - 12);
  const below = view.h - (hole.top + hole.height);
  if (hole.height < view.h * 0.55) {
    if (below >= card.h + GAP + 12) return { side: 'below', top: hole.top + hole.height + GAP, left: clampX(hole.left + hole.width / 2 - card.w / 2) };
    if (hole.top >= card.h + GAP + 12) return { side: 'above', top: hole.top - GAP - card.h, left: clampX(hole.left + hole.width / 2 - card.w / 2) };
  }
  const mid = clampY(hole.top + hole.height / 2 - card.h / 2);
  if (hole.left >= card.w + GAP + 12) return { side: 'left', top: mid, left: hole.left - GAP - card.w };
  return { side: 'right', top: mid, left: Math.min(hole.left + hole.width + GAP, view.w - card.w - 12) };
}

export function Tour({ open, onClose, theme, onToggleTheme }: { open: boolean; onClose: () => void; theme: 'light' | 'dark'; onToggleTheme: (e: MouseEvent<HTMLButtonElement>) => void }) {
  const [steps, setSteps] = useState<Step[]>([]);
  const [i, setI] = useState(0);
  const [hole, setHole] = useState<Box | null>(null);
  const [cardH, setCardH] = useState(200);
  const card = useRef<HTMLDivElement>(null);
  const closeFn = useRef(onClose);
  closeFn.current = onClose;

  // The steps whose controls are on screen, worked out when the tour opens (after the panels have opened).
  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => { setSteps(TOUR_STEPS.filter((s) => find(s.target))); setI(0); }, 120);
    return () => clearTimeout(t);
  }, [open]);

  const step = steps[i];
  const measure = useCallback(() => {
    if (!step) return setHole(null);
    const el = find(step.target);
    if (!el) return setHole(null);
    const r = el.getBoundingClientRect();
    setHole({ top: r.top - PAD, left: r.left - PAD, width: r.width + PAD * 2, height: r.height + PAD * 2 });
  }, [step]);
  useEffect(() => {
    if (!open) return;
    measure();
    addEventListener('resize', measure);
    return () => removeEventListener('resize', measure);
  }, [open, measure]);
  // The card's real height, after every render (it changes with the text), so it is placed clear of the target.
  useLayoutEffect(() => {
    const h = card.current?.offsetHeight;
    if (h && h !== cardH) setCardH(h);
  });

  const next = useCallback(() => (i + 1 < steps.length ? setI(i + 1) : closeFn.current()), [i, steps.length]);
  const prev = useCallback(() => setI((n) => Math.max(0, n - 1)), []);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeFn.current();
      else if (e.key === 'ArrowRight') next();
      else if (e.key === 'ArrowLeft') prev();
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [open, next, prev]);

  if (!open || !step || !hole) return null;
  const view = { w: innerWidth, h: innerHeight };
  const cw = Math.min(CARD_W, view.w - 24);
  const pos = placeCard(hole, { w: cw, h: cardH }, view);
  // The pointer on the card's edge, aimed at the middle of the target.
  const arrow = pos.side === 'below' || pos.side === 'above'
    ? { left: Math.min(Math.max(18, hole.left + hole.width / 2 - pos.left - 7), cw - 32), top: pos.side === 'below' ? -7 : cardH - 7 }
    : { top: Math.min(Math.max(18, hole.top + hole.height / 2 - pos.top - 7), cardH - 32), left: pos.side === 'right' ? -7 : cw - 7 };
  const veil = 'pointer-events-none absolute bg-black/50 backdrop-blur-[3px]';
  const bottom = hole.top + hole.height;
  const right = hole.left + hole.width;

  return (
    <div className="fixed inset-0 z-[60]" role="dialog" aria-modal="true" aria-label="App demo">
      {/* A click anywhere outside the card ends the demo, the highlighted control included (so it is not pressed by accident). */}
      <div className="absolute inset-0" onClick={onClose} aria-hidden />
      {/* Four blurred panes around the target, so the target itself stays sharp and clickable-looking. */}
      <motion.div className={veil} initial={false} animate={{ top: 0, left: 0, width: view.w, height: Math.max(0, hole.top) }} transition={GLIDE} />
      <motion.div className={veil} initial={false} animate={{ top: bottom, left: 0, width: view.w, height: Math.max(0, view.h - bottom) }} transition={GLIDE} />
      <motion.div className={veil} initial={false} animate={{ top: hole.top, left: 0, width: Math.max(0, hole.left), height: hole.height }} transition={GLIDE} />
      <motion.div className={veil} initial={false} animate={{ top: hole.top, left: right, width: Math.max(0, view.w - right), height: hole.height }} transition={GLIDE} />
      <motion.div
        className="pointer-events-none absolute rounded-xl ring-2 ring-accent shadow-[0_0_0_6px_color-mix(in_oklab,var(--accent)_25%,transparent)]"
        initial={false}
        animate={{ top: hole.top, left: hole.left, width: hole.width, height: hole.height }}
        transition={GLIDE}
      />

      <motion.div
        ref={card}
        key={i}
        initial={{ opacity: 0, y: pos.side === 'above' ? -8 : 8 }}
        animate={{ opacity: 1, y: 0, top: pos.top, left: pos.left }}
        transition={{ ...GLIDE, opacity: { duration: 0.25 } }}
        style={{ width: cw, top: pos.top, left: pos.left }}
        className="absolute rounded-2xl border border-line bg-panel p-4 text-ink shadow-2xl"
        role="document"
        aria-live="polite"
      >
        <span className="absolute size-3.5 rotate-45 border border-line bg-panel" style={{ ...arrow, clipPath: pos.side === 'below' ? 'polygon(0 0,100% 0,0 100%)' : pos.side === 'above' ? 'polygon(100% 0,100% 100%,0 100%)' : pos.side === 'right' ? 'polygon(0 0,0 100%,100% 100%)' : 'polygon(0 0,100% 0,100% 100%)' }} aria-hidden />
        <div className="flex items-center gap-2">
          <span className="grid size-7 place-items-center rounded-lg bg-accent text-on-accent" aria-hidden><HandPointing size={16} weight="bold" /></span>
          <p className="font-mono text-[11px] tracking-[0.12em] text-ink-3 uppercase">Step {i + 1} of {steps.length}</p>
          <button onClick={onToggleTheme} className="ml-auto grid size-8 place-items-center rounded-lg text-ink-2 hover:bg-raised hover:text-ink" aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`} title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}>
            {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
          </button>
          <button onClick={onClose} className="grid size-8 place-items-center rounded-lg text-ink-2 hover:bg-raised hover:text-ink" aria-label="Close the demo">
            <X size={16} />
          </button>
        </div>
        <h2 className="mt-3 text-base font-semibold tracking-[-0.01em]">{step.title}</h2>
        <p className="mt-1 text-sm leading-relaxed text-ink-2">{step.text}</p>
        <div className="mt-3 h-1 overflow-hidden rounded-full bg-raised" aria-hidden>
          <motion.div className="h-full origin-left rounded-full bg-accent" initial={false} animate={{ scaleX: (i + 1) / steps.length }} transition={GLIDE} />
        </div>
        <div className="mt-4 flex items-center justify-between gap-2">
          <button onClick={prev} disabled={i === 0} className="inline-flex min-h-10 items-center gap-1.5 rounded-xl border border-line px-3 text-sm text-ink hover:bg-raised disabled:opacity-40">
            <CaretLeft size={14} aria-hidden /> Previous
          </button>
          <button onClick={next} autoFocus className="inline-flex min-h-10 items-center gap-1.5 rounded-xl bg-accent px-4 text-sm font-medium text-on-accent hover:opacity-90">
            {i + 1 < steps.length ? <>Next <CaretRight size={14} aria-hidden /></> : 'Finish'}
          </button>
        </div>
      </motion.div>
    </div>
  );
}
