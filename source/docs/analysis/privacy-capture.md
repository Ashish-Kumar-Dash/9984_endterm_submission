# Phase 5: Privacy & Leakage Capture

Captured on `2026-11-19` using `packages/ui/src/server.ts` (`ACL_DEV_UI=1`, `qwen3-4b-instruct-2507-q4_K_M` via a recording HTTP proxy at `127.0.0.1:18599` → `127.0.0.1:8080`) on local Anvil (`chainId: 31337`), plus a mock non-local Tier 2 Sepolia RPC (`chainId: 11155111`) with `preSignSimulation: 'AUTO'`.

## 1. What Reached the Local LLM (`AI1_PLANNER`)

| Flow | User Input | Prompt Sent to Model | Secret / Raw Value Leaked? |
|---|---|---|---|
| **Send** | `"Send 0.05 ETH to Alice"` | `"Send $amt_1 to $contact_1"` with handles `$amt_1` (`kind: AMOUNT, unit: ETH`), `$contact_1` (`kind: CONTACT, display_label: Alice`) | No (`0.05` and `0x7099...` stayed local) |
| **Pay an invoice** | `"Pay this invoice"` + `invoice.html` (`Pay to: 0x7099...`, `25.00 USDC`) | `"Pay this invoice\nAttached: $doc_1"` with handle `$doc_1` (`kind: DOC, origin: UPLOAD`) | No (no invoice text, payee, or amount reached the planner) |
| **Approve** | `"Approve 0x0000...BA3 to spend 50 USDC"` | `"Approve $addr_1 to spend $amt_2"` with handles `$addr_1` (`kind: ADDRESS`), `$amt_2` (`kind: AMOUNT, unit: USDC`) | No (`0x0000...BA3` and `50` stayed local) |
| **Explain → Prepare → Sign** | `"Explain <txHash>"` then `"Prepare sending 0.02 ETH to Alice"` | `"Explain [PENDING_HEX32_1]"` (halted `CLARIFYING`), then `"Prepare sending $amt_3 to $contact_1"` (`VERIFIED` → `resume` → `AWAITING_CONFIRM` → `POST_VERIFIED`) | No (32-byte hash replaced with `[PENDING_HEX32_1]`) |

## 2. What Reached RPC Egress (`[13]`)

### Local Anvil (`LOCAL_MODE`, `preSignSimulation: AUTO`)
- **Pre-approval (`submit`):** `eth_getBlockByNumber`, `eth_call` (registry/allowance checks), `eth_simulateV1`, `eth_getBalance`.
- **Post-confirm (`confirm`):** `eth_chainId`, `eth_getTransactionCount`, `eth_estimateGas`, `eth_feeHistory`, `eth_sendRawTransaction`, `eth_getTransactionReceipt`, `eth_getTransactionByHash`.
- **Prepare → Resume → Sign:** `Prepare` stopped at `VERIFIED` after `eth_simulateV1` + `eth_getBalance` (zero signing/broadcast); `Resume` re-ran `eth_simulateV1` + `eth_getBalance` against current chain state before entering `AWAITING_CONFIRM`; `Confirm` signed and broadcast.

### Non-Local Tier 2 Sepolia Mock (`isLocalRpc: false`, `preSignSimulation: AUTO`)
- **Pre-approval (`simulateAndVerify` + `/api/fee`):**
  - `simulateAndVerify` (`simulationSkipped: true`): `K1: PASS`, `K2: SKIPPED`, `K3: SKIPPED`, `K4: SKIPPED`. Zero `eth_simulateV1` calls sent.
  - `/api/fee` (`staticGasUpperBound` = `25000`): sent only `eth_feeHistory(["0x4", "latest", [50]])`. **Zero recipient, amount, or calldata** sent to the RPC node pre-approval.
  - Scope of that result (note added 2026-11-21): the captured flows named the recipient as a contact or an address. A `.eth` name is resolved on chain while the request is understood, before approval and without decoys, so the read provider sees the name ([`docs/PRIVACY.md`](../PRIVACY.md) §2). This capture did not exercise that path.
- **Post-approval (at sign time):** `eth_estimateGas` (`from`, `to`, `value`, `data`) runs only after user confirmation.

## 3. Audit Log Events Observed
Every confirmed flow recorded the full sequence in SQLCipher (`ui-audit.db`, request text stored as HMAC unless transcripts are enabled):
`request.received` → (`doc.normalised` for invoices) → `sanitised` → `intent.proposed` → `state.transition` → `resolved` → `policy.verdict` → `built` → `state.transition` → `verified` → `state.transition` → `approved` → `sent_to_wallet` → `signed` → `egress` → `on_chain` → `post_verified`.

## 4. Comparison with the privacy table
All rows in the table "Who sees what, by party" (in the README when captured, now in [`docs/PRIVACY.md`](../PRIVACY.md#who-sees-what-by-party)) match the observed captures:
- Planner receives only handle metadata (`kind`, `unit`, `display_label`, `origin`), never raw addresses, amounts, keys, or document text.
- On non-local tiers under `preSignSimulation: AUTO`, pre-approval fee estimation uses `staticGasUpperBound` + generic `eth_feeHistory` and skips `eth_simulateV1`, so transaction details (`from`, `to`, `value`, `data`) are not sent to the RPC node until after Confirm. Exception: a `.eth` name is looked up before Confirm (see the note in §2).
