# Architecture and trust-boundary diagram

```mermaid
flowchart TD
    subgraph Untrusted["Untrusted Inputs (Zero Authority)"]
        U["User Chat / Pasted Text"]
        D["Uploaded HTML / PDF / Text"]
        AG["External Agent (MCP client)"]
        PL["Local LLM: Planner [3] (sees handles and the user's words, no values)"]
        RD["Local LLM: Reader [4] (sees short windows of document text, picks among candidates)"]
        MX["Local LLM, not on the signing path: Explainer [4b], Preference Compiler"]
    end

    subgraph TrustedCode["Trusted Deterministic Code (Authority)"]
        S["[1a] Sanitiser (secret block, paste tags)"]
        HT["[2] Handle Table (values stay here)"]
        DN["[1b] DocNorm (sandboxed child, visibility)"]
        CN["[1c] Candidates P1-P6 (visible-only, arithmetic, BEC)"]
        MCP["MCP Gateway (stdio) + loopback bridge (AGENT_PROPOSED, no confirm route)"]
        RES["[5] Resolver + Bridge (provenance labels)"]
        POL["[6] Policy Engine R1-R18 (run #1 pre-build, #2 post-verify, #3 at confirm)"]
        BLD["[7] Builder + [8] Assertions Spec (smart account only)"]
        VER["[9] Verifier K1-K4 (viem + cast or ethers), K6 Post-Mining Check"]
        MACH["[10] RequestFlow & K5 approvalDigest (EF-AL/approval/v1)"]
        AUDIT["[12] Encrypted Hash-Chained AuditLog + Vault"]
    end

    subgraph Boundary["Signing & Network Boundaries"]
        UI["[U] Confirmation UI (RenderModel + Digest)"]
        WAL["[11] User's Wallet (MetaMask; AnvilTestSigner in test builds)"]
        SP["[S] Session Signer (separate process, session key only)"]
        WP["Wallet's own RPC provider (MetaMask default)"]
        EGR["[13] Egress Gateway (default-deny RPC allowlist, CentralEgress, optional Tor/Jitter)"]
        BK["RPC Backends: Tier 1 Helios / Tier 2 public providers, cross-checked / own node / local Anvil"]
        CHAIN["Ethereum Chain"]
    end

    U --> S --> HT
    HT -->|"handles only"| PL
    PL -->|"typed IntentIR: handles"| RES
    HT -->|"values behind the handles"| RES
    D --> DN --> CN
    CN -->|"rules P1-P6 decide when they can"| RES
    CN -->|"undecided: candidates + text windows"| RD
    RD -->|"candidate ids only, re-checked by the rules"| RES
    AG --> MCP
    MCP -->|"proposal, skips the model"| POL
    RES --> POL
    POL -->|"ALLOW_AUTO / REQUIRE_CONFIRM"| BLD --> VER --> POL
    POL --> MACH --> UI
    UI -->|"user approves digest"| MACH
    MACH -->|"payload that hashes to the digest"| WAL
    MACH -->|"ALLOW_AUTO inside a session permission"| SP
    WAL -->|"default: signed tx"| WP --> CHAIN
    WAL -.->|"only if the wallet's network points at the gateway"| EGR
    SP -->|"signed redemption, broadcast by the server"| EGR
    EGR --> BK --> CHAIN
    VER -->|"K6 reads the mined tx"| EGR
    MACH --> AUDIT
    EGR --> AUDIT
```

## Trust-boundary summary
- **Model (`[3]`, `[4]`, `[4b]`, `PREFERENCES_COMPILER`):** Zero authority; outputs are schema-validated (`IntentIR`, candidate IDs, prose filtered by `G10`) and never choose addresses, amounts, or policy verdicts. The planner `[3]` gets handles from the handle table `[2]`, never values. The reader `[4]` is called only for a document the candidate rules could not decide; it sees short windows of the document's text and can only pick among the candidates code found.
- **External agent (MCP):** The MCP gateway is a stdio server the agent starts. It sends a proposal over a loopback bridge (per-launch token, rate limit) to the app, which labels it `AGENT_PROPOSED` and runs it through policy, build and verify. The bridge has no confirm route.
- **Deterministic Code (`[1a]`–`[10]`):** Enforces visibility (`P1`), provenance (`R3`/`R14`), limits (`R4`/`R5`), dual calldata decoding (`K1`), and `approvalDigest` TOCTOU binding (`K5` in `RequestFlow` + `[S]`).
- **Wallet (`[11]`) and session signer (`[S]`):** MetaMask holds the account key and signs in the browser; it is given the payload, not the digest. `AnvilTestSigner` signs test transactions. `[S]` is a separate child process (`packages/signer/src/processManager.ts`) that holds the session key only and signs session redemptions; it takes the policy snapshot from the parent, and what bounds a redemption is the delegation's on-chain caveats.
- **External Services (`[13]`):** All of this app's RPC traffic routes through the checking Egress Gateway and `CentralEgress` host allowlist, to one of the backend tiers (Helios, cross-checked public providers, the user's own node, or local Anvil). MetaMask's traffic, its broadcast included, goes through the gateway only when MetaMask's network points at it (on its built-in Sepolia, MetaMask uses its own provider; the `walletRoute: GATEWAY_ONLY` setting refuses to sign otherwise); `K6` verifies the mined transaction on-chain against the approved payload.
