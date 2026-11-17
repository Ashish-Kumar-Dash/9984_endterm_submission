# Cross-Egress Canary Secret Leak Report

**Timestamp:** 2026-11-16T19:06:01.962Z  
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
