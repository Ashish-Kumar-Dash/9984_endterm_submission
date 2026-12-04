import {
  Bell, BookOpen, CaretLeft, CaretRight, ChatCircleText, CheckCircle, CurrencyEth, Eye, FlowArrow, GearSix, Handshake, Layout, ListBullets,
  ListNumbers, Moon, Palette, PaperPlaneTilt, Plugs, Question, Receipt, Robot, ShieldWarning, SidebarSimple, SlidersHorizontal, TerminalWindow,
  Sun, Wrench, X, type Icon,
} from '@phosphor-icons/react';
import { motion } from 'motion/react';
import { useCallback, useEffect, useId, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from 'react';

/**
 * The user manual, as a magazine you turn like a book: a cover, an "Inside" page, then one chapter per page, each with a
 * coloured masthead band over its article. Every feature of the app is covered. Static text only; it changes nothing and calls no
 * API. Keep it in step with the components it describes.
 */

const Code = ({ children }: { children: ReactNode }) => <code className="rounded bg-raised px-1 py-0.5 font-mono text-[12px] text-ink">{children}</code>;
const Kbd = ({ children }: { children: ReactNode }) => <kbd className="rounded border border-line bg-panel px-1.5 py-0.5 font-mono text-[11px] text-ink shadow-[0_1px_0_var(--line)]">{children}</kbd>;
const Ok = ({ children }: { children: ReactNode }) => <span className="font-medium text-ok">{children}</span>;
const Warn = ({ children }: { children: ReactNode }) => <span className="font-medium text-warn">{children}</span>;
const Bad = ({ children }: { children: ReactNode }) => <span className="font-medium text-bad">{children}</span>;

interface Chapter {
  id: string;
  /** Masthead: the small line beside the number, the headline, the icon. */
  kicker: string;
  title: string;
  icon: Icon;
  /** Article: the standfirst, then any of examples, steps, a visual, a pull quote and short tips. */
  deck: ReactNode;
  quote?: string;
  steps?: ReactNode[];
  examples?: string[];
  visual?: ReactNode;
  tips?: Array<[string, ReactNode]>;
}

const Swatch = ({ tone, label, text }: { tone: string; label: string; text: string }) => (
  <li className="flex items-center gap-3">
    <span className={`size-9 shrink-0 rounded-lg ${tone}`} aria-hidden />
    <span className="text-sm leading-snug text-ink-2"><span className="block font-semibold text-ink">{label}</span>{text}</span>
  </li>
);

const CHAPTERS: Chapter[] = [
  {
    id: 'tour', kicker: 'Start here', title: 'Your first payment, in seven steps', icon: PaperPlaneTilt,
    deck: <>State what you want in plain words. Every check runs on this computer, and nothing is signed until you approve one exact digest.</>,
    steps: [
      <>Open the link the server printed (it ends in <Code>#token=…</Code>).</>,
      <>Press <b className="text-ink">Connect wallet</b>, at the top right.</>,
      <>Type <Code>send 0.001 ETH to 0x…</Code> and press <Kbd>Enter</Kbd>.</>,
      <>Follow the checks in the <b className="text-ink">Pipeline</b> panel on the right.</>,
      <>Read the <b className="text-ink">Review before signing</b> card.</>,
      <>Press <b className="text-ink">Sign</b>, then confirm in MetaMask.</>,
      <>Wait for <Ok>Sent and checked</Ok>. The payment is also listed in <b className="text-ink">History</b>.</>,
    ],
  },
  {
    id: 'layout', kicker: 'Layout', title: 'The three panels', icon: Layout,
    deck: <>The left panel holds your records, the centre holds the conversation, and the right panel shows the checks for the selected request.</>,
    quote: 'Each side panel closes with its X. The buttons at the top corners open it again.',
    tips: [
      ['Left panel', 'Session, Contacts, Reminders, History, Documents and Audit. Drag its edge to resize it.'],
      ['Centre', 'Your requests, the app’s replies, review cards and the message box.'],
      ['Right panel', 'The pipeline trace of the selected request. Drag its edge to resize it.'],
      ['On a phone', 'The panels open as a drawer, and Chat and Trace tabs appear under the header.'],
      ['Clear chat', 'At the top left of the chat. It empties the conversation on screen; History keeps every transaction.'],
    ],
  },
  {
    id: 'header', kicker: 'Header', title: 'What the header shows', icon: SlidersHorizontal,
    deck: <>The labels in the header are coloured by meaning: <Ok>green is in order</Ok>, <Warn>amber needs your attention</Warn>, <Bad>red is a problem</Bad>.</>,
    tips: [
      ['Network', 'The chain you are on. Where switching is allowed it is a menu; switching restarts the server.'],
      ['Not connected', 'Shown when the public nodes do not answer. Requests wait, and the app retries by itself.'],
      ['MetaMask', 'Gateway (green) when MetaMask reads through this computer, own RPC (amber) otherwise. Click it to check again.'],
      ['Model', 'The language model in use. Green means it runs on this computer.'],
      ['Stubbed', 'Test components are running in place of real ones. Hover over it for the list.'],
      ['Tor', 'Tor connected (green), or Tor unreachable (red): requests then fail and nothing is sent directly.'],
      ['Balance', 'Click it for your address, every token balance and what is left of each limit for the last 24 hours.'],
      ['Icons', 'Disconnect, the i (a guided tour of every button), this manual, Settings, the theme and the pipeline panel.'],
    ],
  },
  {
    id: 'send', kicker: 'Payments', title: 'Pay a contact or an address', icon: CurrencyEth,
    deck: <>Name a saved contact or write a full <Code>0x</Code> address. ETH and the listed tokens (USDC, WETH, USDT, DAI, LINK, UNI) are supported.</>,
    examples: ['send 0.05 ETH to Alice', 'pay Bob 25 USDC', 'send $5 worth of ETH to Alice'],
    quote: 'Above your per-transaction limit, the app asks you. Above your daily limit, the payment is stopped.',
    tips: [
      ['Dollar amounts', 'You confirm the Chainlink conversion rate before anything is prepared.'],
      ['Limits', 'Set per token in Settings. The balance menu shows what is left for the last 24 hours.'],
    ],
  },
  {
    id: 'compose', kicker: 'Message box', title: 'Typed and pasted text', icon: ChatCircleText,
    deck: <>Pasted text is <mark className="rounded-[3px] bg-paste px-0.5 text-ink underline decoration-paste-line decoration-dotted decoration-2 underline-offset-4">highlighted</mark> and treated as untrusted, even after you edit it.</>,
    quote: 'Typing an address yourself is safer than pasting it.',
    tips: [
      ['Enter', 'Sends the message.'],
      ['Shift + Enter', 'Starts a new line.'],
      ['Tab in an empty box', 'Fills in “send 0.001 ETH to”.'],
      ['Ctrl + Z / Ctrl + Y', 'Undo and redo, including the pasted marks.'],
      ['Up / Down', 'Earlier messages, as in a terminal. They return as pasted text; Down past the newest restores your draft.'],
      ['Paperclip', 'Attaches a document to the message.'],
    ],
  },
  {
    id: 'documents', kicker: 'Documents', title: 'Paying an invoice', icon: Receipt,
    deck: <>Attach a PDF, HTML, text, Markdown or CSV file, or a payment QR code as a PNG or JPEG image (up to 5 MB, three per message), and say what to do with it.</>,
    examples: ['pay this invoice in ETH'],
    steps: [
      'Press the paperclip and choose the file.',
      'Write what to do with it, then send.',
      'If the document names several possible payees, choose one; each choice quotes the document.',
      <>On the review card, values from the document read <Warn>From a document: check it</Warn>. Tick the box once you have checked them.</>,
    ],
    tips: [['Documents tab', 'Files are stored encrypted on this computer. Use attaches one again; the bin deletes it.']],
  },
  {
    id: 'approve', kicker: 'Allowances', title: 'Approve, revoke, or ask first', icon: Handshake,
    deck: <>Let a contract spend a bounded amount of a token, remove that allowance, or ask about a payment without sending it.</>,
    examples: ['approve 0x…8BA3 to spend 50 USDC', 'revoke the USDC approval for 0x…8BA3', 'explain sending 0.05 ETH to Alice'],
    quote: 'A request to explain, a “maybe” or a correction is only prepared: you still press Sign this request. A question about a later time or a condition asks you first.',
    tips: [
      ['Not a single payment', '“Never send…”, “every week”, “half my ETH” and “a few USDC” lead to a question, never a guess.'],
      ['Full addresses', 'Write the whole 0x address. The short forms on this page only save space.'],
    ],
  },
  {
    id: 'lists', kicker: 'Several payments', title: 'Paying several people', icon: ListNumbers,
    deck: <>Write a list such as <Code>send 1 USDC to Alice and 2 USDC to Bob</Code>. A checklist shows the payments; press Proceed, and each one gets its own review and signature, in turn.</>,
    visual: (
      <ol className="flex flex-col gap-1.5 rounded-xl bg-raised p-4 font-mono text-[13px]">
        <li><span className="text-ok">✓</span> <span className="text-ink-3">1 USDC to Alice</span></li>
        <li className="text-ink">→ 2 USDC to Bob</li>
        <li className="text-ink-3">· 3 USDC to Carol</li>
      </ol>
    ),
    tips: [
      ['The marks', '✓ done, → in progress, · waiting, × not started because an earlier one was rejected.'],
      ['Smart accounts', 'With a MetaMask smart account, the payments are sent as one transaction, all or nothing.'],
    ],
  },
  {
    id: 'review', kicker: 'Review', title: 'Read before you sign', icon: Eye,
    deck: <>The review card shows exactly what your wallet will be asked to sign. The app never reformats a value it did not receive.</>,
    visual: (
      <div className="rounded-xl bg-raised p-4">
        <p className="text-[11px] tracking-wide text-ink-3 uppercase">Approval digest</p>
        <p className="mt-2 flex flex-wrap gap-x-2.5 gap-y-1 font-mono text-[13px]"><span className="rounded bg-accent px-1 text-on-accent">c38e11ff</span><span className="text-ink-2">4b29cf95</span><span className="text-ink-2">21d306bc</span><span className="text-ink-3">…</span></p>
        <p className="mt-2 text-xs text-ink-2">The highlighted group is repeated on the Sign button. Check that they match.</p>
      </div>
    ),
    tips: [
      ['Where it came from', <><Ok>From your request</Ok> or a typed contact; <Warn>pasted or from a document</Warn>; grey when set by the app.</>],
      ['The verdict', 'The policy’s decision, with the rules that applied.'],
      ['Warnings', 'Amber lines, for example a first-time recipient or an address that resembles a contact.'],
      ['Fee', 'Estimated at your gas speed and refreshed regularly. It is not part of what you approve.'],
      ['Confirm again', 'If one of your preferences requires it, Sign asks you once more.'],
    ],
  },
  {
    id: 'questions', kicker: 'Questions', title: 'When the app asks you', icon: Question,
    deck: <>If a name, amount, token or address is unclear, the app offers choices as buttons, together with Cancel.</>,
    quote: 'A 64-character hex value can be a transaction hash or a private key. Only you can say which.',
    tips: [
      ['Hash or key?', 'Yes uses it as a transaction hash. No forgets the whole message.'],
      ['Conversion rate', 'For a dollar amount: Confirm conversion, or Cancel.'],
    ],
  },
  {
    id: 'help', kicker: 'Help', title: 'Help, explanations and retrying', icon: BookOpen,
    deck: <>Ask how to do something, or why a request stopped, in the same message box. Help answers from this manual and never signs anything.</>,
    examples: ['how do I add a contact?', 'why?', 'R5'],
    tips: [
      ['Why?', 'Explains your last request from its codes. Asked while the app is asking you something, it explains the question, which stays open.'],
      ['A code alone', 'Type a code such as R5 to read what it means.'],
      ['Click for more info', 'Under every error: the reason code, the rules and the last steps recorded.'],
      ['Retry', 'Runs a stopped or failed request once more as a new request, checked again. It always ends on the review card.'],
    ],
  },
  {
    id: 'safety', kicker: 'Protection', title: 'What is stopped, and why', icon: ShieldWarning,
    deck: <>Recovery phrases and private keys are blocked before any model sees them, and removed from the page.</>,
    quote: 'Red means the request stopped and nothing was signed. Amber means it needs you.',
    tips: [
      ['Try it', 'Press “Test the secret blocker” on the start screen.'],
      ['Look-alikes', 'An address or site that resembles a contact is named.'],
      ['Limits', 'Raising a limit asks you to confirm the new values.'],
      ['Your rules', 'Preferences such as “never pay Morgan any ETH” stop matching payments.'],
      ['More info', 'Under every error: the reason code, what it means and the last steps.'],
    ],
  },
  {
    id: 'after', kicker: 'After signing', title: 'After you press Sign', icon: CheckCircle,
    deck: <>Confirm in MetaMask, and check its recipient and amount against what you asked for: MetaMask’s screen comes from your wallet, not from this app. Once the transaction is mined you see <Ok>Sent and checked</Ok>, meaning the mined transaction matched what you approved.</>,
    tips: [
      ['Hash', 'Copy it, or open it in the block explorer.'],
      ['New address', 'One click saves it as a contact.'],
      ['Privacy receipt', 'Under each reply: every outside party the request reached, and what each one saw.'],
      ['Stop waiting', 'After reloading the page during a MetaMask prompt, reject the old prompt in MetaMask, then press Stop waiting.'],
      ['Failures', 'Rejected, wrong network, timed out, reverted or mismatched: each one says what happened.'],
    ],
  },
  {
    id: 'pipeline', kicker: 'Checks', title: 'The eight checks', icon: FlowArrow,
    deck: <>Sanitise, Understand, Policy, Build, Verify, Your approval, Sign, On chain. Click the coloured bar above any reply to see its trace.</>,
    visual: (
      <ul className="grid grid-cols-1 gap-2.5 @md:grid-cols-2">
        <Swatch tone="bg-ok" label="Done" text="the check passed" />
        <Swatch tone="bg-ink-2" label="Running" text="the check is in progress" />
        <Swatch tone="bg-warn" label="Waiting for you" text="approve or answer" />
        <Swatch tone="bg-bad" label="Stopped here" text="the request ended" />
      </ul>
    ),
    tips: [
      ['Event lines', 'Click one to see the recorded data. Times are in milliseconds from the start.'],
      ['stub tag', 'The line came from a test component.'],
    ],
  },
  {
    id: 'panel', kicker: 'Records', title: 'The six tabs of the side panel', icon: SidebarSimple,
    deck: <>Everything is stored encrypted on this computer. Nothing is looked up from a block explorer.</>,
    tips: [
      ['Session', 'This conversation, newest first. Name it, search it, or go to a request.'],
      ['Contacts', <>Save, rename or delete contacts, or click one to write its name. <Warn>Pasted</Warn> addresses ask for a check on every payment.</>],
      ['Reminders', 'Payment reminders, with Pay now when one is due.'],
      ['History', <><Ok>Confirmed</Ok>, <Warn>Mined, not checked</Warn>, Pending or <Bad>Failed</Bad>. It can be searched, and Statement gives a monthly statement.</>],
      ['Documents', 'Use attaches a document again; the bin deletes it.'],
      ['Audit', <>Proposed, <Ok>authorised</Ok>, <Ok>signed</Ok>, <Warn>left this computer</Warn>. The hash chain is checked each time. This is the app’s own record; what was actually sent is on chain.</>],
    ],
  },
  {
    id: 'reminders', kicker: 'Reminders', title: 'Payment reminders', icon: Bell,
    deck: <>Ask the app to remind you of a payment. It is saved on this computer and never signed automatically.</>,
    examples: ['remind me to pay 0.05 ETH to Alice tomorrow', 'remind me to pay Alice tomorrow'],
    steps: [
      'Type the reminder. The app shows Save payment reminder? with the recipient, amount and due time.',
      'Press Save reminder, Change date/time, or Cancel.',
      'When it is due, open the Reminders tab and press Pay now (or Pay early before then).',
      'The payment goes through every check and ends on the review card, as any other payment does.',
    ],
    tips: [
      ['No amount', 'The amount is optional; the app asks for it when you pay.'],
      ['Desktop alerts', 'Shows a browser notification when a reminder is due while the page is open.'],
      ['+1h, Edit, bin', 'Postpone it by an hour, change it, or dismiss it.'],
    ],
  },
  {
    id: 'commands', kicker: 'Commands', title: 'Four chat commands', icon: TerminalWindow,
    deck: <>Commands run in the page. They never reach a model or the audit log.</>,
    visual: (
      <div className="flex flex-col gap-2 rounded-xl bg-cover p-4 font-mono text-[13px] text-white">
        <p><span className="text-accent-soft">/save</span> Alice 0x1234…abcd</p>
        <p><span className="text-accent-soft">/contacts</span></p>
        <p><span className="text-accent-soft">/forget</span> Alice</p>
        <p><span className="text-accent-soft">/help</span></p>
      </div>
    ),
    tips: [['Names', 'A letter first, then letters, digits and _ only (no spaces), up to 32 characters. Write John_Doe; “john doe” in a request finds it.']],
  },
  {
    id: 'settings', kicker: 'Settings', title: 'Settings', icon: GearSix,
    deck: <>Open the gear, change what you need and press Save. Changes apply from your next request.</>,
    tips: [
      ['Default wallet', 'Which wallet Connect opens, or Ask every time.'],
      ['Gas speed', 'Slow, Medium or Fast for the next transaction. It never changes the recipient or the amount.'],
      ['Signing', 'Confirm every transaction, sign small amounts automatically, or sign automatically within your limits.'],
      ['Session permissions', 'Grant one in the chat, then fund the session key, return its ETH, Revoke, or save a revoke kit.'],
      ['Limits', <>Per transaction and per day (the last 24 hours). <Ok>Left</Ok> shows what remains; a token with <Warn>no limit</Warn> is stopped.</>],
      ['Privacy', 'Where the model runs, Tor, MetaMask’s route, timing jitter, request text in the audit log, and simulation.'],
      ['Independence check', 'Which parts of the app run on this computer, which rely on an outside service, and how to change that.'],
      ['Model hardware', 'CPU or GPU. Only the speed changes.'],
      ['Your preferences', 'Block or ask twice, for one contact, address or anyone, one token or any, optionally above an amount in one payment. Nothing else (per-day totals, dates, “only pay…”, dollar amounts) can be kept. Press Check and read the plain-words line before Turn this on.'],
    ],
  },
  {
    id: 'gateway', kicker: 'MetaMask', title: 'Routing MetaMask through this computer', icon: Plugs,
    deck: <>The app reads the chain through a gateway on this computer, <Code>http://127.0.0.1:8545</Code>. MetaMask can use it too.</>,
    steps: [
      'In MetaMask, open the network menu and choose Edit on Sepolia.',
      <>Add the RPC URL <Code>http://127.0.0.1:8545</Code> and select it.</>,
      <>Click the MetaMask label in the header until it reads gateway and turns <Ok>green</Ok>.</>,
    ],
    quote: 'With “Only through this computer’s gateway” set, nothing is sent to MetaMask until that check passes.',
  },
  {
    id: 'agents', kicker: 'Outside agents', title: 'Proposals from outside agents', icon: Robot,
    deck: <>Claude Code, Cursor or Codex can propose a transfer through the app’s MCP gateway.</>,
    quote: 'A proposal goes through every check and always waits for you. It is never signed automatically.',
    tips: [['In the chat', 'It appears as “MCP agent proposal: send …”.']],
  },
  {
    id: 'colours', kicker: 'Colours', title: 'The colour code', icon: Palette,
    deck: <>Six colours, each with one meaning throughout the app.</>,
    visual: (
      <ul className="grid grid-cols-1 gap-3 @md:grid-cols-2">
        <Swatch tone="bg-ok" label="Green" text="passed, safe, confirmed" />
        <Swatch tone="bg-warn" label="Amber" text="check this, or waiting for you" />
        <Swatch tone="bg-bad" label="Red" text="stopped, failed, blocked" />
        <Swatch tone="bg-accent" label="Solid green" text="buttons for your next action" />
        <Swatch tone="bg-paste border-b-2 border-dotted border-paste-line" label="Highlight" text="text you pasted" />
        <Swatch tone="bg-raised" label="Grey" text="neutral, or not reached" />
      </ul>
    ),
  },
  {
    id: 'trouble', kicker: 'Troubleshooting', title: 'Common problems', icon: Wrench,
    deck: <>Most messages say what to do. These are the most common ones.</>,
    tips: [
      ['This link has expired', 'The server restarted. Open the new link it printed.'],
      ['The local server is not running', <>Start it, for example with <Code>pnpm app:server</Code>.</>],
      ['The previous request is still running', 'Wait for it to finish, or press Stop waiting on a request left over from before.'],
      ['Not connected', 'The public nodes are not answering. Nothing was sent; try again in a minute.'],
      ['Settings cannot be read', 'Fix the settings file, or press Reset in Settings to restore safe defaults.'],
      ['MetaMask changed networks', 'Switch MetaMask back to the network shown in the header.'],
    ],
  },
];
/** Chapter masthead colourways, in turn: green, cover, pale, paper. */
const TONES = [
  { page: 'bg-accent text-on-accent', icon: 'text-on-accent/85', num: 'text-on-accent/90', kicker: 'text-on-accent/75' },
  { page: 'bg-cover text-white', icon: 'text-accent-soft', num: 'text-accent-soft', kicker: 'text-white/60' },
  { page: 'bg-raised text-ink', icon: 'text-accent', num: 'text-ok', kicker: 'text-ink-3' },
  { page: 'bg-panel text-ink border-b border-line', icon: 'text-accent', num: 'text-ink', kicker: 'text-ink-3' },
] as const;

type Page = { kind: 'cover' } | { kind: 'contents' } | { kind: 'chapter'; n: number };

/** Cover, contents, then one page per chapter, so both pages of a spread carry a chapter. */
const PAGES: Page[] = [{ kind: 'cover' }, { kind: 'contents' }, ...CHAPTERS.map((_, n) => ({ kind: 'chapter' as const, n }))];
if (PAGES.length % 2) throw new Error('the manual needs an even number of pages, so the last spread is full');
const PAGE_OF = (n: number) => 2 + n;

const FLIP_S = 0.9;
const FLIP_EASE = [0.645, 0.045, 0.355, 1] as const;
const two = (n: number) => String(n + 1).padStart(2, '0');

function useNarrow(): boolean {
  const q = '(max-width: 767px)';
  const [narrow, setNarrow] = useState(() => matchMedia(q).matches);
  useEffect(() => {
    const m = matchMedia(q);
    const on = () => setNarrow(m.matches);
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, []);
  return narrow;
}

function Cover() {
  return (
    <div className="scroll-thin flex h-full flex-col overflow-y-auto bg-cover-page p-7 text-cover-ink sm:p-9">
      <p className="flex justify-between font-mono text-[11px] tracking-[0.18em] text-cover-ink/60 uppercase"><span>Heimdall</span><span>Issue 01</span></p>
      <h3 className="mt-3 text-[64px] leading-[0.85] font-semibold tracking-[-0.05em] text-cover-title sm:text-[84px] [@media(max-height:720px)]:text-[56px]">Manual</h3>
      <p className="mt-3 max-w-[24ch] text-lg leading-snug font-medium text-cover-ink">The wallet that only signs what you meant.</p>
      <ul className="mt-auto flex flex-col gap-3 pt-6 [@media(max-height:720px)]:gap-1.5">
        {['Pay a contact or an address', 'Read before you sign', 'The colour code', 'The eight checks'].map((line, i) => (
          <li key={line} className="flex items-baseline gap-3 border-t border-cover-ink/15 pt-3">
            <span className="font-mono text-xs text-cover-title">{two(i)}</span>
            <span className="text-[15px] font-medium">{line}</span>
          </li>
        ))}
      </ul>
      <p className="mt-6 text-[11px] text-cover-ink/55 [@media(max-height:720px)]:hidden">Turn pages with Next, Previous or the arrow keys.</p>
    </div>
  );
}

function Contents({ onJump }: { onJump: (page: number) => void }) {
  return (
    <div className="@container flex h-full flex-col p-7 sm:p-9">
      <h3 className="text-[44px] leading-none font-semibold tracking-[-0.04em] text-ink">Inside</h3>
      <p className="mt-2 text-sm text-ink-2">{CHAPTERS.length} short chapters. Select one to go straight to it.</p>
      <ol className="scroll-thin mt-5 grid min-h-0 flex-1 auto-rows-min grid-cols-1 gap-x-6 overflow-y-auto @md:grid-cols-2">
        {CHAPTERS.map((c, n) => (
          <li key={c.id}>
            <button onClick={() => onJump(PAGE_OF(n))} className="nudge group flex w-full items-baseline gap-3 border-b border-line py-2 text-left">
              <span className="w-6 shrink-0 font-mono text-xs font-medium text-ok">{two(n)}</span>
              <span className="text-sm leading-snug text-ink group-hover:underline group-hover:decoration-accent group-hover:decoration-2 group-hover:underline-offset-4">{c.title}</span>
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
}

/**
 * One chapter on one page: a coloured masthead band (big number, kicker, headline, the chapter's icon bleeding off the
 * edge) over the article, so both pages of every spread carry a chapter.
 */
function ChapterPage({ n }: { n: number }) {
  const c = CHAPTERS[n]!;
  const t = TONES[n % TONES.length]!;
  const I = c.icon;
  return (
    <div className="@container scroll-thin flex h-full flex-col overflow-y-auto">
      <header className={`relative shrink-0 overflow-hidden px-7 pt-6 pb-5 sm:px-8 ${t.page}`}>
        <motion.div className={`absolute -top-3 -right-5 ${t.icon} opacity-90`} whileHover={{ rotate: -10, scale: 1.08 }} transition={{ type: 'spring', stiffness: 200, damping: 12 }} aria-hidden>
          <I size={120} weight="duotone" />
        </motion.div>
        <div className="relative flex items-end gap-4">
          <p className={`text-[64px] leading-[0.78] font-semibold tracking-[-0.06em] ${t.num}`}>{two(n)}</p>
          <p className={`pb-1 font-mono text-[11px] tracking-[0.16em] uppercase ${t.kicker}`}>{c.kicker}</p>
        </div>
        <h3 className="relative mt-3 max-w-[20ch] text-[26px] leading-[1.05] font-semibold tracking-[-0.03em] text-balance">{c.title}</h3>
      </header>
      <div className="px-7 pt-5 pb-9 sm:px-8">
        <p className="text-[16px] leading-snug font-medium tracking-[-0.01em] text-ink text-pretty">{c.deck}</p>
        {c.examples && (
          <ul className="mt-4 flex flex-wrap gap-2">
            {c.examples.map((e) => <li key={e} className="rounded-full bg-accent/25 px-3 py-1 font-mono text-[12px] text-ink ring-1 ring-accent/60">{e}</li>)}
          </ul>
        )}
        {c.steps && (
          <ol className="mt-4 flex flex-col gap-2">
            {c.steps.map((s, i) => (
              <li key={i} className="flex gap-3 text-[13px] leading-relaxed text-ink-2">
                <span className="grid size-6 shrink-0 place-items-center rounded-full bg-ink font-mono text-[11px] font-medium text-bg">{i + 1}</span>
                <span className="pt-0.5">{s}</span>
              </li>
            ))}
          </ol>
        )}
        {c.visual && <div className="mt-4">{c.visual}</div>}
        {c.quote && (
          <blockquote className="relative mt-6 border-l-4 border-accent pl-4">
            <span className="absolute -top-6 -left-1 text-5xl leading-none font-semibold text-accent select-none" aria-hidden>“</span>
            <p className="text-[15px] leading-snug font-semibold tracking-[-0.01em] text-ink text-balance">{c.quote}</p>
          </blockquote>
        )}
        {c.tips && (
          <dl className="mt-5 grid grid-cols-1 gap-x-5 gap-y-3 @md:grid-cols-2">
            {c.tips.map(([lead, text]) => (
              <div key={lead} className="border-t-2 border-ink pt-1.5">
                <dt className="text-[13px] font-semibold text-ink">{lead}</dt>
                <dd className="mt-0.5 text-[12.5px] leading-relaxed text-ink-2">{text}</dd>
              </div>
            ))}
          </dl>
        )}
      </div>
    </div>
  );
}

/**
 * The gutter: pages curve down into the spine (a deep shadow right at the fold, a soft highlight where the paper turns
 * up), and a light falloff toward the outer edge, so a flat page reads as bent paper.
 */
const GUTTER = {
  left: 'linear-gradient(to left, rgb(0 0 0 / 0.30) 0%, rgb(0 0 0 / 0.12) 2.5%, rgb(255 255 255 / 0.10) 6%, rgb(0 0 0 / 0) 14%), linear-gradient(to right, rgb(0 0 0 / 0.06), rgb(0 0 0 / 0) 18%)',
  right: 'linear-gradient(to right, rgb(0 0 0 / 0.32) 0%, rgb(0 0 0 / 0.13) 2.5%, rgb(255 255 255 / 0.10) 6%, rgb(0 0 0 / 0) 14%), linear-gradient(to left, rgb(0 0 0 / 0.06), rgb(0 0 0 / 0) 18%)',
  single: 'linear-gradient(to right, rgb(0 0 0 / 0.22) 0%, rgb(0 0 0 / 0.08) 2%, rgb(0 0 0 / 0) 8%)',
};

/** One page of the book. `side` sets the corners, the gutter and where the folio sits. */
function PageView({ index, side, onJump }: { index: number; side: 'left' | 'right' | 'single'; onJump: (page: number) => void }) {
  const page = PAGES[index];
  const round = side === 'left' ? 'rounded-l-[4px]' : side === 'right' ? 'rounded-r-[4px]' : 'rounded-[4px]';
  if (!page) return <div className={`h-full bg-panel ${round}`} />;
  return (
    <div className={`relative h-full overflow-hidden bg-panel ${round}`}>
      {page.kind === 'cover' ? <Cover /> : page.kind === 'contents' ? <Contents onJump={onJump} /> : <ChapterPage n={page.n} />}
      <div className="paper-grain pointer-events-none absolute inset-0 z-10" aria-hidden />
      <div className="pointer-events-none absolute inset-0 z-10" style={{ backgroundImage: GUTTER[side] }} aria-hidden />
      {page.kind !== 'cover' && (
        <p className={`pointer-events-none absolute bottom-3 z-10 font-mono text-[10px] tabular-nums ${side === 'left' ? 'left-5' : 'right-5'} text-ink-3`}>{index + 1}</p>
      )}
    </div>
  );
}

/**
 * The page block under one side: one paper edge per few pages, offset outward and down, so the side with more pages
 * left is visibly thicker. Alternating paper and line colours read as stacked sheets.
 */
function stack(pages: number, dir: -1 | 1): CSSProperties {
  const n = Math.max(1, Math.min(7, Math.round(pages / 4)));
  const edges = Array.from({ length: n }, (_, i) => `${dir * (i + 1) * 1.6}px ${(i + 1) * 0.9}px 0 ${i % 2 ? 'var(--line)' : 'var(--panel)'}`);
  return { boxShadow: [...edges, `${dir * (n + 2)}px ${n + 4}px 14px rgb(0 0 0 / 0.28)`].join(', ') };
}

type Flip = { dir: 'next' | 'prev'; to: number };

/**
 * The magazine as a book: a hard cover, two pages per spread (one on phones), and a page that turns over the spine in
 * 3D with Next, Previous, the arrow keys or the contents. During a turn the page underneath already shows, as in a real
 * book; reduced motion turns instantly.
 */
export function Manual({ open, onClose, theme, onToggleTheme }: { open: boolean; onClose: () => void; theme: 'light' | 'dark'; onToggleTheme: (e: MouseEvent<HTMLButtonElement>) => void }) {
  const titleId = useId();
  const closeRef = useRef<HTMLButtonElement>(null);
  const narrow = useNarrow();
  const per = narrow ? 1 : 2;
  const [at, setAt] = useState(0);
  const [flip, setFlip] = useState<Flip | null>(null);
  const closeFn = useRef(onClose);
  closeFn.current = onClose;

  const first = narrow ? at : at - (at % 2);
  const canPrev = first > 0;
  const canNext = first + per < PAGES.length;
  const turn = useCallback((dir: 'next' | 'prev') => {
    if (flip) return;
    if (dir === 'next' && canNext) setFlip({ dir, to: first + per });
    if (dir === 'prev' && canPrev) setFlip({ dir, to: first - per });
  }, [flip, canNext, canPrev, first, per]);
  /** From the contents: one turn in the right direction, straight to that page's spread. */
  const jump = useCallback((page: number) => {
    const to = narrow ? page : page - (page % 2);
    if (flip || to === first) return;
    setFlip({ dir: to > first ? 'next' : 'prev', to });
  }, [flip, first, narrow]);

  const turnRef = useRef(turn);
  turnRef.current = turn;
  useEffect(() => {
    if (!open) return;
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeFn.current();
      else if (e.key === 'ArrowRight') turnRef.current('next');
      else if (e.key === 'ArrowLeft') turnRef.current('prev');
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [open]);

  if (!open) return null;

  const done = () => { if (flip) { setAt(flip.to); setFlip(null); } };
  const shade = { opacity: [0, 0.32, 0] };
  const shadeT = { duration: FLIP_S, ease: FLIP_EASE, times: [0, 0.5, 1] };

  // What lies flat while a page turns, and the two faces of the turning leaf.
  let base: [number, number];
  let front = -1;
  let back = -1;
  if (narrow) {
    base = [flip ? (flip.dir === 'next' ? flip.to : first) : first, -1];
    front = flip ? (flip.dir === 'next' ? first : flip.to) : -1;
  } else if (!flip) {
    base = [first, first + 1];
  } else if (flip.dir === 'next') {
    base = [first, flip.to + 1];
    front = first + 1;
    back = flip.to;
  } else {
    base = [flip.to, first + 1];
    front = first;
    back = flip.to + 1;
  }
  const leftPages = first;
  const rightPages = PAGES.length - first - per;
  const label = narrow ? `Page ${first + 1} of ${PAGES.length}` : `Pages ${first + 1}-${first + 2} of ${PAGES.length}`;

  return (
    <div className="fixed inset-0 z-50 grid place-items-center p-3 [perspective:1600px] sm:p-6" role="presentation">
      <div className="absolute inset-0 bg-black/60 backdrop-blur-[3px]" onClick={onClose} aria-hidden />
      <motion.div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        initial={{ opacity: 0, rotateX: 18, y: 30, scale: 0.96 }}
        animate={{ opacity: 1, rotateX: 0, y: 0, scale: 1 }}
        transition={{ type: 'spring', stiffness: 180, damping: 22 }}
        className="relative flex h-[min(900px,calc(100dvh-24px))] w-full max-w-[1120px] flex-col gap-3 sm:h-[min(900px,calc(100dvh-48px))]"
      >
        <div className="flex shrink-0 items-center gap-3 px-1 text-white">
          <BookOpen size={20} aria-hidden />
          <h2 id={titleId} className="text-base font-semibold">User manual</h2>
          <span className="text-xs text-white/70" aria-live="polite">{label}</span>
          <button onClick={onToggleTheme} className="ml-auto grid size-10 place-items-center rounded-lg text-white/80 hover:bg-white/10 hover:text-white" aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`} title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}>
            {theme === 'dark' ? <Sun size={18} /> : <Moon size={18} />}
          </button>
          <button ref={closeRef} onClick={onClose} className="grid size-10 place-items-center rounded-lg text-white/80 hover:bg-white/10 hover:text-white" aria-label="Close the manual">
            <X size={18} />
          </button>
        </div>

        {/* The hard cover (with its own grain), a contact shadow under it, and the page block lying on it. */}
        <div className="relative min-h-0 flex-1">
          <span className="pointer-events-none absolute -bottom-6 left-[6%] h-10 w-[88%] rounded-[50%] bg-black/50 blur-xl" aria-hidden />
          <div className="relative h-full overflow-visible rounded-xl bg-binding px-4 py-3 shadow-[0_30px_60px_-20px_rgb(0_0_0/0.65),inset_0_1px_0_rgb(255_255_255/0.08)] ring-1 ring-cover-edge sm:px-6 sm:py-4">
            <div className="paper-grain pointer-events-none absolute inset-0 rounded-xl" aria-hidden />
            <div className="relative h-full" style={{ perspective: 2400 }}>
              <div className={`grid h-full grid-rows-[minmax(0,1fr)] ${narrow ? 'grid-cols-1' : 'grid-cols-2'}`}>
                {/* Each side bows slightly down into the spine, as an open book's pages do. */}
                <div className="h-full min-h-0 rounded-l-[4px]" style={{ ...(narrow ? stack(PAGES.length - first - 1, 1) : stack(leftPages, -1)), transform: narrow ? undefined : 'perspective(2400px) rotateY(2deg)', transformOrigin: 'right center' }}>
                  <PageView index={base[0]} side={narrow ? 'single' : 'left'} onJump={jump} />
                </div>
                {!narrow && (
                  <div className="h-full min-h-0 rounded-r-[4px]" style={{ ...stack(rightPages, 1), transform: 'perspective(2400px) rotateY(-2deg)', transformOrigin: 'left center' }}>
                    <PageView index={base[1]} side="right" onJump={jump} />
                  </div>
                )}
              </div>
              {!narrow && <span className="pointer-events-none absolute inset-y-0 left-1/2 z-20 w-[2px] -translate-x-1/2 bg-black/30 blur-[1px]" aria-hidden />}

              {flip && narrow && (
                // Phones: the page lifts off the spine edge and turns away, showing the next page beneath (or comes back).
                <motion.div
                  className="absolute inset-0 z-30 origin-left"
                  style={{ transformStyle: 'preserve-3d' }}
                  initial={{ rotateY: flip.dir === 'next' ? 0 : -180 }}
                  animate={{ rotateY: flip.dir === 'next' ? -180 : 0 }}
                  transition={{ duration: FLIP_S, ease: FLIP_EASE }}
                  onAnimationComplete={done}
                >
                  <div className="absolute inset-0 [backface-visibility:hidden]">
                    <PageView index={front} side="single" onJump={jump} />
                    <motion.div className="pointer-events-none absolute inset-0 bg-black" initial={{ opacity: 0 }} animate={shade} transition={shadeT} aria-hidden />
                  </div>
                </motion.div>
              )}

              {flip && !narrow && (
                <motion.div
                  className={`absolute inset-y-0 z-30 w-1/2 ${flip.dir === 'next' ? 'right-0 origin-left' : 'left-0 origin-right'}`}
                  style={{ transformStyle: 'preserve-3d' }}
                  initial={{ rotateY: 0 }}
                  animate={{ rotateY: flip.dir === 'next' ? -180 : 180 }}
                  transition={{ duration: FLIP_S, ease: FLIP_EASE }}
                  onAnimationComplete={done}
                >
                  <div className="absolute inset-0 shadow-[0_0_24px_rgb(0_0_0/0.25)] [backface-visibility:hidden]">
                    <PageView index={front} side={flip.dir === 'next' ? 'right' : 'left'} onJump={jump} />
                    <motion.div className={`pointer-events-none absolute inset-0 ${flip.dir === 'next' ? 'bg-gradient-to-l' : 'bg-gradient-to-r'} from-black/0 to-black`} initial={{ opacity: 0 }} animate={shade} transition={shadeT} aria-hidden />
                  </div>
                  <div className="absolute inset-0 shadow-[0_0_24px_rgb(0_0_0/0.25)] [backface-visibility:hidden] [transform:rotateY(180deg)]">
                    <PageView index={back} side={flip.dir === 'next' ? 'left' : 'right'} onJump={jump} />
                    <motion.div className={`pointer-events-none absolute inset-0 ${flip.dir === 'next' ? 'bg-gradient-to-r' : 'bg-gradient-to-l'} from-black/0 to-black`} initial={{ opacity: 0.32 }} animate={{ opacity: 0 }} transition={{ duration: FLIP_S, ease: FLIP_EASE }} aria-hidden />
                  </div>
                </motion.div>
              )}
            </div>
          </div>
        </div>

        <div className="mt-2 flex shrink-0 items-center justify-between gap-3 px-1">
          <button onClick={() => turn('prev')} disabled={!canPrev || !!flip} className="lift-flat inline-flex min-h-11 items-center gap-2 rounded-xl bg-panel px-4 text-sm font-medium text-ink shadow-card disabled:cursor-not-allowed disabled:opacity-40">
            <CaretLeft size={16} aria-hidden /> Previous
          </button>
          <button onClick={() => jump(1)} disabled={!!flip || first <= 1} className="inline-flex min-h-11 items-center gap-2 rounded-xl px-3 text-sm text-white/80 hover:bg-white/10 hover:text-white disabled:opacity-40">
            <ListBullets size={16} aria-hidden /> <span className="hidden sm:inline">Contents</span>
          </button>
          <button onClick={() => turn('next')} disabled={!canNext || !!flip} className="lift-flat inline-flex min-h-11 items-center gap-2 rounded-xl bg-accent px-4 text-sm font-medium text-on-accent shadow-card disabled:cursor-not-allowed disabled:opacity-40">
            Next <CaretRight size={16} aria-hidden />
          </button>
        </div>
      </motion.div>
    </div>
  );
}
