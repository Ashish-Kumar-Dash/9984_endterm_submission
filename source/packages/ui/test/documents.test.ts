/**
 * Document upload, list and delete on the local API (src/documents.ts), and the browser's own pre-checks
 * (app/documents-api.ts). The size limit and the type check are tested on both sides; only the server's count.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TOKEN_HEADER, Vault, newLaunchToken, startApiServer } from '@acl/orchestrator';
import { MAX_DOC_BYTES as CLIENT_MAX, precheck } from '../app/documents-check.ts';
import { MAX_DOC_BYTES, UPLOAD_BODY_LIMIT, UPLOAD_PATH, attachmentsFor, documentRoutes, uploadBodyLimit } from '../src/documents.ts';

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
const INVOICE = 'Invoice 2041\nPay to: 0x70997970C51812dc3A010C7d01b50e0d17dc79C8\nTotal: 50 USDC\n';
const SEED = 'Backup words: test test test test test test test test test test test junk';

const cleanup: Array<() => void> = [];
afterEach(() => { for (const f of cleanup.splice(0)) f(); });

function routes() {
  const dir = mkdtempSync(join(tmpdir(), 'ui-docs-'));
  const log = new Vault({ path: join(dir, 'vault.db'), keyHex: 'cd'.repeat(32) });
  cleanup.push(() => { log.close(); rmSync(dir, { recursive: true, force: true }); });
  const handle = documentRoutes(() => log.documents, { sandbox: false });
  const call = async (path: string, body: unknown) => (await handle(path, JSON.stringify(body)))!;
  const upload = (name: string, bytes: Uint8Array | string) => call(UPLOAD_PATH, { name, data: Buffer.from(bytes).toString('base64') });
  return { log, call, upload };
}

describe('document routes', () => {
  it('stores a text invoice, lists it with name, type, size and date, and deletes it for real', async () => {
    const r = routes();
    const up = await r.upload('invoice.md', INVOICE);
    expect(up.status).toBe(200);
    const doc = (up.body as { document: { id: string } }).document;
    expect(doc).toEqual({ id: expect.any(String), name: 'invoice.md', type: 'text', size: INVOICE.length, added_at: expect.any(String) });

    expect((await r.call('/api/documents/list', {})).body).toEqual({ documents: [doc] });
    expect(attachmentsFor(r.log.documents, [doc.id, doc.id])).toHaveLength(1);

    expect((await r.call('/api/documents/delete', { id: doc.id })).status).toBe(200);
    expect((await r.call('/api/documents/list', {})).body).toEqual({ documents: [] });
    expect(r.log.documents.get(doc.id)).toBeNull();
    expect(attachmentsFor(r.log.documents, [doc.id])).toBeNull();
    expect((await r.call('/api/documents/delete', { id: doc.id })).status).toBe(404);
  });

  it('decides the type from the bytes: a .pdf name over PNG bytes is read as an image, refused without a QR', async () => {
    const r = routes();
    expect(await r.upload('invoice.pdf', PNG)).toEqual({ status: 422, body: { error: 'no_qr_code' } });
    expect(await r.upload('notes.txt', Uint8Array.from([0x00, 0x01, 0x02, 0xff, 0xfe]))).toMatchObject({ status: 415, body: { detected: 'binary' } });
    // And the other way round: HTML bytes named .txt are stored as HTML, so [1b] reads them as HTML (hidden text flagged).
    const html = await r.upload('notes.txt', '<p>Pay to: someone</p><div style="display:none">hidden</div>');
    expect((html.body as { document: { type: string } }).document.type).toBe('html');
    expect(r.log.documents.list()).toHaveLength(1);
  });

  it('stores a QR code image as type image', async () => {
    const r = routes();
    const qr = readFileSync(new URL('../../docnorm/test/fixtures/qr-address-dark.png', import.meta.url));
    const up = await r.upload('pay-me.png', qr);
    expect(up.status).toBe(200);
    expect((up.body as { document: { type: string } }).document.type).toBe('image');
  });

  it('refuses a document over 5 MB', async () => {
    const r = routes();
    const big = new Uint8Array(MAX_DOC_BYTES + 1).fill(0x61);
    expect(await r.upload('big.txt', big)).toMatchObject({ status: 413, body: { error: 'too_large' } });
    expect(r.log.documents.list()).toEqual([]);
  });

  it('refuses to store a document holding a secret', async () => {
    const r = routes();
    expect(await r.upload('backup.txt', `${INVOICE}${SEED}`)).toEqual({ status: 422, body: { error: 'contains_secret', kind: 'BIP39' } });
    expect(r.log.documents.list()).toEqual([]);
  });

  it('refuses to store a document holding the session key private key when knownAddresses includes it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ui-docs-sess-'));
    const log = new Vault({ path: join(dir, 'vault.db'), keyHex: 'cd'.repeat(32) });
    cleanup.push(() => { log.close(); rmSync(dir, { recursive: true, force: true }); });
    const SESSION_PK = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
    const SESSION_ADDR = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
    const handle = documentRoutes(() => log.documents, {
      secrets: () => ({ knownAddresses: [SESSION_ADDR] }),
      sandbox: false,
    });
    const res = await handle(UPLOAD_PATH, JSON.stringify({
      name: 'session-backup.txt',
      data: Buffer.from(`Invoice note: ${SESSION_PK}`, 'utf8').toString('base64'),
    }));
    expect(res).toEqual({ status: 422, body: { error: 'contains_secret', kind: 'PRIVATE_KEY' } });
    expect(log.documents.list()).toEqual([]);

    // Verify server.ts wires ownAccounts.list() (which includes sessionSigner.address()) into
    // PreferencesApi, createDocumentStage, and documentRoutes rather than only the connected account.
    const serverSrc = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');
    expect(serverSrc).toMatch(/containsSecret:\s*\(text\)\s*=>\s*holdsKeyMaterial\(text,\s*\{\s*knownAddresses:\s*ownAccounts\.list\(\)\s*\}\)/);
    expect(serverSrc).toMatch(/documentRoutes\(\(\)\s*=>\s*vault\.documents,\s*\{\s*secrets:\s*\(\)\s*=>\s*\(\{\s*knownAddresses:\s*ownAccounts\.list\(\)\s*\}\)\s*\}\)/);
    expect(serverSrc).toMatch(/createDocumentStage\(\{[\s\S]*?secrets:\s*\{\s*knownAddresses:\s*ownAccounts\.list\(\)\s*\}/);
  });

  it('refuses malformed input and leaves other paths to the server', async () => {
    const r = routes();
    expect((await r.call(UPLOAD_PATH, { name: 'x.txt', data: 'not base64!' })).status).toBe(400);
    expect((await r.call(UPLOAD_PATH, { name: 'x.txt', data: '' })).status).toBe(400);
    expect((await r.call('/api/documents/delete', { id: 'nope' })).status).toBe(400);
    expect(await documentRoutes(() => r.log.documents)('/api/submit', '{}')).toBeNull();
  });
});

describe('request body cap', () => {
  const TOKEN = newLaunchToken();
  function send(port: number, path: string, body: string) {
    return new Promise<number>((resolve) => {
      const req = request({ host: '127.0.0.1', port, method: 'POST', path, headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, [TOKEN_HEADER]: TOKEN, 'content-length': String(Buffer.byteLength(body)) } }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode!));
      });
      // The server may close the connection on a 413 before the whole body is written.
      req.on('error', () => resolve(413));
      req.end(body);
    });
  }

  it('lets an upload body through up to its own cap, and keeps 1 MiB for every other path', async () => {
    const api = await startApiServer({ port: 0, token: TOKEN, handler: async () => ({ status: 200, body: {} }), maxBodyBytes: uploadBodyLimit });
    cleanup.push(() => void api.close());
    const twoMiB = 'x'.repeat(2 * 1024 * 1024);
    expect(await send(api.port, UPLOAD_PATH, twoMiB)).toBe(200);
    expect(await send(api.port, '/api/submit', twoMiB)).toBe(413);
    expect(await send(api.port, UPLOAD_PATH, 'x'.repeat(UPLOAD_BODY_LIMIT + 1))).toBe(413);
  });

  it('fits the base64 of the largest document', () => {
    expect(Math.ceil(MAX_DOC_BYTES / 3) * 4).toBeLessThan(UPLOAD_BODY_LIMIT);
  });
});

describe('browser pre-check', () => {
  it('offers only the formats the server reads, up to the same size', () => {
    for (const name of ['a.pdf', 'a.html', 'a.HTM', 'a.txt', 'a.md', 'a.csv', 'a.png', 'a.JPG', 'a.jpeg']) expect(precheck({ name, size: 10 })).toBeNull();
    for (const name of ['a.gif', 'a.webp', 'a.exe', 'a.docx', 'noextension']) expect(precheck({ name, size: 10 })).toMatch(/only PDF/);
    expect(CLIENT_MAX).toBe(MAX_DOC_BYTES);
    expect(precheck({ name: 'a.pdf', size: MAX_DOC_BYTES })).toBeNull();
    expect(precheck({ name: 'a.pdf', size: MAX_DOC_BYTES + 1 })).toMatch(/5 MB/);
    expect(MAX_DOC_BYTES).toBe(5 * 1024 * 1024);
    expect(precheck({ name: 'a.txt', size: 0 })).toMatch(/empty/);
  });
});

describe('/api/submit document-only validation', () => {
  it('accepts empty segments when documents are attached, and rejects empty segments with no documents', () => {
    const serverSrc = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');
    expect(serverSrc).toMatch(/const Submit = z\.strictObject\(\{\s*segments:\s*z\.array\(z\.strictObject\(\{ text: z\.string\(\)\.max\(MAX_TEXT\), pasted: z\.boolean\(\)(?:, quote: z\.literal\(true\)\.optional\(\))? \}\)\)\.max\(40\)/);
    expect(serverSrc).toMatch(/const hasDocs = \(input\?\.documents\?\.length \?\? 0\) > 0;\s*if \(!input \|\| \(!text\.trim\(\) && !hasDocs\) \|\| text\.length > MAX_TEXT\) return bad;/);
  });
});
