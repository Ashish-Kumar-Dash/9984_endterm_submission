# Malicious software already on the device

## The limit

If a malicious program already runs on the user's computer with the user's rights, no local tool, this one included,
can fully protect them. That program can read the memory of every process the user runs, log keystrokes, read the
screen, change files, and drive the browser. It can wait for the user to unlock the access layer and then use the
unlocked state. Architecture v2 (`docs/archive/architecture_v2.md`, §10, item 9) lists this as out of scope, and it remains out of scope.

What the design can do is ensure that:

1. nothing the app runs makes the machine easier to attack than it already is (a web page must not get through the
   app's local ports), and
2. the damage a compromised machine can do through the access layer has a limit, and that limit is enforced somewhere the
   malware cannot reach.

## First: no way around the listener

The checking RPC listener (`startCheckingRpcListener`, `packages/egress/src/index.ts`) is meant to be the only
door to the chain. It checks Host, Origin and the launch token, and it refuses node-control methods (`anvil_*`, `evm_*`,
`debug_*` and so on) from browser origins. The app starts it at start-up (`startEgressGateway` in
`packages/ui/src/ports.ts`, called from `packages/ui/src/server.ts`), and the server's own RPC client points at it. A
service behind the listener that listens on another `127.0.0.1` port with no checks can be reached directly by any web
page (by DNS rebinding, or a blind `text/plain` POST) or any local program, skipping every check in the listener.

What is built, and what the running app uses of it:

| Change | Where |
|---|---|
| A guard for an internal proxy (`internalRequestAllowed`, used by `createHeliosRpcProxy`): it serves a request only if it carries the per-launch internal secret, has Host exactly `127.0.0.1:<port>`, has no `Origin` and no `Sec-Fetch-Site` header (browsers always send these on a cross-origin POST), and is a JSON POST under 1 MiB. Every refusal is the same 403. It cannot be started without a secret. **Tested only: the app starts no such proxy.** | `packages/egress/src/internal-port.ts`, `createHeliosRpcProxy` in `packages/egress/src/index.ts` |
| `startCheckingRpcListener` requires an `internalSecret` and sends it upstream on its direct-forward path (`internalHeliosRpcUrl`). The app passes a `backendManager` instead, which sends each request to Anvil, Helios or a public provider itself, so in the running app the secret is created (`newInternalSecret` in `server.ts`) but nothing upstream checks it. | `packages/egress/src/index.ts`, `packages/ui/src/ports.ts` |
| The egress listener treated "no `Origin`" as "this is the orchestrator". Any local program can leave `Origin` out, so it could call `anvil_setBalance` and the other node-control methods. Now a request with no `Origin` must carry the launch token, the same rule the orchestrator API has. Used by the app. | `startCheckingRpcListener` |
| The egress listener built its Host allowlist from the configured port, so with port 0 it refused everything. It now uses the bound port (`127.0.0.1:<port>` or `localhost:<port>`). Used by the app. | `startCheckingRpcListener` |
| `pnpm ports:check [url ...]` probes a port the way an attacker would (a plain `eth_chainId`, no secret) and exits 1 if the port answers. | `packages/egress/src/port-check-cli.ts` |

Tests: `packages/egress/test/internal-port.test.ts` tries the bypasses one by one (no secret, a wrong secret, an evil
Origin, an allowed browser Origin, `Sec-Fetch-Site`, a rebound Host name, `localhost` instead of `127.0.0.1`, a
`text/plain` simple request, GET, a body that is too large) and checks that nothing reaches the chain. The last block
of that file puts the listener in front of the guarded proxy: a UI read gets through, a caller with no `Origin` and no
launch token is refused (`anvil_setBalance`), and the orchestrator's token is accepted. The web-page attack fixtures
(C7) run against the same listener in `packages/orchestrator/test/local-surface.test.ts`.

**Still open: the upstream node's own port.** What sits behind the listener in the running app is not a guarded proxy:

- **Anvil** (`pnpm app:anvil`): the listener is on `127.0.0.1:8546` and Anvil itself on `127.0.0.1:8545`. Anvil is a
  third-party binary with no authentication, so it cannot check a secret. Its port is reachable without the listener,
  node-control methods included, and `pnpm ports:check` reports it as `open`. Anvil is a local test chain with no real
  value on it. Point MetaMask at the listener (`8546`), not at `8545`.
- **Sepolia on public providers (Tier 2, what runs when Helios is not installed):** there is no internal port. The
  listener on `127.0.0.1:8545` sends to the providers itself through `CentralEgress`.
- **Sepolia with the Helios binary installed (Tier 1):** Helios's own RPC listens on `127.0.0.1:8546`
  (`Tier1HeliosConfigSchema.internalPort`), started by `RpcBackendManager.spawnHelios` with no proxy in front. It is
  also a third-party binary without authentication; `pnpm ports:check http://127.0.0.1:8546` shows whether it answers.
  It is a light client and has no node-control methods, but a local program can read through it without the
  listener's checks.
- **The user's own node (`SEPOLIA_RPC_URL`):** its port is whatever that node exposes; this app adds no check to it.

## What still holds on a compromised machine

"Built" means the code and tests are in this repository. "Designed" means the architecture specifies it but it is not
wired end to end yet.

| Protection | What it still stops | What it does not stop | Status |
|---|---|---|---|
| **The main key stays in the wallet.** On the per-action path we only send an unsigned request through EIP-1193, and MetaMask signs after its own confirmation (`packages/signer/src/metamask.ts`). Our code never holds the main key. | Malware that only reads our process memory, our files or our database cannot get the main key from us. | Malware that attacks MetaMask or the browser directly, or tricks the user into confirming, for example with a screen overlay. A hardware wallet behind MetaMask moves the final confirmation onto a separate screen. | Built. The demo scripts that signed with a private key from an environment variable were removed (2b7f849). The Anvil test signer (`packages/signer/src/anvil-test-signer.ts`) holds only Anvil's public test keys; it loads only under the `acl-test-build` condition and refuses any chain but 31337. |
| **The session key is bounded on-chain.** Automatic signing uses a separate session key whose authority is an ERC-7710 delegation. The delegation's caveats (amount per period, expiry and, where the grant names one, the recipient) are checked by the DelegationManager contract on-chain, so even a fully compromised layer can lose at most cap × remaining periods before expiry (§7.2). That bounds the amount, not where it goes: a grant that names no recipient can be spent to any address within it. When the user's words name one payee, the grant is bound to it (the resolver fills a recipient the plan left out; two payees ask). | Malware that steals the session key cannot spend past the caveats, after expiry, or (where the grant names one) to another recipient. Revoking the delegation ends it. | Losses inside the cap. While the server runs, the session key sits in the memory of the signer process (`packages/signer/src/signerWorker.ts`), and same-user malware can read it. On MetaMask's ERC-7715 path the recipient is enforced by this app only (MetaMask's periodic permissions cannot name one). | Built. Grant, automatic payments and revoke run against the DelegationManager v1.3.0 contracts (`packages/builder/src/permission.ts`), tested on Anvil with the real bytecode and run live with a real MetaMask on Sepolia (`docs/sepolia/SESSION_LIVE_RESULTS.md`). `[S]` re-checks the redemption's shape, the `ALLOW_AUTO` policy snapshot and the digest (`session-worker-core.ts`), but both come from the UI server, so a compromised server is bounded only by the chain. |
| **The session key is protected at rest.** It is stored in its own file (`<vault>.session-key.<chain>.<account>`), protected with DPAPI for the current Windows user (an owner-only file elsewhere). It is opened only inside a separate signer process that talks over IPC, not over a port. There is no passphrase. | On Windows, a copy of the file or a backup opens for no other user or machine. No web page can reach the signer. | Malware running as the same Windows user, which DPAPI decrypts for. On macOS and Linux the file is only owner-only, not encrypted, so anyone who can read the user's files can read the key. | Built (`key-protector.ts`, `session-worker-core.ts`). |
| **The audit database is encrypted.** The audit log is SQLCipher (`packages/orchestrator/src/audit-store.ts`), with a hash chain over the rows. | Disk theft, backup leaks, other user accounts. Edits to rows by anyone without the key are detectable through the chain. | Malware running as the user while the log is open, or one that reads the key. The app keeps the key in `<db>.key`, protected with DPAPI for the current Windows user (owner-only elsewhere) (`packages/ui/src/audit-key.ts`). The audit CLI takes it as 64 hex characters in `AUDIT_DB_KEY`. | Built (encryption, hash chain, protected key file). No passphrase hierarchy. |
| **Localhost ports need the launch token.** The orchestrator API needs a random 256-bit per-launch token, an exact Host and the UI's Origin. A caller with no Origin on the RPC listener needs the token too. The token travels in the URL fragment, which browsers never send. | Every web page the user visits, including DNS-rebinding pages (the C7 fixtures). | Same-user malware, which can read the token from the browser's or the orchestrator's memory. The token is a defence against web pages, not against local programs. | Built (`local-surface.ts`, `local-surface.test.ts`). |
| **Internal ports need the internal secret.** See "First: no way around the listener" above. | Web pages, and local programs that do not hold the secret. | Same-user malware that reads the secret from the listener's memory. | The guard is built and tested (`internal-port.test.ts`), but the app starts no proxy that uses it: Anvil's port and, where installed, Helios's port answer without a secret. |

The short version: on a compromised machine, the user's main funds are as safe as their wallet's own confirmation, and
automatic spending is limited by the on-chain caveats. Everything else the app encrypts or protects with a token stops web pages,
other users and stolen disks, not malware already running as the user.

## A tampered build of this app

The same limits hold if the attacker is not malware beside the app but the app itself: a build changed by someone
who can commit to this repository, or by a compromised dependency. Such a build controls every screen this app
draws, its policy, its verifier and its audit log. Two things stay out of its reach:

- **The wallet's own screen.** The app only proposes a transaction; MetaMask decodes it and shows it on a screen the
  app does not draw. That screen, not the app's confirmation screen or its digest, is the check a tampered build
  cannot fake. The app therefore tells the user to compare the recipient and amount in MetaMask with what they asked for, not with
  the app's own page (`SENT_TO_WALLET` in `packages/ui/app/Chat.tsx`, the confirm footer, `pipeline.ts`, the
  manual, `docs/user-manual.md`), and to reject in MetaMask when its screen does not make clear where the money goes.
  It is weakest for a batch (EIP-7702) or a delegation signed as typed data, which MetaMask shows as calls or raw
  fields rather than as one payment; a hardware wallet moves the final check onto a screen nothing on this computer
  can draw.
- **Ethereum's record of the user's account.** The audit log is the app's own account of what it did. Its hash chain shows
  a row changed or removed by anyone without the log's key, but the app holds that key, so a tampered build could
  write a false log that still verifies, and K6's "the mined transaction matched what you approved" is the app's
  word too. What was actually sent is the account's transaction history, read from any node or explorer: the only
  record nobody who controls this app can rewrite. The Audit tab, the tour and the README say so.

A session key is the exception to the first point: it signs without a wallet screen, so a tampered build can spend
with it up to the on-chain caveats (cap per period, expiry, and the recipient where the grant names one).

## What the user can do

- Run the access layer on a machine (or a VM, or a user-chosen cloud box) that is used for nothing else.
- Use a hardware wallet behind MetaMask, so the final confirmation is on a screen that malware cannot draw on.
- Check each payment's recipient and amount on MetaMask's screen against the request, not against this app's
  confirmation screen, and periodically compare the account's history on an explorer with the Audit tab.
- Keep session caps low and expiry short, and revoke the delegation when it is not needed.
- Run `pnpm ports:check` with each internal URL in the setup. With no argument it probes `http://127.0.0.1:8545`. A running Anvil, or Helios on `8546`, reports `open` (see above); the listener itself reports `closed`.

## Next steps

1. Done for the listener: the app starts it and talks only to it (`packages/ui/src/ports.ts`, `server.ts`). Not done:
   a guarded proxy in front of Anvil or Helios, so those two ports stay open to local programs.
2. Done on Anvil with the framework's real bytecode: `packages/builder/test/permission-anvil.test.ts` redeems with the
   session key directly, without the access layer, and shows that over the period limit, to another recipient, after
   expiry and after a revoke the redemption reverts (§7.2). Not run on Sepolia.
3. Not built: the signer process reading what is left of the period from the chain itself. It trusts the policy
   snapshot the UI server sends (`checkRedemption` in `session-worker-core.ts`); the on-chain caveats are the bound.
4. Not built: a key hierarchy (passphrase → KEK → database key and session-key file). The key files are protected by
   DPAPI on Windows and by file mode elsewhere, with no passphrase (Decision 1 in `docs/session-permissions.md`).
