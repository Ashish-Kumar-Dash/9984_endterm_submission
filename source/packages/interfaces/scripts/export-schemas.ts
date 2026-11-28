// Writes /schemas from the zod sources. Usage: pnpm schemas
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSchemaFiles } from '../src/export.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'schemas');
const files = buildSchemaFiles();
for (const [rel, content] of Object.entries(files)) {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
}
console.log(`wrote ${Object.keys(files).length} files to ${root}`);
