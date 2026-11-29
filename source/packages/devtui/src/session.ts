import { readFile } from 'node:fs/promises';
import { extractFromDocument, type CandidateOptions } from '@acl/candidates';
import { normaliseDocument, normalisePastedText } from '@acl/docnorm';
import { plannerView, Role, type NormalisedDoc, type QuarantinedExtraction, type SanitizedIntake } from '@acl/interfaces';
import { Sanitizer, type ContactEntry, type SanitizeResult } from '@acl/sanitizer';
import { getAddress, isAddress } from 'viem';
import { ACME_SAVED, DEMO_USER, DEMOS, SEPOLIA, USDC_SEPOLIA } from './demos.ts';
import { c, statusColour, visible } from './style.ts';

/**
 * All TUI state and commands, with no terminal I/O: every command returns the lines to print.
 * That keeps it testable and lets the readline shell in main.ts stay tiny.
 */
export class DevSession {
  json = false;
  showHidden = true;
  roles: Role[] = ['PAYEE', 'AMOUNT_DUE', 'TOKEN'];
  userAddresses: string[] = [DEMO_USER];
  contacts: ContactEntry[] = [];
  /** Sandboxed parsing for /attach (the real path). Tests turn it off for speed. */
  sandbox = true;

  #sanitizer!: Sanitizer;
  #turn = 0;
  #docs = new Map<string, Promise<NormalisedDoc>>();
  #confirmed = new Set<string>();
  #last?: SanitizeResult;

  constructor() {
    this.#rebuild();
  }

  /** The sanitiser holds per-conversation state (handle ids, seed carry), so context changes start a new one. */
  #rebuild(): void {
    this.#sanitizer = new Sanitizer({ knownAddresses: this.userAddresses, addressBook: this.contacts });
    this.#turn = 0;
  }

  get options(): CandidateOptions {
    return {
      userAddresses: this.userAddresses,
      addressBook: this.contacts.map(({ contact_id, label, address }) => ({ contact_id, label, address })),
      registry: [{ symbol: 'USDC', address: USDC_SEPOLIA, decimals: 6, chainId: SEPOLIA }],
      chainId: SEPOLIA,
    };
  }

  async handle(line: string): Promise<string[]> {
    const input = line.trim();
    if (!input) return [];
    if (!input.startsWith('/')) return this.chat(line);
    const [cmd = '', ...args] = input.slice(1).split(/\s+/);
    switch (cmd.toLowerCase()) {
      case 'help':
      case 'h':
      case '?':
        return HELP;
      case 'attach':
      case 'a':
        return this.attach(args.join(' '));
      case 'paste': {
        // "/paste <text>": the whole message was pasted (multi-line /paste is handled by main.ts).
        const text = input.slice('/paste'.length).trimStart();
        return text ? this.chat(text, [{ text, pasted: true }]) : ['usage: /paste <text>, or /paste alone for multi-line input'];
      }
      case 'mix':
        return this.mixed(input.slice('/mix'.length).trimStart());
      case 'doc':
        return this.pastedDoc(args.join(' ').replace(/\\n/g, '\n'));
      case 'read':
        return this.read(args[0]);
      case 'demo':
        return this.demo(args[0]);
      case 'roles':
        return this.setRoles(args);
      case 'contact':
        return this.contact(args);
      case 'me':
        return this.setMe(args[0]);
      case 'yes':
      case 'confirm':
        return this.confirm(args[0]);
      case 'json':
        this.json = !this.json;
        return [`JSON output ${this.json ? 'on' : 'off'}`];
      case 'hidden':
        this.showHidden = !this.showHidden;
        return [`showing hidden blocks: ${this.showHidden ? 'on' : 'off'}`];
      case 'planner':
        return this.#last ? [c.head('Planner view (exactly what the model gets)'), JSON.stringify(plannerView(this.#last.intake), null, 2)] : ['nothing sent yet'];
      case 'reset':
        this.#docs.clear();
        this.#confirmed.clear();
        this.#last = undefined;
        this.#rebuild();
        return ['new conversation (handles, docs and seed-phrase carry cleared)'];
      case 'state':
        return this.state();
      default:
        return [c.red(`unknown command /${cmd}`), 'type /help'];
    }
  }

  // ---- chat: the [1a] text sanitiser ----

  /** A message with a pasted part marked [[like this]] (as the UI would report from paste events). */
  mixed(spec: string): string[] {
    const segments: { text: string; pasted: boolean }[] = [];
    let last = 0;
    for (const m of spec.matchAll(/\[\[([\s\S]*?)\]\]/g)) {
      if (m.index > last) segments.push({ text: spec.slice(last, m.index), pasted: false });
      if (m[1]) segments.push({ text: m[1], pasted: true });
      last = m.index + m[0].length;
    }
    if (last < spec.length) segments.push({ text: spec.slice(last), pasted: false });
    if (!segments.some((s) => s.pasted)) return ['usage: /mix send 1 ETH to [[0x...pasted address...]]'];
    return this.chat(segments.map((s) => s.text).join(''), segments);
  }

  chat(text: string, segments?: readonly { text: string; pasted: boolean }[]): string[] {
    this.#turn += 1;
    let res: SanitizeResult;
    try {
      res = this.#sanitizer.sanitize({ request_id: `tui-${this.#turn}`, turn: this.#turn, text, confirmedTxHashRefs: this.#confirmed, ...(segments ? { segments } : {}) });
    } catch (e) {
      return [c.red(`sanitizer threw: ${(e as Error).message}`)];
    }
    this.#last = res;
    const out: string[] = [];
    for (const q of res.quarantine) {
      // Pasted blocks are kept as untrusted docs; /read runs the reader on them.
      const pending = normalisePastedText(q.text, { sandbox: this.sandbox });
      pending.catch(() => {}); // surfaced by /read
      this.#docs.set(q.handle_id, pending);
    }
    if (this.json) return [JSON.stringify(res, null, 2)];
    out.push(...renderIntake(res.intake));
    if (res.quarantine.length) {
      out.push(c.head('Quarantined pastes (never shown to the planner)'));
      for (const q of res.quarantine) {
        out.push(`  ${c.cyan(q.handle_id)} ${c.dim(q.doc_id)} signals: ${q.signals.join(', ')}`);
        out.push(...indent(visible(q.text), '  | '));
        out.push(c.dim(`  -> /read ${q.handle_id} to run the document reader on it`));
      }
    }
    const a = res.audit;
    const removed = Object.entries(a.removed).filter(([, n]) => n > 0);
    out.push(
      c.dim(
        `audit: ${a.truncated ? 'TRUNCATED; ' : ''}removed ${removed.length ? removed.map(([k, n]) => `${k}=${n}`).join(' ') : 'nothing'}; findings ${
          a.findings.length ? a.findings.map((f) => `${f.kind}:${f.action}${f.crossTurn ? '(cross-turn)' : ''}`).join(' ') : 'none'
        }`,
      ),
    );
    return out;
  }

  confirm(ref?: string): string[] {
    const q = this.#last?.intake.pending_questions.find((p) => !ref || p.ref === ref || p.placeholder === ref);
    if (!q) return ['no pending question to confirm'];
    this.#confirmed.add(q.ref);
    return [`marked ${q.ref} as a transaction hash; send the message again and it becomes a $hash handle`];
  }

  // ---- documents: [1b] docnorm + [1c] candidates / P1-P6 ----

  async attach(path: string): Promise<string[]> {
    if (!path) return ['usage: /attach <path to .pdf | .html | .txt>'];
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await readFile(path.replace(/^["']|["']$/g, '')));
    } catch (e) {
      return [c.red(`cannot read ${path}: ${(e as Error).message}`)];
    }
    const doc = await normaliseDocument(bytes, { origin: 'UPLOAD', sandbox: this.sandbox, secrets: { knownAddresses: this.userAddresses } });
    return this.showDoc(doc);
  }

  async pastedDoc(text: string): Promise<string[]> {
    if (!text) return ['usage: /doc <text>   (write \\n for new lines), or use /paste for multi-line input'];
    const doc = await normaliseDocument(new TextEncoder().encode(text), { origin: 'PASTED', sandbox: false, secrets: { knownAddresses: this.userAddresses } });
    return this.showDoc(doc);
  }

  async read(id?: string): Promise<string[]> {
    if (!id) return ['usage: /read $doc_N'];
    const pending = this.#docs.get(id);
    return pending ? this.showDoc(await pending) : [`no quarantined doc ${id}`];
  }

  async demo(name?: string): Promise<string[]> {
    const d = name ? DEMOS[name] : undefined;
    if (!d) return [c.head('Demos'), ...Object.entries(DEMOS).map(([k, v]) => `  /demo ${k.padEnd(10)} ${c.dim(`[${v.as}]`)} ${v.about}`)];
    const out = [c.dim(`demo "${name}": ${d.about}`)];
    if (name === 'bec' && !this.contacts.some((x) => x.address === ACME_SAVED)) out.push(...this.contact(['add', 'Acme Supplies', ACME_SAVED]));
    if (d.as === 'chat') return [...out, c.dim(`> ${visible(d.text)}`), ...this.chat(d.text)];
    const doc = await normaliseDocument(new TextEncoder().encode(d.text), { origin: 'UPLOAD', sandbox: false });
    return [...out, ...this.showDoc(doc)];
  }

  showDoc(doc: NormalisedDoc): string[] {
    const x = extractFromDocument(doc, this.roles, this.options);
    if (this.json) return [JSON.stringify({ doc, extraction: x }, null, 2)];
    return [...renderDoc(doc, this.showHidden), ...renderExtraction(x)];
  }

  // ---- settings ----

  setRoles(args: string[]): string[] {
    if (!args.length) return [`roles: ${this.roles.join(' ')}`, c.dim(`choices: ${Role.options.join(' ')}`)];
    const wanted = args.flatMap((a) => a.split(',')).map((r) => r.toUpperCase()).filter(Boolean);
    const bad = wanted.filter((r) => !Role.safeParse(r).success);
    if (bad.length) return [c.red(`unknown role(s): ${bad.join(' ')}`), c.dim(`choices: ${Role.options.join(' ')}`)];
    this.roles = wanted as Role[];
    return [`roles: ${this.roles.join(' ')}`];
  }

  contact(args: string[]): string[] {
    const [sub, ...rest] = args;
    if (!sub || sub === 'list') {
      if (!this.contacts.length) return ['address book is empty. /contact add <label...> <0xaddress>'];
      return this.contacts.map((x) => `  ${c.cyan(x.contact_id)} ${x.label} ${c.dim(x.address)}`);
    }
    if (sub === 'clear') {
      this.contacts = [];
      this.#rebuild();
      return ['address book cleared (new conversation)'];
    }
    if (sub !== 'add') return ['usage: /contact [list | add <label...> <0xaddress> | clear]'];
    const addr = rest.at(-1) ?? '';
    const label = rest.slice(0, -1).join(' ');
    if (!label || !isAddress(addr, { strict: false })) return ['usage: /contact add <label...> <0xaddress>'];
    const entry: ContactEntry = { contact_id: `ct-${this.contacts.length + 1}`, label, address: getAddress(addr), provenance: 'ADDRESS_BOOK' };
    this.contacts = [...this.contacts, entry];
    this.#rebuild();
    return [`saved ${label} -> ${entry.address} (new conversation so the sanitiser knows the contact)`];
  }

  setMe(addr?: string): string[] {
    if (!addr) return [`your addresses: ${this.userAddresses.join(' ')}`];
    if (!isAddress(addr, { strict: false })) return [c.red('not an address')];
    this.userAddresses = [getAddress(addr)];
    this.#rebuild();
    return [`your address: ${this.userAddresses[0]} (new conversation)`];
  }

  state(): string[] {
    return [
      `turn ${this.#turn}; json ${this.json}; hidden blocks ${this.showHidden}; sandbox ${this.sandbox}`,
      `roles: ${this.roles.join(' ')}`,
      `me: ${this.userAddresses.join(' ')}`,
      `contacts: ${this.contacts.map((x) => x.label).join(', ') || '(none)'}`,
      `quarantined docs: ${[...this.#docs.keys()].join(' ') || '(none)'}`,
      `confirmed hash refs: ${[...this.#confirmed].join(' ') || '(none)'}`,
    ];
  }
}

// ---- renderers ----

function indent(text: string, prefix: string): string[] {
  return text.split('\n').map((l) => prefix + l);
}

export function renderIntake(i: SanitizedIntake): string[] {
  const out: string[] = [];
  if (i.blocked) {
    out.push(c.red(c.bold(`BLOCKED: ${i.blocked.kind} x${i.blocked.count}`)) + c.dim('  (nothing reaches the model; the UI would warn the user)'));
    if (i.flags.length) out.push(c.dim(`flags: ${i.flags.join(', ')}`));
    return out;
  }
  out.push(c.head('Sanitised text (planner input)'));
  out.push(...indent(visible(i.text).replace(/\$(addr|ens|amt|hash|contact|doc)_\d+/g, (h) => c.cyan(h)), '  '));
  if (i.handles.length) {
    out.push(c.head('Handles (values stay in code)'));
    for (const h of i.handles) {
      const detail =
        h.kind === 'ADDRESS' ? `${h.value} ${c.dim(h.eip55)}${h.pasted ? c.yellow(' PASTED') : ''}`
        : h.kind === 'ENS' ? `${h.value}${h.pasted ? c.yellow(' PASTED') : ''}`
        : h.kind === 'AMOUNT' ? `${h.decimal}${h.unit ? ` ${h.unit}` : ''} ${c.dim(`raw "${h.raw}"`)}`
        : h.kind === 'CONTACT' ? `${h.display_label} ${c.dim(h.contact_id)}`
        : h.kind === 'DOC' ? `${h.doc_id} ${c.dim(h.origin)}`
        : h.value;
      out.push(`  ${c.cyan(h.id.padEnd(11))} ${h.kind.padEnd(8)} ${detail} ${c.dim(`[${h.label}]`)}`);
    }
  }
  for (const q of i.pending_questions) out.push(c.yellow(`? ${q.placeholder} ${q.kind} (${q.ref})`) + c.dim('  -> /yes to confirm it is a tx hash'));
  if (i.flags.length) out.push(c.yellow(`flags: ${i.flags.join(', ')}`));
  return out;
}

export function renderDoc(doc: NormalisedDoc, showHidden: boolean): string[] {
  const out = [c.head(`Document ${doc.doc_id}`) + c.dim(` ${doc.type ?? '?'} from ${doc.origin}, sha256 ${doc.sha256.slice(0, 16)}...`)];
  if (doc.doc_flags.length) out.push(c.yellow(`doc flags: ${doc.doc_flags.join(', ')}`));
  if (doc.blocked) return [...out, c.red(c.bold(`BLOCKED: contains ${doc.blocked.kind}`))];
  let hidden = 0;
  for (const b of doc.blocks) {
    if (!b.visible) {
      hidden += 1;
      if (!showHidden) continue;
      out.push(c.red(`  ${b.block_id.padEnd(4)} HIDDEN `) + c.dim(`${visible(b.text)}  <- ${b.hidden_reasons.join(', ')}`));
    } else {
      out.push(`  ${c.dim(b.block_id.padEnd(4))} ${b.page ? c.dim(`p${b.page} `) : ''}${visible(b.text)}`);
    }
  }
  if (hidden && !showHidden) out.push(c.dim(`  (${hidden} hidden blocks not shown; /hidden to show)`));
  return out;
}

export function renderExtraction(x: QuarantinedExtraction): string[] {
  const out = [c.head('Reader (deterministic, P1-P6)') + `  status ${statusColour(x.status)}` + c.dim(`  llm called: ${x.llm.called}`)];
  const byId = new Map(x.candidates.map((k) => [k.id, k]));
  for (const k of x.candidates) {
    if (k.kind === 'LINE') continue;
    const tag = k.visible ? '' : c.red(' hidden');
    const flags = k.flags.length ? c.yellow(` [${k.flags.join(',')}]`) : '';
    const kw = k.keyword ? c.dim(` (${k.keyword})`) : '';
    out.push(`  ${c.dim(k.id.padEnd(4))} ${k.kind.padEnd(12)} ${visible(k.normalized)}${kw}${flags}${tag}`);
  }
  for (const [role, r] of Object.entries(x.resolved)) out.push(c.green(`  => ${role}: ${r!.value}`) + c.dim(`  via ${r!.candidate_id} [${r!.corroboration.join(', ')}]`));
  if (x.clarify) {
    out.push(c.yellow(`  ? which ${x.clarify.role}?`));
    for (const id of x.clarify.options) out.push(c.yellow(`      ${id}: ${byId.get(id)?.normalized ?? '?'}`));
  }
  if (x.rules_fired.length) out.push(c.dim(`  rules fired: ${x.rules_fired.join(', ')}`));
  return out;
}

export const HELP = [
  c.head('ACL dev TUI') + c.dim('  (testing tool, not the product UI)'),
  '  <text>                 chat message -> [1a] sanitiser (handles, secret blocking, paste quarantine)',
  '  /paste [text]          pasted chat message (marks pasted addresses); alone = multi-line, end with "."',
  '  /mix <text [[pasted]]> message with a pasted part, e.g. /mix send 1 ETH to [[0x...]]',
  '  /docpaste              multi-line document (as if pasted into the attach box); end with "."',
  '  /attach <path>         PDF / HTML / text file -> [1b] docnorm (sandboxed) -> [1c] reader rules',
  '  /doc <text>            one-line document, \\n for new lines',
  '  /read $doc_N           run the reader on a paste the sanitiser quarantined',
  '  /demo [name]           built-in samples (list them with /demo)',
  '  /yes [ref]             answer "is this a tx hash?" with yes',
  '  /roles [R1 R2 ...]     roles the reader looks for',
  '  /contact [list | add <label> <0x..> | clear]',
  '  /me [0x..]             your own address (never a payee; used for key derive-and-match)',
  '  /planner               what the planner model would receive for the last message',
  '  /json  /hidden         toggle raw JSON output / showing hidden blocks',
  '  /state  /reset  /quit',
];
