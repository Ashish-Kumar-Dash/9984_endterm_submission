import { describe, it } from 'vitest';
import { NormalisedDoc, fixtures } from '../src/index.ts';
import { bad, ok } from './helpers.ts';

describe('NormalisedDoc', () => {
  it('accepts the invoice example (visible + hidden blocks)', () => ok(NormalisedDoc, fixtures.invoiceDoc()));
  it('visible iff no hidden reasons', () => {
    const d = fixtures.invoiceDoc(); d.blocks[3]!.visible = true;
    bad(NormalisedDoc, d, 'visible must hold iff');
    const e = fixtures.invoiceDoc(); e.blocks[0]!.hidden_reasons = ['ARIA_HIDDEN'];
    bad(NormalisedDoc, e, 'visible must hold iff');
  });
  it('a blocked document carries no text and UNKNOWN type must be blocked', () => {
    const d = fixtures.invoiceDoc(); d.blocked = 'PARSE_ERROR';
    bad(NormalisedDoc, d, 'no blocks');
    const e = fixtures.invoiceDoc(); e.type = 'UNKNOWN'; e.blocks = []; e.doc_flags = [];
    bad(NormalisedDoc, e, 'fail closed');
    e.blocked = 'UNSUPPORTED_TYPE'; ok(NormalisedDoc, e);
  });
  it('HAS_HIDDEN_TEXT flag is consistent; block ids unique', () => {
    const d = fixtures.invoiceDoc(); d.doc_flags = [];
    bad(NormalisedDoc, d, 'HAS_HIDDEN_TEXT');
    const e = fixtures.invoiceDoc(); e.blocks[1]!.block_id = 'b1';
    bad(NormalisedDoc, e, 'duplicate block_id');
  });
  it('page only for PDF', () => {
    const d = fixtures.invoiceDoc(); d.blocks[0]!.page = 1;
    bad(NormalisedDoc, d, 'page');
  });
});
