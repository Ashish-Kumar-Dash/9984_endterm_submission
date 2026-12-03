# Worked example: `"Send 0.05 ETH to Alice"` (captured on Anvil with `qwen3-4b-instruct-2507-q4_K_M`)

This trace was captured against a live local Anvil node (`chainId: 31337`), `llama-server` serving `qwen3-4b-instruct-2507-q4_K_M` at `http://127.0.0.1:8080`, and `packages/ui/src/server.ts` with `ACL_DEV_UI=1` (`request_id: df83f856-b12a-4fea-b70b-7eac5cc56b23`).

Authority legend:
- `[U]` User input / explicit confirmation
- `[M]` Local LLM planner (`qwen3-4b-instruct-2507-q4_K_M`) — untrusted proposal only
- `[P]` Deterministic parser / sanitiser / resolver / policy engine
- `[B]` Deterministic transaction builder
- `[V]` Verifier (K1–K6) and pre-sign simulator
- `[S]` Signer (`AnvilTestSigner`)
- `[E]` Egress gateway (Tier 3: `LOCAL_MODE`)
- `[C]` On-chain Anvil state

---

## Step-by-step trace

### 1. Intake and sanitisation (`RECEIVED` → `SANITISED`)
- **Authority:** `[P]`
- **Audit events:**
  - `seq 1` `request.received`: `text_hash = "521ee55bbd2a2a5739421ac6a9a24ef286719ec32814c123e2e50221078d6b1c"`
  - `seq 2` `sanitised`: `RECEIVED` → `SANITISED`
- **Sanitised text & handles:** `"Send 0.05 ETH to Alice"` is replaced with opaque handles before the LLM sees it: `"Send $amt_1 ETH to $contact_1"`, keeping the literal value (`0.05`) and contact (`Alice`) inside the local handle map.

### 2. Local LLM planner (`SANITISED` → `INTERPRETED`)
- **Authority:** `[M]` (proposal only; cannot supply raw addresses or bypass policy)
- **Audit events:**
  - `seq 3` `intent.proposed`:
    ```json
    {
      "mode": "EXECUTE",
      "action": "TRANSFER_NATIVE",
      "ambiguity_flags": [],
      "slots": {
        "amount": { "kind": "handle", "value": "$amt_1" },
        "asset": null,
        "batch": null,
        "chain": "anvil",
        "expiry": null,
        "limit": null,
        "recipient": { "kind": "handle", "value": "$contact_1" },
        "spender": null,
        "subject": null
      }
    }
    ```
  - `seq 4` `state.transition`: `SANITISED` → `INTERPRETED` (`detail: { "mode": "EXECUTE" }`)

### 3. Deterministic resolution (`INTERPRETED` → `RESOLVED`)
- **Authority:** `[P]`
- **Audit event:** `seq 5` `resolved`: `INTERPRETED` → `RESOLVED`
- **Resolved values & provenance:**
  - `chain_id`: `31337` (`source: USER`)
  - `action`: `transfer_native` (`source: USER`)
  - `token`: `eth` (`source: USER`)
  - `recipient`: `0x70997970C51812dc3A010C7d01b50e0d17dc79C8` (`source: ADDRESS_BOOK`, `contact_label: "Alice"`, `untrusted: false`)
  - `amount`: `50000000000000000` wei (`0.05 ETH`, `source: USER`, `untrusted: false`)

### 4. Policy check #1 (`RESOLVED` → `POLICY_CHECKED`)
- **Authority:** `[P]`
- **Audit event:** `seq 6` `policy.verdict`:
  - `status`: `REQUIRE_CONFIRM`
  - `rule_ids`: `["R3", "R4"]`
  - `reason`: `"R3 Provenance of sensitive fields: recipient; R4 Amount limits and provenance"`

### 5. Build (`POLICY_CHECKED` → `PREPARED`)
- **Authority:** `[B]`
- **Audit events:**
  - `seq 7` `built`: `{ "assertions": "simulation-only", "kind": "TX" }` (user account `0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266` is a plain EOA on Anvil, so no on-chain `OutcomeAssertions` wrapper is attached).
  - `seq 8` `state.transition`: `POLICY_CHECKED` → `PREPARED`
- **Built call:**
  ```json
  {
    "kind": "TX",
    "chain_id": 31337,
    "from": "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
    "calls": [
      {
        "to": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
        "value": "50000000000000000",
        "data": "0x"
      }
    ]
  }
  ```

### 6. Pre-sign simulation, K1–K5 verification and policy check #2 (`PREPARED` → `VERIFIED` → `AWAITING_CONFIRM`)
- **Authority:** `[V]`, `[E]`, `[P]`
- **Egress calls during simulation and verification:**
  - `egress #4`: `eth_getBlockByNumber` (82 B)
  - `egress #5`: `eth_call` (136 B)
  - `egress #6`: `eth_call` (136 B)
  - `egress #7`: `eth_simulateV1` (288 B)
  - `egress #8`: `eth_getBalance` (115 B)
  - `egress #9`: `eth_getBalance` (115 B)
- **Render model (`RM.v1`) and approval digest:**
  - `digest`: `0x6aca08030d221eb7a957cede1b7d0df2011dfd45e0bc969685019dccb58ba2d4`
  - `confirmation`: `"NORMAL"`
  - `assertions_plain`: `["Simulation-only: no on-chain assertion on this transaction."]`
  - `public_disclosure`: `["your address", "recipient", "amount", "time", "gas"]` (as captured; since 2026-11-24 the list depends on the action, and for this payment reads "your address, the recipient, the amount of ETH, when it was sent, the fee you paid": `publicDisclosureFor` in `packages/orchestrator/src/public-disclosure.ts`)
- **Audit events:**
  - `seq 9` `verified`: `PREPARED` → `VERIFIED` (`status: REQUIRE_CONFIRM`, `rule_ids: ["R3", "R4"]`, `digest: 0x6aca08030d221eb7a957cede1b7d0df2011dfd45e0bc969685019dccb58ba2d4`)
  - `seq 10` `state.transition`: `VERIFIED` → `AWAITING_CONFIRM`

### 7. User confirmation and policy check #3 (`AWAITING_CONFIRM` → `SENT_TO_WALLET`)
- **Authority:** `[U]`, `[P]`
- **Audit events:**
  - `seq 11` `approved`: user confirms `digest: 0x6aca08030d221eb7a957cede1b7d0df2011dfd45e0bc969685019dccb58ba2d4` and full `render_model` (`RM.v1`). Policy check #3 re-runs at confirm time before releasing to the wallet.
  - `seq 12` `sent_to_wallet`: `AWAITING_CONFIRM` → `SENT_TO_WALLET` (`RequestFlow` verifies `boundDigest` and one-shot invalidates it).

### 8. Signing (`AnvilTestSigner`)
- **Authority:** `[S]`, `[E]`
- **Egress calls to populate nonce, gas, and fee parameters:**
  - `egress #10`: `eth_chainId` (47 B)
  - `egress #11`: `eth_getTransactionCount` (126 B)
  - `egress #12`: `eth_estimateGas` (206 B)
  - `egress #13`: `eth_feeHistory` (88 B)
- **Audit event:**
  - `seq 13` `signed`: `signer: "AnvilTestSigner"`,
    `raw_tx: "0xf86c0684713efc7c8252089470997970c51812dc3a010c7d01b50e0d17dc79c887b1a2bc2ec500008082f4f6a02a2a599763d3beb72aff4095f64e303f80a36720437744e333c005f5b4ae5c2aa06a7ae1cba8df7e6e9b5427461574d0c6dd9ab2b948ae09094378476f6149a11b"`

### 9. Broadcast and receipt (`[E]`, `[C]`)
- **Authority:** `[E]`, `[C]`
- **Egress calls:**
  - `egress #14`: `eth_sendRawTransaction` (295 B)
  - `egress #15`: `eth_getTransactionReceipt` (142 B)
- **Audit events:**
  - `seq 14` `egress`: `{ "dest": "rpc", "purpose": "broadcast", "tx_hash": "0xb64d0ccbd0e77ce7fccf3cdd658a5987f581e40acb0533d45cec4c2e8f66b66d", "via": "direct" }`
    (as captured. Since d8ffa48 (2026-11-21) this event reads `{ "purpose": "broadcast", "by": "app", "tx_hash": ... }`: `via` came from the setting, not the route taken. Each egress call above is now also an `egress` audit event of this request, with its provider, methods and route and no parameters, shown in the Audit tab; see [`PRIVACY.md`](PRIVACY.md#who-sees-what-by-party).)
  - `seq 15` `on_chain`: `{ "block": "0x7", "public_fields": ["from", "to", "value", "gas", "time"], "tx_hash": "0xb64d0ccbd0e77ce7fccf3cdd658a5987f581e40acb0533d45cec4c2e8f66b66d" }`

### 10. K6 post-mining verification (`SENT_TO_WALLET` → `POST_VERIFIED`)
- **Authority:** `[V]`, `[E]`, `[C]`
- **Egress call:**
  - `egress #16`: `eth_getTransactionByHash` (141 B)
- **Audit event:**
  - `seq 16` `post_verified`: `SENT_TO_WALLET` → `POST_VERIFIED`
- **Final view:** `state: "POST_VERIFIED"`, `post_verified: true`, `tx_hash: "0xb64d0ccbd0e77ce7fccf3cdd658a5987f581e40acb0533d45cec4c2e8f66b66d"`.

---

## On-chain balance delta (`cast balance` / JSON-RPC)

| Account | Before (wei) | After (wei) | Delta |
| --- | ---: | ---: | ---: |
| Sender (`0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266`) | `9999999520844652619039` | `9999949480945633823039` | `-50039899018796000` wei (`-0.05 ETH` value `- 39899018796000` wei gas) |
| Alice (`0x70997970C51812dc3A010C7d01b50e0d17dc79C8`) | `10000000000000000000000` | `10000050000000000000000` | `+50000000000000000` wei (`+0.05 ETH`) |
