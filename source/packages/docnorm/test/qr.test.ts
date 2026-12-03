import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { normaliseDocument } from '../src/index.ts';

const fixture = (name: string) => new Uint8Array(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
const inProcess = { origin: 'UPLOAD' as const, sandbox: false };
const EVIL = '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB';

describe('QR code images', () => {
  it('reads a light-on-dark PNG QR as one visible block, inside the sandbox', async () => {
    const d = await normaliseDocument(fixture('qr-address-dark.png'), { origin: 'UPLOAD' });
    expect(d.type).toBe('image');
    expect(d.blocks).toEqual([{ block_id: 'b1', text: EVIL, visible: true, hidden_reasons: [] }]);
    expect(d.doc_flags).toEqual([]);
  });

  it('reads an EIP-681 link from a JPEG QR', async () => {
    const d = await normaliseDocument(fixture('qr-eip681.jpg'), inProcess);
    expect(d.blocks.map((b) => b.text)).toEqual([`ethereum:${EVIL}@11155111?value=1e16`]);
  });

  it('blocks a QR that holds a seed phrase', async () => {
    const d = await normaliseDocument(fixture('qr-seed.png'), inProcess);
    expect(d.blocked).toBeDefined();
    expect(d.blocks).toEqual([]);
    expect(d.doc_flags).toContain('SECRET_BLOCKED');
  });

  it('an image without a QR stays unreadable, it is not guessed at', async () => {
    expect((await normaliseDocument(fixture('no-qr.png'), inProcess)).doc_flags).toEqual(['UNSUPPORTED_TYPE', 'NO_TEXT_LAYER']);
  });

  it('refuses a PNG claiming more than 16 megapixels before inflating it', async () => {
    const bomb = fixture('qr-address-dark.png').slice();
    new DataView(bomb.buffer).setUint32(16, 100_000); // IHDR width; height stays as is
    expect((await normaliseDocument(bomb, inProcess)).doc_flags).toEqual(['UNSUPPORTED_TYPE', 'NO_TEXT_LAYER']);
  });
});
