# Architecture & Trust Boundaries Diagram

```mermaid
flowchart TD
    subgraph Untrusted["Untrusted Inputs (Zero Authority)"]
        U["User Chat / Pasted Text"]
        D["Uploaded HTML / PDF / Text"]
        M["Local LLM (llama-server): Planner [3], Reader [4], Explainer [4b], Preference Compiler"]
    end

    subgraph TrustedCode["Trusted Deterministic Code (Authority)"]
        S["[1a] Sanitiser (secret block, paste tags, handles)"]
        DN["[1b] DocNorm (sandboxed child, visibility)"]
        CN["[1c] Candidates P1-P6 (visible-only, arithmetic, BEC)"]
        RES["[5] Resolver + Bridge (provenance labels)"]
        POL["[6] Policy Engine R1-R18 (run #1 pre-build, #2 post-verify, #3 at confirm)"]
        BLD["[7] Builder + [8] Assertions Spec"]
        VER["[9] Verifier K1-K4 (viem + cast, eth_simulateV1)"]
        MACH["[10] RequestFlow & K5 approvalDigest (EF-AL/approval/v1)"]
        AUDIT["[12] Encrypted Hash-Chained AuditLog + Vault"]
    end

    subgraph Boundary["Signing & Network Boundaries"]
        UI["[U] Confirmation UI (RenderModel + Digest)"]
        WAL["[11] Wallet / Signer (MetaMask, AnvilTestSigner, SessionKey [S])"]
        EGR["[13] Egress Gateway (default-deny RPC allowlist, CentralEgress, optional Tor/Jitter)"]
        CHAIN["Ethereum Node / Chain + K6 Post-Mining Verification"]
    end

    U --> S
    D --> DN --> CN
    S --> M
    M -->|typed IntentIR / labels only| RES
    CN --> RES
    RES --> POL
    POL -->|ALLOW_AUTO / REQUIRE_CONFIRM| BLD --> VER --> POL
    POL --> MACH --> UI
    UI -->|user approves digest| MACH --> WAL
    WAL -->|signed tx| EGR --> CHAIN
    CHAIN -->|receipt & mined tx| VER
    MACH --> AUDIT
    EGR --> AUDIT
```

## Trust Boundary Summary
- **Model (`[3]`, `[4]`, `[4b]`, `PREFERENCES_COMPILER`):** Zero authority; outputs are schema-validated (`IntentIR`, candidate IDs, prose filtered by `G10`) and never choose addresses, amounts, or policy verdicts.
- **Deterministic Code (`[1a]`–`[10]`):** Enforces visibility (`P1`), provenance (`R3`/`R14`), limits (`R4`/`R5`), dual calldata decoding (`K1`), and `approvalDigest` TOCTOU binding (`K5` in `RequestFlow` + `[S]`).
- **Wallet (`[11]`):** Holds private keys; MetaMask signs in the browser, `AnvilTestSigner` signs test txs, and `[S]` signs session redemptions in an isolated child process.
- **External Services (`[13]`):** All of this app's RPC traffic routes through the checking Egress Gateway and `CentralEgress` host allowlist, and MetaMask's only when MetaMask's network points at the gateway (on its built-in Sepolia, MetaMask uses its own provider); `K6` verifies the mined transaction on-chain against the approved payload.
