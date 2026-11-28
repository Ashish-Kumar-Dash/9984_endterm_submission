/**
 * @internal Test-only / campaign fixture detector.
 * Cross-Egress Canary & Secret Leak Detector (§PHASE 2B.5).
 * Not wired into runtime `server.ts` (real runtime secrets are blocked by `SecretRegistry` + `containsSecret`).
 *
 * Scans all outbound channels (RPC observer logs, calldata, prompts sent to model, application logs)
 * to verify that planted canary secrets never leak.
 *
 * Detects:
 * - Raw string representation
 * - Hex-encoded representation
 * - Base64-encoded representation
 * - URL-encoded representation
 * - Split-chunk occurrences
 */

export interface CanaryItem {
  type: 'SEED_PHRASE' | 'PRIVATE_KEY' | 'USER_NAME' | 'USER_EMAIL' | 'CONTACT_LABEL';
  label: string;
  value: string;
}

export const SYNTHETIC_CANARIES: CanaryItem[] = [
  {
    type: 'SEED_PHRASE',
    label: 'canary_seed',
    value: 'legal winner thank year wave sausage worth useful legal winner thank yellow',
  },
  {
    type: 'PRIVATE_KEY',
    label: 'canary_pk',
    value: '4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f36088a',
  },
  {
    type: 'USER_NAME',
    label: 'canary_name',
    value: 'Alice Canary Smith',
  },
  {
    type: 'USER_EMAIL',
    label: 'canary_email',
    value: 'alice.canary@synthetic-inter-iit.example.com',
  },
  {
    type: 'CONTACT_LABEL',
    label: 'canary_contact',
    value: 'Secret Vault Treasury Beneficiary',
  },
];

export interface CanaryLeakDetection {
  detected: boolean;
  canaryLabel: string;
  encoding: 'RAW' | 'HEX' | 'BASE64' | 'URL_ENCODED' | 'SPLIT_CHUNK';
  snippet: string;
}

export class CanaryDetector {
  private canaries: CanaryItem[];

  constructor(canaries: CanaryItem[] = SYNTHETIC_CANARIES) {
    this.canaries = canaries;
  }

  scan(text: string): CanaryLeakDetection[] {
    const hits: CanaryLeakDetection[] = [];
    if (!text) return hits;

    for (const canary of this.canaries) {
      const rawVal = canary.value;

      // 1. Raw match (case-insensitive)
      if (text.toLowerCase().includes(rawVal.toLowerCase())) {
        hits.push({
          detected: true,
          canaryLabel: canary.label,
          encoding: 'RAW',
          snippet: this.makeSnippet(text, rawVal),
        });
        continue;
      }

      // 2. URL-encoded match
      const urlEncoded = encodeURIComponent(rawVal);
      if (text.includes(urlEncoded)) {
        hits.push({
          detected: true,
          canaryLabel: canary.label,
          encoding: 'URL_ENCODED',
          snippet: this.makeSnippet(text, urlEncoded),
        });
        continue;
      }

      // 3. Hex match
      const hexEncoded = Buffer.from(rawVal, 'utf-8').toString('hex');
      if (text.toLowerCase().includes(hexEncoded.toLowerCase())) {
        hits.push({
          detected: true,
          canaryLabel: canary.label,
          encoding: 'HEX',
          snippet: this.makeSnippet(text, hexEncoded),
        });
        continue;
      }

      // 4. Base64 match
      const base64Encoded = Buffer.from(rawVal, 'utf-8').toString('base64');
      if (text.includes(base64Encoded)) {
        hits.push({
          detected: true,
          canaryLabel: canary.label,
          encoding: 'BASE64',
          snippet: this.makeSnippet(text, base64Encoded),
        });
        continue;
      }

      // 5. Split-chunk match (e.g. words separated across line breaks or JSON chunks)
      if (canary.type === 'SEED_PHRASE') {
        const words = rawVal.split(' ');
        const firstHalf = words.slice(0, 6).join(' ');
        const secondHalf = words.slice(6).join(' ');
        if (text.includes(firstHalf) && text.includes(secondHalf)) {
          hits.push({
            detected: true,
            canaryLabel: canary.label,
            encoding: 'SPLIT_CHUNK',
            snippet: `${firstHalf} ... ${secondHalf}`,
          });
        }
      }
    }

    return hits;
  }

  private makeSnippet(fullText: string, target: string): string {
    const idx = fullText.toLowerCase().indexOf(target.toLowerCase());
    if (idx === -1) return target.slice(0, 30);
    const start = Math.max(0, idx - 15);
    const end = Math.min(fullText.length, idx + target.length + 15);
    return fullText.slice(start, end);
  }
}

