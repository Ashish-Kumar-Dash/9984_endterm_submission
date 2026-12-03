# sepolia-layer (Non-Runtime Verification & Smoke Tools)

This directory contains standalone Sepolia verification scripts, deployment and registry checks, and an offline and a live smoke runner (`smoke:offline`, `smoke:live`).

**Not part of the runtime application:** no file in `packages/*` imports `sepolia-layer`. The live application uses `@acl/egress`, `@acl/builder`, `@acl/signer`, `@acl/orchestrator`, and `@acl/ui`.
