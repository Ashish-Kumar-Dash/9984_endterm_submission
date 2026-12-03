/**
 * QR code images (a payment QR someone sends: "0x…" or an EIP-681 "ethereum:" link). The QR's text becomes one
 * visible block, so the rest of [1b]/[1c] treats it like any other untrusted document: secret scan, EIP-681 checks,
 * explicit confirmation of the untrusted address (R3). Its address counts as the pay-to (candidates rules.ts, P2). Runs inside the sandbox like the other parsers.
 *
 * ponytail: only the QR is read, not other text printed in the image, and only the first QR jsQR finds. A screenshot
 * whose caption disagrees with its QR is not caught; add OCR / multi-QR if such images show up.
 */
import jpeg from 'jpeg-js';
import jsqr from 'jsqr';
import { PNG } from 'pngjs';
import type { Extracted } from './raw.ts';

// CommonJS package: Node's ESM import gives module.exports, whose `default` is the function.
const jsQR = jsqr.default;

/** 16 megapixels (64 MB of RGBA): far more than any QR photo needs, and a decompression bomb is refused before decoding. */
export const MAX_PIXELS = 16_000_000;

function rgba(bytes: Uint8Array): { data: Uint8ClampedArray; width: number; height: number } | null {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) {
    // PNG: width and height sit in the IHDR chunk at bytes 16..23; check them before inflating anything.
    if (bytes.length < 24) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(16) * view.getUint32(20) > MAX_PIXELS) return null;
    const png = PNG.sync.read(Buffer.from(bytes));
    return { data: new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.length), width: png.width, height: png.height };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    const img = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: MAX_PIXELS / 1e6, maxMemoryUsageInMB: 128 });
    return { data: new Uint8ClampedArray(img.data.buffer, img.data.byteOffset, img.data.length), width: img.width, height: img.height };
  }
  return null; // GIF, WebP: not decoded
}

/** The QR's text as a document, or null when the image is not a PNG/JPEG holding a readable QR code. */
export function extractQr(bytes: Uint8Array): Extracted | null {
  const img = rgba(bytes);
  if (!img) return null;
  // attemptBoth: light-on-dark QR codes (like a dark-mode wallet screen) are common.
  const code = jsQR(img.data, img.width, img.height, { inversionAttempts: 'attemptBoth' });
  if (!code?.data.trim()) return null;
  return { type: 'image', blocks: [{ text: code.data, reasons: [] }], flags: [] };
}
