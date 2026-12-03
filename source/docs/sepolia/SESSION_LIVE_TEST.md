# Session permissions with a real MetaMask on Sepolia: runbook

How to run the session-permission flow ([`../session-permissions.md`](../session-permissions.md)) end to end against a
real MetaMask on Sepolia, and check the result from the chain. What the run of 2026-12-02/03 found is in
[`SESSION_LIVE_RESULTS.md`](SESSION_LIVE_RESULTS.md).

The user clicks in the app and in MetaMask. Everything else (starting the app, reading the chain, the checks) can be
done by whoever runs the terminal. Nobody needs a private key or a seed phrase: never paste one anywhere.

## Before you start

- **MetaMask extension 13.23.0 or later** (stable is enough; Flask is not needed). That is the first version with
  ERC-7715 Advanced Permissions (`wallet_requestExecutionPermissions`) for `native-token-periodic` and
  `erc20-token-periodic`, per MetaMask's Smart Accounts Kit docs.
- **A test account that is a MetaMask smart account** (MetaMask: account details > Switch to smart account). The app
  checks it at connect; Settings > Session permissions warns when it is not.
- **Sepolia ETH** on that account: about 0.02 for the payments and the session key's gas. For a USDC run, Sepolia
  USDC (`0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238`); without it, run in ETH as below.
- **Limits set** for the token in Settings (a grant above the hard cap, or for a token with no limit, is refused).
- **The recipient saved as a contact.** A contact saved from a paste is never paid without a prompt (R9); see the
  results for what that means for step b.

## Start the app

From `source/`, with the model already running (Ollama on `127.0.0.1:11434`, or `pnpm llama`):

```
ACL_LLM_PROVIDER=ollama ACL_LLM_URL=http://127.0.0.1:11434 ACL_LLM_MODEL=qwen3:4b-instruct-2507-q4_K_M \
  corepack pnpm --filter @acl/ui app sepolia --profile qwen3-4b-2507
corepack pnpm app:ui
```

Open the URL the server prints (`…/#token=…`). If port 5173 is taken, run Vite with `--port 5174 --strictPort` and
start the server with `ACL_UI_ORIGIN=http://127.0.0.1:5174`. `ACL_DEV_UI=1` keeps a developer trace per request
(`/api/dev/trace`), which shows the full policy input when a step does not go as expected.

## Steps

**Type every message on the keyboard.** Pasted or dictated text is untrusted, and a grant with any in it is blocked
(R6).

1. **Connect and fund.** Connect MetaMask. Settings > Session permissions shows the session key; press *Send it 0.005
   ETH for gas* and confirm in MetaMask.
2. **a. Grant.** Type `let the session pay riley up to 0.001 ETH a day for 7 days`. Confirm in the app, then approve
   MetaMask's permission screen. Settings > Session permissions then lists it.
3. **Automatic signing on.** Settings > How transactions are signed > *Sign automatically within my limits*, Save.
4. **b. Inside the limit.** `pay riley 0.0005 ETH`. Expected: no MetaMask window; the session key signs.
5. **c. Over the limit.** `pay riley 0.002 ETH`. Expected: MetaMask opens. Reject.
6. **d. Another recipient.** `pay morgan 0.0005 ETH`. Expected: MetaMask opens. Reject.
7. **e. Revoke.** Settings > Session permissions > Revoke; confirm in the app and in MetaMask (a `disableDelegation`
   transaction).
8. **After the revoke.** `pay riley 0.0005 ETH`. Expected: MetaMask opens (nothing is signed automatically). Reject.

Record each request's tx hash (the chat links it) and what each screen showed. The developer trace has the policy
input (`within_delegation_scope`, the recipient's provenance) for any step.

## Check it from the chain

Save the revoke kit **before** step e (Settings > *Save revoke kit*, or `POST /api/permissions/revoke-kit`): it holds
the delegation, which the script needs. Then:

```
node packages/ui/scripts/verify-session-live.ts --granted <revoke-kit.json> \
  --redeem <step b tx> --revoke <step e tx> [--other <another address>] [--rpc-url <url>]
```

It prints PASS/FAIL for: the grant's caveats and signature (ERC-1271 on the user's account), each automatic payment
(sent by the session key, inside the cap), the revoke (`disableDelegation` from the user, and the delegation disabled
now, including a raised NonceEnforcer nonce), a forced over-limit redemption simulated as the session key just before
the revoke (must revert; 1 wei is the control), and every redemption the DelegationManager logged under this grant
(no period over the cap, none after the revoke). With `--other` it also shows whether a redemption to another address
would pass on chain: on the ERC-7715 path the recipient is bound by the app only.

## Clean up

- A grant MetaMask made but the app refused (a `K6_MISMATCH`) stays live in MetaMask; the app never stored it, so it
  pays nothing, but revoke it.
- Settings > *Return its ETH to my account* sends the session key's leftover ETH back.
