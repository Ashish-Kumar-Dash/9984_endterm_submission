# Audit ledger sample: Sepolia and Anvil, 2026-11-27/28

[`audit-ledger-sepolia.json`](audit-ledger-sepolia.json) is a machine-generated export, not a hand-written example.
It came from the JSON download button on the app's **Audit** tab (`packages/ui/app/Audit.tsx`), which saves
`/api/audit/report` (`packages/ui/src/server.ts`) from the encrypted, hash-chained audit log. It was saved after
real requests on Sepolia (MetaMask signing, public RPC providers, Tor on for some and off for others) and on a local
Anvil chain. It covers what the problem statement asks to be shown for each request:

| Column | What it holds |
|---|---|
| `proposed` | What the model proposed: the intent with **handles** only (`$amt_3`, `$contact_1`), never an address or amount |
| `authorised` | What the user approved: the approval digest and the confirmation screen's render model, including `public_disclosure`, the "Public on chain" line shown before Confirm |
| `signed` | What was signed: the exact payload handed to the signer, and on Anvil the raw signed transaction |
| `disclosed` | What left the machine: each RPC call's destination (host partly masked), role (read / verify / broadcast), method, size, whether Tor carried it, decoy padding, and after mining the fields that became public |

## The six rows kept, and why

The full export had 23 rows; most extra rows were repeated sends. Six are kept, unchanged except for one rename
(below):

| Request | Chain | What it shows |
|---|---|---|
| `2a34d51b…` | Sepolia | ETH send to a saved contact, signed in MetaMask; every app call went through Tor (`"tor": true`), and reads, fee checks and receipt polling went to different providers (role split) |
| `8aef728f…` | Sepolia | ERC-20 (USDC) transfer: `signed.payload.calls[0].data` is the bare `transfer(recipient, amount)` calldata built from a fixed template, with nothing else in it; Tor off, so the provider saw the IP |
| `ef20859d…` | Sepolia | A request the model proposed but the user never approved: `authorised` and `signed` are empty, and `disclosed` shows that only price-feed and fee reads went out (no amount, recipient or calldata) |
| `579e1e92…` | Sepolia | A clarification: the model proposed `CLARIFY` with `MISSING_RECIPIENT`, `MISSING_AMOUNT`, and nothing was authorised or signed |
| `background:2026-11-28T06` | Sepolia | Balance and token reads outside any request: `"padded": 8` means the account's address went out inside a batch with 7 decoy addresses |
| `ce412cac…` | Anvil | The same flow on a local chain, where the app signs with the Anvil test account, so `signed.raw_tx` holds the signed bytes |

## How to read it, and its limits

- **Contact label renamed.** The saved contact's label was a teammate's first name; it is replaced with "Vendor A"
  (4 places) so the sample holds only synthetic personal information. Nothing else was edited.
- **The hash chain cannot be checked from this file.** `chain_head` and `count` describe the full 23-row log the rows
  came from. To check a chain, run `pnpm audit:log verify` on your own log.
- **No signed bytes or K6 result on Sepolia rows.** MetaMask signs, so the app never holds the raw signed
  transaction. Instead K6 compares the mined transaction with the approved payload (`packages/orchestrator/src/pipeline.ts`
  `settle`), and that verdict is in the request's `post_verified` event, which this export does not include.
- **"Public on chain" after mining was generic in these rows.** The `public_fields` entry recorded after mining says
  `from, to, value, gas, time` for every action. For the ERC-20 row that is incomplete: the token's recipient and
  the amount sit in the calldata. The `public_disclosure` line shown before Confirm was right ("the token, the
  recipient, the amount"). The log now records that same list after mining, so newer exports list them.
- **Receipt polling is visible and repetitive.** After a broadcast the app polls `eth_getTransactionReceipt` until it is
  mined, each poll cross-checked with a second provider. Both providers learn the transaction hash, which is public
  once mined, and the timing of the polls.
- **Tor was switched on and off during the session**, which is why rows differ in `"tor"`.
- **Addresses are Sepolia test accounts.**
