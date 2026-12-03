import {
  BookOpen, CaretLeft, CaretRight, ChatCircleText, CheckCircle, CurrencyEth, Eye, FlowArrow, GearSix, Handshake, Layout, ListBullets,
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
    id: 'tour', kicker: 'Start here', title: 'Your first payment, in seven moves', icon: PaperPlaneTilt,
    deck: <>Tell your wallet what you want in plain words. Every check runs on this computer, and nothing is signed until you approve one exact digest.</>,
    steps: [
      <>Open the link the server printed (it ends in <Code>#token=…</Code>).</>,
      <>Press <b className="text-ink">Connect wallet</b>, top right.</>,
      <>Type <Code>send 0.001 ETH to 0x…</Code> and press <Kbd>Enter</Kbd>.</>,
      <>Watch the <b className="text-ink">Pipeline</b> light up on the right.</>,
      <>Read the <b className="text-ink">Review before signing</b> card.</>,
      <>Press <b className="text-ink">Sign</b>, then confirm in MetaMask.</>,
      <>See <Ok>Sent and checked</Ok>. It is in <b className="text-ink">History</b> too.</>,
    ],
  },
  {
    id: 'layout', kicker: 'Find your way', title: 'Three panels, one story', icon: Layout,
    deck: <>Your tools on the left, the conversation in the middle, the proof on the right.</>,
    quote: 'Hide either side panel with its X. The buttons at the top corners bring them back.',
    tips: [
      ['Left panel', 'Session, Contacts, History, Documents and Audit. Drag its edge to resize.'],
      ['Centre', 'Your requests, the app’s replies, review cards and the message box.'],
      ['Right panel', 'The pipeline trace of the selected request. Drag its edge to resize.'],
      ['On a phone', 'Panels become a drawer; Chat and Trace tabs sit under the header.'],
      ['Clear chat', 'Top left of the chat: empties the conversation on screen. History keeps every transaction.'],
    ],
  },
  {
    id: 'header', kicker: 'The control strip', title: 'Everything in the header, decoded', icon: SlidersHorizontal,
    deck: <>Chips are coloured by meaning: <Ok>green is good</Ok>, <Warn>amber wants a look</Warn>, <Bad>red is a problem</Bad>.</>,
    tips: [
      ['Network', 'The chain you are on. A menu when switching is allowed; switching restarts the server.'],
      ['Network checks', 'Balance, nonce and contract reads are checked across providers with Merkle proofs.'],
      ['MetaMask chip', 'Green when MetaMask reads through this computer’s gateway. Click to check or set up.'],
      ['Model', 'Green: the model runs here. Amber: a remote model.'],
      ['Stubbed', 'Test stubs are running. Hover for the list.'],
      ['Tor', 'Green connected; red unreachable, and requests fail closed.'],
      ['Balance', 'Click for your address, every token and what is left of each daily limit.'],
      ['Icons', 'Disconnect, the i (a guided demo of every button), this manual, Settings, theme and the pipeline toggle.'],
    ],
  },
  {
    id: 'send', kicker: 'Money, moved', title: 'Pay anyone by name', icon: CurrencyEth,
    deck: <>Name a saved contact or write a full <Code>0x</Code> address. ETH and the registry tokens (USDC, WETH, USDT, DAI, LINK, UNI) work out of the box.</>,
    examples: ['send 0.05 ETH to Alice', 'pay Bob 25 USDC', 'send $5 worth of ETH to Alice'],
    quote: 'Over your per-payment limit, you are asked. Over the daily limit, it is blocked.',
    tips: [
      ['Dollar amounts', 'You confirm the Chainlink conversion rate before anything is prepared.'],
      ['Limits', 'Set per token in Settings. The balance menu shows what is left today.'],
    ],
  },
  {
    id: 'compose', kicker: 'Type like you talk', title: 'The message box knows what you pasted', icon: ChatCircleText,
    deck: <>Pasted text is <mark className="rounded-[3px] bg-paste px-0.5 text-ink underline decoration-paste-line decoration-dotted decoration-2 underline-offset-4">highlighted</mark> and treated as untrusted, even after you edit it.</>,
    quote: 'Typing an address yourself is safer than pasting it.',
    tips: [
      ['Enter', 'Send.'],
      ['Shift + Enter', 'New line.'],
      ['Tab in an empty box', 'Fills in “send 0.001 ETH to”.'],
      ['Ctrl + Z / Ctrl + Y', 'Undo and redo, pasted marks included.'],
      ['Up / Down', 'Earlier messages, as in a terminal. They come back as pasted text; Down past the newest brings back your draft.'],
      ['Paperclip', 'Attach a document to the message.'],
    ],
  },
  {
    id: 'documents', kicker: 'Paperwork, sorted', title: 'Hand it an invoice', icon: Receipt,
    deck: <>Attach a PDF, HTML, text, Markdown or CSV file (up to 5 MB, three per message) and say what to do with it.</>,
    examples: ['pay this invoice in ETH'],
    steps: [
      'Press the paperclip and pick the file.',
      'Write what to do, then send.',
      'Several possible payees? Pick one; each choice quotes the document.',
      <>On the review card, document values say <Warn>From a document: check it</Warn>. Tick the box once you have.</>,
    ],
    tips: [['Documents tab', 'Stored encrypted here. Use attaches one again; the bin deletes it for good.']],
  },
  {
    id: 'approve', kicker: 'Permission, granted', title: 'Approve, revoke, or just ask', icon: Handshake,
    deck: <>Let a contract spend a bounded amount, take it back, or ask about a payment without sending it.</>,
    examples: ['approve 0x…8BA3 to spend 50 USDC', 'revoke the USDC approval for 0x…8BA3', 'explain sending 0.05 ETH to Alice'],
    quote: 'A question, a “maybe”, a later time or “explain” only prepares. You still press Sign this request.',
    tips: [
      ['Not one payment?', '“Never send…”, “every week”, “half my ETH”, “a few USDC” ask a question instead of guessing.'],
      ['Full addresses', 'Write the whole 0x address; the short forms here are only to fit the page.'],
    ],
  },
  {
    id: 'lists', kicker: 'One list, many people', title: 'Pay the whole table', icon: ListNumbers,
    deck: <>Write a list like <Code>send 1 USDC to Alice and 2 USDC to Bob</Code>. Each payment gets its own review and signature, one after another.</>,
    visual: (
      <ol className="flex flex-col gap-1.5 rounded-xl bg-raised p-4 font-mono text-[13px]">
        <li><span className="text-ok">✓</span> <span className="text-ink-3">1 USDC to Alice</span></li>
        <li className="text-ink">→ 2 USDC to Bob</li>
        <li className="text-ink-3">· 3 USDC to Carol</li>
      </ol>
    ),
    tips: [
      ['The marks', '✓ done, → now, · waiting, × will not start after a reject.'],
      ['Smart accounts', 'With a MetaMask smart account, actions can go as one all-or-nothing batch.'],
    ],
  },
  {
    id: 'review', kicker: 'The moment of truth', title: 'Read before you sign', icon: Eye,
    deck: <>The review card is exactly what your wallet will sign. The app never reformats a value it did not receive.</>,
    visual: (
      <div className="rounded-xl bg-raised p-4">
        <p className="text-[11px] tracking-wide text-ink-3 uppercase">Approval digest</p>
        <p className="mt-2 flex flex-wrap gap-x-2.5 gap-y-1 font-mono text-[13px]"><span className="rounded bg-accent px-1 text-on-accent">c38e11ff</span><span className="text-ink-2">4b29cf95</span><span className="text-ink-2">21d306bc</span><span className="text-ink-3">…</span></p>
        <p className="mt-2 text-xs text-ink-2">The highlighted group is repeated on the Sign button. Match them.</p>
      </div>
    ),
    tips: [
      ['Where it came from', <><Ok>From your request</Ok> or a typed contact; <Warn>pasted or from a document</Warn>; grey, set by the app.</>],
      ['The verdict', <><Ok>ALLOW</Ok>, <Warn>REQUIRE_CONFIRM</Warn> or <Bad>BLOCK</Bad>, with the rules that fired.</>],
      ['Warnings', 'Amber lines: a first-time recipient, a look-alike of a contact.'],
      ['Fee', 'At your gas speed, refreshed every 15 s. Not part of what you approve.'],
      ['Ask twice', 'If a preference asks for it, Sign asks once more.'],
    ],
  },
  {
    id: 'questions', kicker: 'Never a guess', title: 'When the app asks you back', icon: Question,
    deck: <>Unclear name, amount, token or address? You get buttons to choose from, and Cancel.</>,
    quote: 'A 64-character hex value could be a transaction hash or a private key. Only you can say which.',
    tips: [
      ['Hash or key?', 'Yes uses it as a hash. No forgets the whole message.'],
      ['Conversion rate', 'For dollar amounts: Confirm conversion or Cancel.'],
    ],
  },
  {
    id: 'safety', kicker: 'Built-in bodyguard', title: 'What gets stopped, and why', icon: ShieldWarning,
    deck: <>Recovery phrases and private keys are blocked before any model sees them, and removed from the page.</>,
    quote: 'Red means it stopped and nothing was signed. Amber means it needs you.',
    tips: [
      ['Try it', 'Press “Test the secret blocker” on the start screen.'],
      ['Look-alikes', 'An address or site resembling a contact is named.'],
      ['Limits', 'Raising one asks you to confirm the new values.'],
      ['Your rules', 'Preferences such as “never pay Shivam any ETH” stop matching payments.'],
      ['More info', 'Under every error: the reason code, what it means, the last steps.'],
    ],
  },
  {
    id: 'after', kicker: 'Signed, sealed', title: 'After you press Sign', icon: CheckCircle,
    deck: <>Confirm in MetaMask, checking its recipient and amount against what you asked for: MetaMask’s screen comes from your wallet, not from this app. Once mined you get <Ok>Sent and checked</Ok>: the mined transaction matched what you approved.</>,
    tips: [
      ['Hash', 'Copy it, or open it in the explorer.'],
      ['New address?', 'One click saves it as a contact.'],
      ['Stop waiting', 'After a reload mid-MetaMask, reject the old prompt there, then press Stop waiting.'],
      ['Failures', 'Rejected, wrong network, timed out, reverted or mismatched: each says what happened.'],
    ],
  },
  {
    id: 'pipeline', kicker: 'Behind the curtain', title: 'Eight checks, live', icon: FlowArrow,
    deck: <>Sanitise, Understand, Policy, Build, Verify, Your approval, Sign, On chain. Click the coloured bar above any reply to see its trace.</>,
    visual: (
      <ul className="grid grid-cols-1 gap-2.5 @md:grid-cols-2">
        <Swatch tone="bg-ok" label="Done" text="the check passed" />
        <Swatch tone="bg-ink-2" label="Running" text="working on it now" />
        <Swatch tone="bg-warn" label="Waiting for you" text="approve or answer" />
        <Swatch tone="bg-bad" label="Stopped here" text="the request ended" />
      </ul>
    ),
    tips: [
      ['Event lines', 'Click one for the recorded data. Times are ms from the start.'],
      ['stub tag', 'That line came from a test stub.'],
    ],
  },
  {
    id: 'panel', kicker: 'Your records', title: 'Five tabs that remember', icon: SidebarSimple,
    deck: <>Everything is stored encrypted on this computer. Nothing is looked up from an explorer.</>,
    tips: [
      ['Session', 'This conversation, newest first. Name it, search it, jump to a request.'],
      ['Contacts', <>Save, rename, delete, or click to write a name in. <Warn>Pasted</Warn> addresses ask for a check on every payment.</>],
      ['History', <><Ok>Confirmed</Ok>, <Warn>Mined, not checked</Warn>, Pending or <Bad>Failed</Bad>. Searchable.</>],
      ['Documents', 'Use to attach again; the bin to delete.'],
      ['Audit', <>Proposed, <Ok>authorised</Ok>, <Ok>signed</Ok>, <Warn>left this computer</Warn>. Chain checked every time; Save as JSON. It is the app’s own record: what was actually sent is on chain.</>],
    ],
  },
  {
    id: 'commands', kicker: 'Shortcuts', title: 'Four commands worth knowing', icon: TerminalWindow,
    deck: <>Commands run in the page. They never reach a model or the audit log.</>,
    visual: (
      <div className="flex flex-col gap-2 rounded-xl bg-cover p-4 font-mono text-[13px] text-white">
        <p><span className="text-accent-soft">/save</span> Alice 0x1234…abcd</p>
        <p><span className="text-accent-soft">/contacts</span></p>
        <p><span className="text-accent-soft">/forget</span> Alice</p>
        <p><span className="text-accent-soft">/help</span></p>
      </div>
    ),
    tips: [['Names', 'Up to 32 letters, digits, spaces and . _ - (four words at most).']],
  },
  {
    id: 'settings', kicker: 'Make it yours', title: 'Settings, without the jargon', icon: GearSix,
    deck: <>Open the gear, change what you like, press Save. It applies from your next request.</>,
    tips: [
      ['Default wallet', 'Which wallet Connect opens.'],
      ['Gas speed', 'Slow, Medium or Fast for the next transaction. Never changes recipient or amount.'],
      ['Signing', 'Confirm everything, or sign small amounts automatically.'],
      ['Session permissions', 'Grant in the chat, then fund, return ETH, Revoke, or save a revoke kit.'],
      ['Limits', <>Per transaction and per day. <Ok>Left</Ok> shows today’s room; <Warn>no limit</Warn> stops everything.</>],
      ['Privacy', 'Model location, Tor, MetaMask’s route, jitter, transcripts, simulation.'],
      ['Model hardware', 'CPU or GPU. Only speed changes.'],
      ['Your preferences', 'Write a rule, press Check, read it back, Turn this on.'],
    ],
  },
  {
    id: 'gateway', kicker: 'Close the loop', title: 'Route MetaMask through home', icon: Plugs,
    deck: <>The app reads through a gateway on this computer, <Code>http://127.0.0.1:8545</Code>. MetaMask can too.</>,
    steps: [
      'In MetaMask, open the network menu and choose Edit on Sepolia.',
      <>Add the RPC URL <Code>http://127.0.0.1:8545</Code> and select it.</>,
      <>Click the MetaMask chip until it turns <Ok>green</Ok>.</>,
    ],
    quote: 'Set “Only through this computer’s gateway” and nothing goes to MetaMask until that check passes.',
  },
  {
    id: 'agents', kicker: 'Robots welcome', title: 'Outside agents, on a leash', icon: Robot,
    deck: <>Claude Code, Cursor or Codex can propose a transfer through the app’s MCP gateway.</>,
    quote: 'A proposal runs every check and always waits for you. It is never signed automatically.',
    tips: [['In the chat', 'It appears as “MCP agent proposal: send …”.']],
  },
  {
    id: 'colours', kicker: 'Read it at a glance', title: 'The colour code', icon: Palette,
    deck: <>Six colours, one meaning each, everywhere in the app.</>,
    visual: (
      <ul className="grid grid-cols-1 gap-3 @md:grid-cols-2">
        <Swatch tone="bg-ok" label="Green" text="passed, safe, confirmed" />
        <Swatch tone="bg-warn" label="Amber" text="check this, or waiting on you" />
        <Swatch tone="bg-bad" label="Red" text="stopped, failed, blocked" />
        <Swatch tone="bg-accent" label="Solid green" text="buttons for your next action" />
        <Swatch tone="bg-paste border-b-2 border-dotted border-paste-line" label="Highlight" text="text you pasted" />
        <Swatch tone="bg-raised" label="Grey" text="neutral, or not reached" />
      </ul>
    ),
  },
  {
    id: 'trouble', kicker: 'When things wobble', title: 'Quick fixes', icon: Wrench,
    deck: <>Most problems say what to do. These are the common ones.</>,
    tips: [
      ['Link has expired', 'The server restarted. Open the new link it printed.'],
      ['Server not running', <>Start it, for example <Code>pnpm app:server</Code>.</>],
      ['Previous request running', 'Wait, or press Stop waiting on a left-over request.'],
      ['Not connected', 'Public nodes are not answering. Nothing was sent; retry in a minute.'],
      ['Settings need attention', 'Fix the file, or reset to safe defaults.'],
      ['MetaMask switched networks', 'Switch it back to the chain in the header.'],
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
      <p className="flex justify-between font-mono text-[11px] tracking-[0.18em] text-cover-ink/60 uppercase"><span>Access Layer</span><span>Issue 01</span></p>
      <h3 className="mt-3 text-[64px] leading-[0.85] font-semibold tracking-[-0.05em] text-cover-title sm:text-[84px] [@media(max-height:720px)]:text-[56px]">Manual</h3>
      <p className="mt-3 max-w-[24ch] text-lg leading-snug font-medium text-cover-ink">The wallet that only signs what you meant.</p>
      <ul className="mt-auto flex flex-col gap-3 pt-6 [@media(max-height:720px)]:gap-1.5">
        {['Pay anyone by name', 'Read before you sign', 'The colour code, cracked', 'Eight checks, live'].map((line, i) => (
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
      <p className="mt-2 text-sm text-ink-2">{CHAPTERS.length} short chapters. Tap one to turn straight to it.</p>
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
