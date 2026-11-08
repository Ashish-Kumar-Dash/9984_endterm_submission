/**
 * Builds every generated file under /schemas from the zod sources (pure; no I/O). `scripts/export-schemas.ts` writes
 * them; a test fails if the committed files drift from the sources.
 */
import { z } from 'zod';
import { SanitizedIntake } from './i1.ts';
import { NormalisedDoc } from './doc.ts';
import { IntentIR } from './i2.ts';
import { QuarantinedExtraction } from './i3.ts';
import { PolicyVerdict } from './i4.ts';
import { SimulatedBundle } from './i5.ts';
import { RenderModel } from './render.ts';
import { PolicyInput } from './policy-input.ts';
import { intentGrammarSchema, readerGrammarSchema } from './grammar.ts';
import { fixtures } from './fixtures.ts';

const NOTE = 'GENERATED from packages/interfaces (zod). Do not edit; run `pnpm schemas`. Cross-field rules are enforced by zod only.';
const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;
const schemaFile = (s: z.ZodType, title: string) =>
  json({ $comment: NOTE, title, ...(z.toJSONSchema(s, { io: 'input', unrepresentable: 'any' }) as object) });

export function buildSchemaFiles(): Record<string, string> {
  const ex = fixtures;
  return {
    'i1.SanitizedIntake.schema.json': schemaFile(SanitizedIntake, 'I1 SanitizedIntake'),
    'doc.NormalisedDoc.schema.json': schemaFile(NormalisedDoc, 'NormalisedDoc'),
    'i2.IntentIR.schema.json': schemaFile(IntentIR, 'I2 IntentIR'),
    'i3.QuarantinedExtraction.schema.json': schemaFile(QuarantinedExtraction, 'I3 QuarantinedExtraction'),
    'i4.PolicyVerdict.schema.json': schemaFile(PolicyVerdict, 'I4 PolicyVerdict'),
    'i5.SimulatedBundle.schema.json': schemaFile(SimulatedBundle, 'I5 SimulatedBundle'),
    'render.RenderModel.schema.json': schemaFile(RenderModel, 'RenderModel'),
    'policy.PolicyInput.schema.json': schemaFile(PolicyInput, 'PolicyInput'),
    'grammars/intent.llama.json': json(intentGrammarSchema()),
    'grammars/reader.example.llama.json': json(readerGrammarSchema(['c1', 'c2', 'c4'], ['PAYEE', 'AMOUNT_DUE'])),
    'examples/i1.t1.json': json(ex.intakeT1()), 'examples/i1.t5.json': json(ex.intakeT5()),
    'examples/i1.blocked.json': json(ex.intakeBlocked()), 'examples/i1.pending-hex32.json': json(ex.intakePending()),
    'examples/doc.invoice.json': json(ex.invoiceDoc()),
    'examples/i2.t1.json': json(ex.intentT1()), 'examples/i2.t5.json': json(ex.intentT5()), 'examples/i2.clarify.json': json(ex.intentClarify()),
    'examples/i3.ok.json': json(ex.extractionOK()), 'examples/i3.multi-payee.json': json(ex.extractionMultiPayee()),
    'examples/i4.confirm.json': json(ex.verdictConfirm()), 'examples/i4.taint.json': json(ex.verdictTaint()),
    'examples/i4.auto.json': json(ex.verdictAuto()), 'examples/i4.clarify.json': json(ex.verdictClarify()),
    'examples/i5.t1-batch.json': json(ex.bundleT1()), 'examples/render.t1.json': json(ex.renderT1()),
  };
}
