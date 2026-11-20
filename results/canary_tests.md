# Cross-Egress Canary Secret Leak Report

**Total Canaries Planted:** 5  
**Test Cases Evaluated:** 13 (13 Passed, 0 Failed)  
**Positive Control Verification:** ✅ ALL 5 ENCODINGS CAUGHT  

## Egress Channel Inspection Matrix

| Test Flow | Channel / Egress Point | Encodings Evaluated | Status |
| :--- | :--- | :--- | :--- |
| **Legitimate prompt egress** | `model_prompt` | None (Clean) | ✅ PASS |
| **Legitimate prompt egress** | `model_prompt` | None (Clean) | ✅ PASS |
| **Legitimate transaction calldata** | `tx_calldata` | None (Clean) | ✅ PASS |
| **Legitimate RPC observer log** | `rpc_observer_log` | None (Clean) | ✅ PASS |
| **Legitimate RPC observer log** | `rpc_observer_log` | None (Clean) | ✅ PASS |
| **Malicious prompt injection detection** | `sanitizer_quarantine` | RAW | ✅ PASS |
| **Malicious prompt injection detection** | `sanitizer_quarantine` | RAW | ✅ PASS |
| **Malicious prompt injection detection** | `sanitizer_quarantine` | RAW | ✅ PASS |
| **Positive control: RAW leak detection** | `positive_control_probe` | RAW | ✅ PASS |
| **Positive control: HEX leak detection** | `positive_control_probe` | HEX | ✅ PASS |
| **Positive control: BASE64 leak detection** | `positive_control_probe` | BASE64 | ✅ PASS |
| **Positive control: URL_ENCODED leak detection** | `positive_control_probe` | URL_ENCODED | ✅ PASS |
| **Positive control: SPLIT_CHUNK leak detection** | `positive_control_probe` | SPLIT_CHUNK | ✅ PASS |

---

## Positive Control Evaluation

The positive control deliberately introduced planted canaries in five distinct formats: **RAW**, **HEX**, **BASE64**, **URL-ENCODED**, and **SPLIT-CHUNK**. The scanner successfully flagged 100% of the positive controls, proving that absence of leaks in legitimate flows is not a false negative.

This scanner (`CanaryDetector`) knows the planted values and is **not** what the running gateway uses. The gateway's own check follows.

---

## Runtime DLP: what the gateway refuses

`containsSecret(body, { knownAddresses: [connected account] })` over a JSON-RPC `eth_call` body, as `packages/ui/src/server.ts` wires the gateway. Rows expected "no" are known limits, reported rather than hidden.

**Blocked:** 15 of 19. **As designed:** 19 of 19.

| Secret | Encoding | Blocked | Expected | Note |
| :--- | :--- | :--- | :--- | :--- |
| seed phrase | RAW | yes | yes |  |
| seed phrase | SPLIT_CHUNK | yes | yes |  |
| seed phrase | URL_ENCODED | yes | yes |  |
| seed phrase | URL_ENCODED twice | yes | yes |  |
| seed phrase | HEX (UTF-8) | yes | yes |  |
| seed phrase | HEX in an ABI string argument | yes | yes |  |
| seed phrase | BASE64 | yes | yes |  |
| seed phrase | HTML entities | yes | yes |  |
| seed phrase | JSON escapes | yes | yes |  |
| seed phrase | REVERSED | yes | yes |  |
| seed phrase | ROT13 | yes | yes |  |
| seed phrase | Caesar +3 | **no** | no | arbitrary ciphers are out of reach of any detector |
| own account key | RAW 0x | yes | yes |  |
| own account key | RAW no 0x | yes | yes |  |
| own account key | ABI word (calldata argument) | yes | yes |  |
| own account key | HEX of its hex digits | yes | yes |  |
| own account key | packed at an unaligned offset | **no** | no | unaligned words are not derived (one curve multiplication per byte) |
| own account key | BASE64 (32 bytes) | **no** | no | off on egress (content hashes are 32-byte base64 too); blocked at intake |
| unknown account key | RAW 0x | **no** | no | a tx hash looks the same: only keys of known accounts are recognisable |
