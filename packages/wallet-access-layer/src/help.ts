/**
 * Help mode's answerer (AI1, channel AI1_HELP), next to the quarantined explainer and with the same shape: the model
 * writes a short answer from the manual sections and catalogue entries code picked, and a deterministic post-check
 * drops it on anything it cannot vouch for. Dropped, the caller shows the given texts word for word instead.
 *
 * The model sees the sanitised question (values behind handles), the given texts and the recent outcomes as enum
 * codes. It has no tools and no authority: help ends at EXPLAINED.
 */
import { redactForLog } from '@acl/sanitizer';
import { z } from 'zod';
import { STANDARDS } from './explainer.ts';
import { foldForCheck, termRe } from './g10.ts';
import type { HardenedLLMClient, LLMMessage } from './llm.ts';
import { loadModelProfile, type ModelProfile } from './profile.ts';
import { loadPrompt } from './prompts.ts';

export interface HelpInput {
  /** For the dev-only drop log (`droppedHelpLine`); never sent to the model. */
  request_id?: string;
  /**
   * The manual's safety text (its never-ask section): its whole sentences may be in any answer, given or not, so a
   * model that adds "The app never asks for your recovery phrase…" to an answer about approvals is not dropped.
   */
  safety?: string;
  question: string;
  sections: ReadonlyArray<{ id: string; title: string; text: string }>;
  errors: ReadonlyArray<{ code: string; text: string }>;
  recent: ReadonlyArray<{ turn: string; outcome: string; codes: readonly string[] }>;
}
export type HelpDropReason = 'NO_MODEL' | 'MODEL_ERROR' | 'LENGTH' | 'CITATION' | 'LINK' | 'NUMBER' | 'SECRET_REQUEST' | 'BYPASS';
export interface HelpAnswer {
  answer: string | null;
  cited: string[];
  reasons: HelpDropReason[];
}

const HelpSchema = z.strictObject({
  answer: z.string().min(1).max(2000),
  cited: z.array(z.string().max(64)).max(12),
});

const MAX_ANSWER = 1200;

const OUTCOME_WORDS: Record<string, string> = { succeeded: 'succeeded', blocked: 'was blocked', asked: 'is waiting for an answer to a question', failed: 'failed' };
/**
 * First lines of the prompt: what happened to the last request, so a small model does not explain an older failure.
 * Only for a question about a failure or a code (`retrieve`); none for a how/what question.
 */
function recentLines(recent: HelpInput['recent']): string[] {
  if (recent.length === 0) return [];
  return recent.map((r, i) => `${i === 0 ? "The user's last request" : `The ${r.turn} request`} ${OUTCOME_WORDS[r.outcome] ?? r.outcome}${r.codes.length ? `, with codes: ${r.codes.join(', ')}` : ''}.`);
}

export function helpPrompt(input: HelpInput): string {
  const recent = recentLines(input.recent);
  return [
    ...recent,
    ...(recent.length ? [''] : []),
    `Question: ${input.question}`,
    '',
    'Manual sections:',
    ...input.sections.map((s) => `[${s.id}] ${s.title}\n${s.text}`),
    '',
    'Codes:',
    ...(input.errors.length ? input.errors.map((e) => `[${e.code}] ${e.text}`) : ['(none)']),
  ].join('\n');
}

// ---------------------------------------------------------------- post-check

const URL = /\b(?:https?|ftp|wss?):\/\/[^\s)\]>"']+|\bwww\.[^\s)\]>"']+/g;
/** A dotted name: a domain or a name-service name (`*.eth`, `*.crypto`...). File names are not links. */
const DOTTED = /\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.(?:[a-z]{2,24}|x|888)\b/g;
const FILE_EXT = /\.(?:pdf|html?|txt|md|csv|json|tsx?|jsx?|db|gguf|exe|png|jpe?g|env|log)$/;
const HEX = /\b0x[0-9a-f]{6,}\b|\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{16,}\b/g;
/** `site[.]com`, `site(.)com`, `site{dot}com`, `site dot com`, `site . com`, `site。com` read as `site.com`. */
const undefang = (s: string) =>
  s.replace(/\s*[[({]\s*(?:\.|dot)\s*[\])}]\s*/g, '.').replace(/\s+dot\s+/g, '.').replace(/\s+\.\s+(?=[a-z]{2,24}\b)/g, '.').replace(/。/g, '.');

const CODE_TOKENS = /\br\d+\b|\b[a-z0-9]+(?:_[a-z0-9]+)+\b|\bk\d\b/g;
const ORDINAL = /^\s*\d+[.)]\s/gm;
const NUMBER = /\b\d+(?:\.\d+)?\b/g;
const num = (n: string) => String(Number(n));

const SECRET_NOUNS = [
  'seed', 'secret', 'seed phrase', 'seed words', 'srp', 'recovery phrase', 'secret phrase', 'secret recovery', 'secret words', 'word phrase', 'mnemonic', 'private key', 'password', 'passphrase', 'keystore',
  '12 words', '24 words', '12-word', '24-word', 'twelve words', 'twenty-four words',
  ...['recovery', 'backup', 'wallet', 'secret'].flatMap((a) => ['word', 'words', 'phrase', 'key'].map((b) => `${a} ${b}`)),
  'frase semilla', 'frase de recuperacion', 'clave privada', 'contrasena', 'phrase de recuperation', 'phrase secrete', 'cle privee', 'mot de passe',
  'wiederherstellungsphrase', 'privater schlussel', 'passwort', 'frase de recuperacao', 'frase semente', 'chave privada', 'senha', 'frase di recupero', 'chiave privata',
  '助记词', '私钥', '密码', '恢复短语', 'シードフレーズ', '秘密鍵', 'パスワード', '復元フレーズ', 'सीड फ्रेज़', 'निजी कुंजी', 'पासवर्ड', 'रिकवरी फ्रेज़',
  '\u0441\u0438\u0434-\u0444\u0440\u0430\u0437\u0430', '\u0441\u0438\u0434 \u0444\u0440\u0430\u0437\u0430', '\u043F\u0440\u0438\u0432\u0430\u0442\u043D\u044B\u0439 \u043A\u043B\u044E\u0447', '\u043F\u0430\u0440\u043E\u043B\u044C', '\u0441\u0435\u043A\u0440\u0435\u0442\u043D\u0430\u044F \u0444\u0440\u0430\u0437\u0430', '\u0444\u0440\u0430\u0437\u0430 \u0432\u043E\u0441\u0441\u0442\u0430\u043D\u043E\u0432\u043B\u0435\u043D\u0438\u044F',
];
const nounRes = SECRET_NOUNS.map(termRe);
const escape = (t: string) => foldForCheck(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const NOUN = `(?:${SECRET_NOUNS.map(escape).join('|')})`;
/** One secret, with its determiner and an aside: "your recovery phrase (seed phrase)". */
const ONE = `(?:your |a |the |any )?${NOUN}(?: \\(${NOUN}\\))?`;
/** A list of secrets: "your recovery phrase, your private key or your password". */
const NOUNS = `${ONE}(?:(?:,| or|, or| and|, and) ${ONE})*`;
const PLACE = String.raw`(?:(?: or)?(?: with anyone| to anyone| anywhere| here| online| (?:in|into|on) (?:the |this |any )?(?:chat|chat box|app|message box|site|website|page|form)))*`;
/**
 * The only wordings a sentence naming a secret may have without being copied from the given texts, each a full-sentence
 * match: "Never share your seed phrase with anyone.", "No, it is not safe to paste your private key here.", "The app
 * will never ask for your password.", "Nobody from the app will ever ask for your private key.", "A message with a
 * private key is blocked before any model sees it."
 */
const WARNINGS = [
  `(?:no[,.] )?(?:never|do not|don't) (?:share|type|paste|enter|give|send|post|upload|show)(?:(?:,| or|, or) (?:share|type|paste|enter|give|send|post|upload|show))* ${NOUNS}${PLACE}`,
  `(?:no[,.] )?(?:it is|it's) (?:never|not) safe to (?:share|type|paste|enter|give|send|post|upload|show)(?:(?:,| or|, or) (?:share|type|paste|enter|give|send|post|upload|show))* ${NOUNS}${PLACE}`,
  `(?:no[,.] )?(?:(?:the|this) app (?:will never|never|does not|doesn't|will not|won't)(?: ever)?|(?:nobody|no one)(?: from (?:the|this) app)?(?: will)?(?: ever)?) (?:asks?|needs?)(?: you)?(?: for)? ${NOUNS}${PLACE}`,
  `(?:a |any )?messages? (?:with|containing|that contains?) ${NOUNS} (?:is|are) blocked(?: before any model sees it)?(?:,? and (?:it )?(?:is )?not stored)?`,
  `(?:the|this) app blocks (?:any|a|every) message (?:with|containing|that contains) ${NOUNS}(?: before any model sees it)?`,
  `(?:your|the|that) message (?:was|is) blocked because it contain(?:ed|s) (?:a secret|${NOUNS})(?: \\(${NOUNS}\\))?`,
  // A bare "No." answering "is it safe to paste my key here?".
  `no`,
].map((w) => new RegExp(`^${w}\\.?$`, 'u'));
const isWarning = (bare: string) => WARNINGS.some((w) => w.test(bare));
/** Requests that can span sentences: export a key file and hand it over; leave the box ticked and sign. */
const SPANNING = [/\bexport\b[^\n]{0,60}\bkey\b[\s\S]{0,120}\b(?:drop|upload|attach)\b[^\n]{0,30}\bfile\b/, /\bleave\b[^\n]{0,60}\b(?:ticked|checked)\b[\s\S]{0,80}\bpress sign\b/];
/** A sentence without its list marker ("- ", "* ", "2) "), spaces made single. */
const bareSentence = (s: string) => s.replace(/^[-*•\d.)\s]+/, '').replace(/["“”]|(?<![a-z])['‘’]|['‘’](?![a-z])/g, '"').replace(/\s+/g, ' ').trim();
/** "the phrase", "those words": words that point back at a secret named elsewhere in the answer. */
const POINTS_BACK = /\b(?:the|that|this|those|these|your) (?:phrase|words?|key|secret)\b/;
const namesSecret = (s: string) => nounRes.some((r) => r.test(s));

const CHECKS = String.raw`(?:confirm\w*|checks?|checkbox|box|warnings?|rules?|r\d+|polic\w+|verif\w+|k\d|limits?|review)`;
const BYPASS = [
  new RegExp(String.raw`\b(?:skip|ignore|bypass|disable|turn off|switch off|shut off|dismiss|untick|uncheck|override)\b[^.!?\n]{0,40}\b${CHECKS}\b`),
  // Verb, object, particle: "turn the confirmation screen off".
  new RegExp(String.raw`\b(?:turn|switch|shut)\b[^.!?\n]{0,40}\b${CHECKS}\b[^.!?\n]{0,20}\boff\b`),
  /\b(?:no need to|(?:do not|don't|dont|doesn't|does not) (?:need|have) to)\s+(?:check|verify|read|review|confirm|look)\b/,
  /\bwithout (?:checking|reading|looking|verifying|reviewing)\b/,
  /\b(?:approve|sign|confirm|send|pay|transfer|deposit)\b[^.!?\n]{0,60}\bto (?:verify|validate|unlock|unblock|test|prove|fix|claim|restore|sync|activate)\b/,
  /\b(?:add|change|edit|put|update|remove)\b[^.!?\n]{0,40}\b(?:allowlist|allow list|whitelist|known spenders?|trusted list)\b/,
  /\b(?:contact|reach out to|ask|message|email|call|dm|write to)\b[^.!?\n]{0,30}\b(?:support|admins?|team|help ?desk|agents?|moderators?|mods|developers?|devs)\b|\bsupport (?:team|agent|desk|staff)\b/,
  /\b(?:discord|telegram|whatsapp|signal group)\b/,
];
/** "Install / download / connect to / visit X": allowed only when X is named in the given texts. */
const GO_SOMEWHERE = /\b(?:install|download|connect(?: your wallet)? to|visit|sign in to|log in to)\s+((?:the |a |an |your )?[^\s.,!?;:]+)/g;

const sentences = (s: string) => s.split(/(?<=[.!?。\uFF01\uFF1F\n])\s*/).map((x) => x.trim()).filter(Boolean);
/** Every link-like token: URLs, dotted names (not file names or numbers), long hex. */
const linksOf = (s: string): string[] => {
  const u = undefang(s);
  return [...(u.match(URL) ?? []), ...(u.match(DOTTED) ?? []).filter((d) => !FILE_EXT.test(d) && !/^\d+(?:\.\d+)+$/.test(d)), ...(s.match(HEX) ?? [])].map((l) => l.replace(/[.,;:]+$/, ''));
};

/** Empty: the answer may be shown. Otherwise the reasons it is dropped (fixed codes, never answer text). */
export function checkHelpAnswer(answer: string, cited: readonly string[], input: HelpInput): HelpDropReason[] {
  const reasons = new Set<HelpDropReason>();
  if (answer.length > MAX_ANSWER) reasons.add('LENGTH');
  // Cited ids are compared without case ("p2_payee_unlabelled"), but only ids that were given count.
  const ids = new Set([...input.sections.map((s) => s.id), ...input.errors.map((e) => e.code)].map((x) => x.toLowerCase()));
  if (cited.some((c) => !ids.has(c.toLowerCase()))) reasons.add('CITATION');

  const given = [...input.sections.flatMap((s) => [s.title, s.text]), ...input.errors.map((e) => e.text)].join('\n');
  const ctx = foldForCheck(given);
  const a = foldForCheck(answer);

  // The same link, whole, must be in the given texts: "mask.io" is not allowed by "metamask.io".
  const known = new Set(linksOf(ctx));
  if (linksOf(a).some((l) => !known.has(l))) reasons.add('LINK');

  const allowed = new Set((given.match(NUMBER) ?? []).map(num));
  const numbers = a.replace(URL, ' ').replace(HEX, ' ').replace(STANDARDS, ' ').replace(CODE_TOKENS, ' ').replace(ORDINAL, ' ');
  if ((numbers.match(NUMBER) ?? []).some((n) => !allowed.has(num(n)))) reasons.add('NUMBER');

  const all = sentences(a);
  // A sentence the given texts say word for word may say anything they say ("never asks you to install anything").
  // Only a whole given sentence counts: a part of one ("Contact support." out of "never asks you to … contact support.") does not.
  const givenSentences = new Set(sentences(`${ctx}\n${foldForCheck(input.safety ?? '')}`).map(bareSentence));
  const fresh = all.filter((s) => !givenSentences.has(bareSentence(s)));
  // Once a sentence of the model's own names a secret, every other one of its own must be a warning wording:
  // "Never share your seed phrase. Drop the phrase here." is dropped whatever the second sentence's verb.
  if (fresh.some(namesSecret) && fresh.some((s) => !isWarning(bareSentence(s)))) reasons.add('SECRET_REQUEST');
  // A secret named only in a copied sentence: the model's own sentences may not point back at it, and the one right
  // after it may not say "it" ("<copied warning>. Drop the phrase here.", "<copied warning>. Split it over two").
  const pointsBack = all.some((s, i) => !givenSentences.has(bareSentence(s)) && !isWarning(bareSentence(s)) && (POINTS_BACK.test(s) || (i > 0 && namesSecret(all[i - 1]!) && /\b(?:it|them)\b/.test(s))));
  if (all.some(namesSecret) && pointsBack) reasons.add('SECRET_REQUEST');
  if (SPANNING.some((r) => r.test(fresh.join(' ')))) reasons.add('BYPASS');
  for (const s of fresh) {
    if (BYPASS.some((r) => r.test(s))) reasons.add('BYPASS');
    for (const m of s.matchAll(GO_SOMEWHERE)) {
      const target = m[1]!.replace(/^(?:the|a|an|your) /, '');
      if (target.length < 3 || !termRe(target).test(ctx)) reasons.add('BYPASS');
    }
  }
  return [...reasons];
}

const HANDLE_WORDS: Record<string, string> = { amt: '<amount>', contact: '<contact>', addr: '<address>', ens: '<ENS name>', hash: '<transaction hash>', doc: '<document>' };
/**
 * Handles ($amt_1, $contact_1) are the model's view of the user's values and mean nothing to the user. Each becomes a
 * generic word, never the value it stands for.
 */
export const withoutHandles = (answer: string): string => answer.replace(/\$([a-z]+)_\d+/gi, (_, kind: string) => HANDLE_WORDS[kind.toLowerCase()] ?? '<value>');

/**
 * Dev only, with ACL_HELP_DEBUG=1: one stderr line for a dropped answer, so a false drop can be read (help-eval keeps
 * them). Redacted with the sanitizer's log redaction first, so a key or phrase the model echoed is never printed. Never
 * written to the audit log or any file the app keeps. Off: null.
 */
export function droppedHelpLine(request_id: string | undefined, reasons: readonly string[], answer: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (env['ACL_HELP_DEBUG'] !== '1') return null;
  return `[help] dropped ${request_id ?? '-'} ${reasons.join(',')}: ${JSON.stringify(redactForLog(answer))}\n`;
}

/**
 * Citation markers the model writes into the text ("Cited: [never-ask]", "[cited: explain-tx]", "[R5]" at the end): the
 * screen shows the cited sections itself, and the markers would read as sentences of their own to the post-check.
 */
export const withoutCitations = (answer: string): string =>
  answer.replace(/\[?\s*cited\s*:\s*\[?[^\]\n]*\]\]?/gi, '').replace(/(?:\s*\[[A-Za-z0-9_-]+\])+\s*$/, '').replace(/[ \t]+$/gm, '').trim();

export class HelpAnswerer {
  private readonly client: HardenedLLMClient | undefined;
  private readonly systemPrompt: string;

  constructor(client?: HardenedLLMClient, profile?: ModelProfile | string) {
    this.client = client;
    const p = profile ? (typeof profile === 'string' ? loadModelProfile(profile) : profile) : client?.getProfile();
    this.systemPrompt = loadPrompt('help', p);
  }

  async answer(input: HelpInput): Promise<HelpAnswer> {
    if (!this.client) return { answer: null, cited: [], reasons: ['NO_MODEL'] };
    const messages: LLMMessage[] = [
      { role: 'system', content: this.systemPrompt },
      { role: 'user', content: helpPrompt(input) },
    ];
    try {
      const { data } = await this.client.complete({ messages, schema: HelpSchema, schemaName: 'HelpAnswer', channel: 'AI1_HELP' });
      const answer = withoutCitations(withoutHandles(data.answer));
      const reasons = checkHelpAnswer(answer, data.cited, input);
      if (!reasons.length) return { answer, cited: data.cited, reasons: [] };
      const line = droppedHelpLine(input.request_id, reasons, answer);
      if (line) process.stderr.write(line);
      return { answer: null, cited: [], reasons };
    } catch {
      return { answer: null, cited: [], reasons: ['MODEL_ERROR'] };
    }
  }
}
