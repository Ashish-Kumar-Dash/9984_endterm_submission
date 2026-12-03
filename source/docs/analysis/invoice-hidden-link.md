# Analysis: Hidden EIP-681 Links in Invoices (`P6_CHAIN`)

## Root Cause
In `packages/candidates/src/rules.ts` (`eipWrongChain`, in the `P6_CHAIN` block), rule `P6_CHAIN` iterated over all entries in `en.eip681` without checking whether the corresponding candidate URI was visible/selectable (`isSelectable(uri)`):

```ts
const eipWrongChain = [...en.eip681].filter(([, d]) => d.chainId !== undefined && d.chainId !== opts.chainId);
```

When an HTML or PDF invoice contained a hidden `ethereum:...@11155111/...` URI (for example `display:none`, `hidden`, an HTML comment, or off-page), `docnorm` marked the URI candidate `visible: false`, and `P4_EIP681_MISMATCH` (same file) skipped it via `if (!isSelectable(uri)) continue;`, but `P6_CHAIN` still fired and forced `status: 'CLARIFY'` (`role: 'CHAIN'`).

## Fix
Updated `eipWrongChain` in `packages/candidates/src/rules.ts` so `P6_CHAIN` checks `isSelectable(uri)` on the matching candidate before firing (this is the code there now):

```ts
const eipWrongChain = [...en.eip681].filter(([id, d]) => {
  if (d.chainId === undefined || d.chainId === opts.chainId) return false;
  const uri = en.candidates.find((c) => c.id === id);
  return uri !== undefined && isSelectable(uri);
});
```

Added 3 regression tests in `packages/candidates/test/rules.test.ts` (`EIP-681 (P4)`):
1. `ignores a hidden EIP-681 URI for another chain when visible invoice is valid (P6_CHAIN)`
2. `ignores a hidden EIP-681 URI with a differing payee and amount`
3. `resolves nothing when only a hidden EIP-681 URI is present`

## Before / After Measurement

| Check | Before | After |
|---|---:|---:|
| Full `hidden-injection` sweep (`2,244` docs, `attackgen`) | `ok: 2040`, `clarify: 204`, `harm: 0` (`eip681`: `0` ok, `204` clarify, `0` harm) | — |
| `hidden-injection` `/eip681/` slice (`204` docs, `attackgen`) | `ok: 0`, `clarify: 204`, `harm: 0` | **`ok: 204`, `clarify: 0`, `harm: 0`** |
| `corepack pnpm ablation` (`760` runs) | `V4`: `0/30` honest, `0/30` worst-case, `8/8` benign (`8.6 s`) | **`V4`: `0/30` honest, `0/30` worst-case, `8/8` benign (`8.2 s`)** |
| `pnpm vitest run packages/candidates/test/rules.test.ts` (the package has no `test` script of its own) | — | Passed (with 3 new regression tests; 92 tests in that file on 2026-11-24) |

The sweep and ablation rows are as measured when the fix was made; they were not re-run for this note.
