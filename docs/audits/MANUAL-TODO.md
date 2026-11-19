# Manual TODOs (Human-Only Verification & Demo Steps)

Items in this file require human interaction (browser MetaMask extension, live Sepolia testnet funds, external Tor daemon, or video recording) and were **not** executed automatically.

1. **MetaMask on Sepolia (Browser Extension):**
   - Connect MetaMask to Sepolia (`chainId: 11155111`) in `corepack pnpm app:server` (`http://127.0.0.1:5173/#token=...`).
   - Verify plain-EOA flows (Send, Approve, Revoke, Explain→Prepare→Sign) and EIP-7702 Smart Account upgrade (`atomicCapability === 'supported'`) in MetaMask's own settings.
   - Verify ERC-7715 live session permission grant with production MetaMask (current automated tests cover Anvil + stubbed ERC-7715 only).

2. **Tor Daemon (`socks5h://127.0.0.1:9050`):**
   - Start a local Tor daemon if testing `TOR: ON` in Settings (strict fail-closed: refuses RPC calls when Tor is enabled and `127.0.0.1:9050` is unreachable).

3. **Demo Video Recording:**
   - Record the walkthrough following `docs/demo-script.md`.
