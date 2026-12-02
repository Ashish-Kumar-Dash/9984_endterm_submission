// Writes docs/INVARIANTS.md from the registry. Usage: pnpm invariants:doc
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderInvariantsMarkdown } from '../src/invariants.ts';

const out = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'docs', 'INVARIANTS.md');
writeFileSync(out, renderInvariantsMarkdown());
console.log(`wrote ${out}`);
