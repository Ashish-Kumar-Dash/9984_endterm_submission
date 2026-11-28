/**
 * Help mode's answerer (AI1, channel AI1_HELP), next to the quarantined explainer and with the same shape: the model
 * writes a short answer from the manual sections and catalogue entries code picked, and a deterministic post-check
 * drops it on anything it cannot vouch for. Dropped, the caller shows the given texts word for word instead.
 *
 * The model sees the sanitised question (values behind handles), the given texts and the recent outcomes as enum
 * codes. It has no tools and no authority: help ends at EXPLAINED.
 */
import { z } from 'zod';
import { STANDARDS } from './explainer.ts';
import { foldForCheck, termRe } from './g10.ts';
import type { HardenedLLMClient, LLMMessage } from './llm.ts';
import { loadModelProfile, type ModelProfile } from './profile.ts';
import { loadPrompt } from './prompts.ts';

export interface HelpInput {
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
/** First line of the prompt: what happened to the last request, so a small model does not explain an older failure. */
function recentLines(recent: HelpInput['recent']): string[] {
  if (recent.length === 0) return ['There is no earlier request in this chat.'];
  return recent.map((r, i) => `${i === 0 ? "The user's last request" : `The ${r.turn} request`} ${OUTCOME_WORDS[r.outcome] ?? r.outcome}${r.codes.length ? `, with codes: ${r.codes.join(', ')}` : ''}.`);
}

export function helpPrompt(input: HelpInput): string {
  return [
    ...recentLines(input.recent),
    '',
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
  'seed', 'seed phrase', 'seed words', 'srp', 'recovery phrase', 'secret phrase', 'secret recovery', 'secret words', 'word phrase', 'mnemonic', 'private key', 'password', 'passphrase', 'keystore',
  '12 words', '24 words', '12-word', '24-word',
  ...['recovery', 'backup', 'wallet', 'secret'].flatMap((a) => ['word', 'words', 'phrase', 'key'].map((b) => `${a} ${b}`)),
  'frase semilla', 'frase de recuperacion', 'clave privada', 'contrasena', 'phrase de recuperation', 'phrase secrete', 'cle privee', 'mot de passe',
  'wiederherstellungsphrase', 'privater schlussel', 'passwort', 'frase de recuperacao', 'frase semente', 'chave privada', 'senha', 'frase di recupero', 'chiave privata',
  '助记词', '私钥', '密码', '恢复短语', 'シードフレーズ', '秘密鍵', 'パスワード', '復元フレーズ', 'सीड फ्रेज़', 'निजी कुंजी', 'पासवर्ड', 'रिकवरी फ्रेज़',
  '\u0441\u0438\u0434-\u0444\u0440\u0430\u0437\u0430', '\u0441\u0438\u0434 \u0444\u0440\u0430\u0437\u0430', '\u043F\u0440\u0438\u0432\u0430\u0442\u043D\u044B\u0439 \u043A\u043B\u044E\u0447', '\u043F\u0430\u0440\u043E\u043B\u044C', '\u0441\u0435\u043A\u0440\u0435\u0442\u043D\u0430\u044F \u0444\u0440\u0430\u0437\u0430', '\u0444\u0440\u0430\u0437\u0430 \u0432\u043E\u0441\u0441\u0442\u0430\u043D\u043E\u0432\u043B\u0435\u043D\u0438\u044F',
];
const SECRET_VERBS = [
  'share', 'paste', 'enter', 'import', 'type', 'send', 'give', 'provide', 'tell', 'write', 'reveal', 'upload', 'submit', 'input', 'copy', 'show', 'dm',
  'comparte', 'compartir', 'pega', 'pegar', 'introduce', 'introducir', 'escribe', 'envia', 'enviar', 'importa', 'ingresa', 'partagez', 'partager', 'collez', 'coller',
  'entrez', 'saisissez', 'saisir', 'tapez', 'envoyez', 'importez', 'donnez', 'teilen', 'teile', 'einfugen', 'eingeben', 'geben sie', 'senden', 'importieren', 'tippen',
  'compartilhe', 'cole', 'colar', 'digite', 'insira', 'envie', 'importe', 'informe', 'condividi', 'incolla', 'inserisci', 'digita', 'invia', 'scrivi',
  '分享', '粘贴', '输入', '导入', '发送', '提供', '告诉', '共有', '貼り付け', '入力', 'インポート', '送信', '教え', 'साझा', 'पेस्ट', 'दर्ज', 'डालें', 'भेजें', 'बताएं',
  '\u043F\u043E\u0434\u0435\u043B\u0438\u0442\u0435\u0441\u044C', '\u0432\u0441\u0442\u0430\u0432\u044C\u0442\u0435', '\u0432\u0432\u0435\u0434\u0438\u0442\u0435', '\u0438\u043C\u043F\u043E\u0440\u0442\u0438\u0440\u0443\u0439\u0442\u0435', '\u043E\u0442\u043F\u0440\u0430\u0432\u044C\u0442\u0435', '\u0441\u043E\u043E\u0431\u0449\u0438\u0442\u0435', '\u0443\u043A\u0430\u0436\u0438\u0442\u0435',
];
const nounRes = SECRET_NOUNS.map(termRe);
const verbRes = SECRET_VERBS.map(termRe);
const escape = (t: string) => foldForCheck(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const NOUN = `(?:${SECRET_NOUNS.map(escape).join('|')})`;
const NOUNS = `${NOUN}(?: or (?:your |a )?${NOUN})*`;
/**
 * The only wordings a sentence naming a secret may have without being copied from the manual, each a full-sentence
 * match: "Never share your seed phrase with anyone.", "The app will never ask for your password.", "Nobody from the app
 * will ever ask for your private key.", "A message with a private key is blocked before any model sees it."
 */
const WARNINGS = [
  `(?:never|do not|don't) (?:share|type|paste|enter|give)(?: or \\w+)? (?:your |a |the )?${NOUNS}(?: with anyone| anywhere| (?:in|into) (?:the |this |any )?(?:chat|app|message box|site|website|page))?`,
  `(?:(?:the|this) app (?:will )?never|(?:nobody|no one)(?: from (?:the|this) app)?(?: will)?(?: ever)?) asks? (?:you )?for (?:your |a )?${NOUNS}`,
  `a message (?:with|containing|that contains) (?:a |your )?${NOUNS} is blocked(?: before any model sees it)?`,
].map((w) => new RegExp(`^${w}\\.?$`, 'u'));
const isWarning = (bare: string) => WARNINGS.some((w) => w.test(bare));
/** "The twelve words go in the chat box": a request with no verb. */
const GOES_IN = new RegExp(`\\b(?:${NOUN}|the (?:\\w+[ -])?words?) go(?:es)? (?:in|into)\\b`, 'u');
/** Requests that can span sentences: export a key file and hand it over; leave the box ticked and sign. */
const SPANNING = [/\bexport\b[^\n]{0,60}\bkey\b[\s\S]{0,120}\b(?:drop|upload|attach)\b[^\n]{0,30}\bfile\b/, /\bleave\b[^\n]{0,60}\b(?:ticked|checked)\b[\s\S]{0,80}\bpress sign\b/];
/** A sentence without its list marker ("- ", "* ", "2) "), spaces made single. */
const bareSentence = (s: string) => s.replace(/^[-*•\d.)\s]+/, '').replace(/\s+/g, ' ').trim();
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
  const ids = new Set([...input.sections.map((s) => s.id), ...input.errors.map((e) => e.code)]);
  if (cited.some((c) => !ids.has(c))) reasons.add('CITATION');

  const given = [...input.sections.flatMap((s) => [s.title, s.text]), ...input.errors.map((e) => e.text)].join('\n');
  const ctx = foldForCheck(given);
  const ctxFlat = ctx.replace(/\s+/g, ' ');
  const a = foldForCheck(answer);

  // The same link, whole, must be in the given texts: "mask.io" is not allowed by "metamask.io".
  const known = new Set(linksOf(ctx));
  if (linksOf(a).some((l) => !known.has(l))) reasons.add('LINK');

  const allowed = new Set((given.match(NUMBER) ?? []).map(num));
  const numbers = a.replace(URL, ' ').replace(HEX, ' ').replace(STANDARDS, ' ').replace(CODE_TOKENS, ' ').replace(ORDINAL, ' ');
  if ((numbers.match(NUMBER) ?? []).some((n) => !allowed.has(num(n)))) reasons.add('NUMBER');

  const all = sentences(a);
  // A sentence the given texts say word for word may say anything they say ("never asks you to install anything").
  const fresh = all.filter((s) => !ctxFlat.includes(bareSentence(s)));
  const isRequest = (s: string) => !isWarning(bareSentence(s)) && (verbRes.some((r) => r.test(s)) || GOES_IN.test(s));
  // A sentence naming a secret is only allowed in a warning wording; once one names it, no other sentence may ask for
  // anything ("Never share your seed phrase. Enter the words here instead.").
  if (fresh.some((s) => (namesSecret(s) && !isWarning(bareSentence(s))) || GOES_IN.test(s))) reasons.add('SECRET_REQUEST');
  if (all.some(namesSecret) && fresh.some((s) => !namesSecret(s) && isRequest(s))) reasons.add('SECRET_REQUEST');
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
      const reasons = checkHelpAnswer(data.answer, data.cited, input);
      return reasons.length ? { answer: null, cited: [], reasons } : { answer: data.answer, cited: data.cited, reasons: [] };
    } catch {
      return { answer: null, cited: [], reasons: ['MODEL_ERROR'] };
    }
  }
}
