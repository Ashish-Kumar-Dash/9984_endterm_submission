# Model providers

The planner [3], reader [4], explainer [4b], and R18 preference compiler (`PREFERENCES_COMPILER`) all call one client, `HardenedLLMClient`
(`packages/wallet-access-layer/src/llm.ts`). Its provider setting decides where those calls go. Swapping it never changes
what the model may do: outputs are grammar-constrained, re-validated with zod, and every decision stays in deterministic
code. It only changes who can read the prompt.

| `kind` | Where | Key | Prompt leaves the device? |
|---|---|---|---|
| `llamacpp` (default) | llama-server on `127.0.0.1:8080` | required | no |
| `ollama` | Ollama on `127.0.0.1:11434`, needs `model` (e.g. `qwen3:4b`). Uses Ollama's own `/api/chat` with `num_ctx` 8192 and `keep_alive` 30m: its OpenAI-compatible route ignores `num_ctx`, and the 4096 default cuts the ~4k-token planner prompt | none | no |
| `remote` | any OpenAI-compatible API over `https`, or a relay on `127.0.0.1` that forwards to one (e.g. a zkAPI client, [`PRIVACY.md`](PRIVACY.md)); needs `model` | required unless the relay is local | yes |

What the running app can reach: `llamacpp` and `ollama` only. `remote` works when code builds the client itself (the
first example below, and `packages/wallet-access-layer/test/providers.test.ts`); the app refuses it (see Limits).

```ts
new HardenedLLMClient({ provider: { kind: 'ollama', model: 'qwen3:4b' } });
new HardenedLLMClient({
  provider: { kind: 'remote', baseUrl: 'https://api.example.com/v1', apiKey, model: 'some-model' },
  approveEgress: (preview) => ui.confirm(preview), // required
});
```

The running app builds its clients from the environment with `llmConfigFromEnv()` (`llm.ts`; `createModelClients` for
the planner and reader, and one more client for the preference compiler in `packages/ui/src/server.ts`):
`ACL_LLM_PROVIDER=llamacpp|ollama`, `ACL_LLM_URL`, `ACL_LLM_API_KEY`, `ACL_LLM_MODEL`, `ACL_LLM_THINKING=on|off`
(default `off`) and `ACL_LLM_TIMEOUT_MS` (default `300000`). It always sets `localOnly: true`, so
`ACL_LLM_PROVIDER=remote` makes the client's constructor throw and the server does not start. The `privacy.model`
setting in the settings file is not read by any code: the app is local-only whatever it says.

`llamacpp` and `ollama` refuse any host other than `127.0.0.1`, `localhost` or `[::1]`. Anything else must be declared `remote`.

## Remote and closed models: strict privacy

A `remote` provider is always strict. A closed-weight model running locally can opt in with `privacy: 'strict'`. In strict
mode, every request goes through `aliasForRemote` (`remote-filter.ts`) before it is sent:

1. **Secrets block the request.** A seed phrase, private key, xprv, keystore or registry secret in any message stops it
   (`EgressBlockedError`). The user is not asked, and nothing is sent.
2. **Values become aliases.** Addresses, other long hex values, ENS names, email addresses, URLs and numbers of two or
   more digits become `<ADDR_1>`, `<HEX_1>`, `<ENS_1>`, `<EMAIL_1>`, `<URL_1>` and `<NUM_1>`.
3. **Contact labels become aliases.** The planner passes the address-book labels the user named, and the reader passes
   the address book, so they become `<NAME_1>`. This also works inside the reader's datamarked windows.

The same value gets the same alias within one request, so the model can still tell two payees apart. Handles (`$amt_1`),
candidate ids (`c12`) and single digits are left alone. The model's job is to pick handles and candidate ids, never to
copy values, so it loses nothing it needs.

## The preview

Strict mode needs an `approveEgress(preview)` callback; without one, the client cannot be built. Before each request,
the callback receives:
- the provider, endpoint, model and channel;
- the exact request body and its size in bytes;
- the alias table, i.e. what was hidden and what each alias stands for. The table stays local and is never in the body.

The callback returns `true` to send. Anything else throws `EgressDeclinedError`, and nothing is sent. The body that goes
out is byte-for-byte the one in the preview. `previewRequest(request)` builds the same preview without sending, so a UI
can show it ahead of time.

When the planner's call fails (declined, blocked or a provider error), the planner falls back to a clarification
question, as for any other model failure.

## Limits

- **Not implemented in the running app:** `llmConfigFromEnv()` (`packages/wallet-access-layer/src/llm.ts`) deliberately hardcodes `localOnly: true` because the server has no UI screen to show the remote-egress preview, so `HardenedLLMClient` refuses a remote provider when the app builds its client. The alias pass and the preview below are therefore exercised only by tests (`packages/wallet-access-layer/test/providers.test.ts`).
- **`model_hash` in profiles and record/replay logs:** `BUILTIN_PROFILES['qwen3-4b-2507']` (`packages/wallet-access-layer/src/profile.ts`) pins `85e4a5b7b8ef0e48af0e8658f5aaab9c2324c76c1641493f4d1e25fce54b18b9` (the GGUF model layer from Ollama `qwen3:4b-instruct-2507-q4_K_M`, manifest `0edcdef34593eac1aa2be9c7d06c432dcf81945adca5eca2f27662c18f168ba0`), while `'qwen3-1.7b'` is unpinned until bound at startup. At startup (`pnpm llama` and `packages/ui/src/server.ts`), `resolveModelProfileWithHash` / `verifyModelFileSync` streams the `.gguf` file (`ACL_LLAMA_MODEL`) to compute its real SHA-256 digest, binds it onto the active `ModelProfile`, records it in record/replay logs (`<recordDir>/<profileId>/<fingerprint>.json` and `replay.jsonl`), and refuses to start if it does not match `ACL_LLAMA_MODEL_SHA256` or a profile `model_hash` pin (I-F4).
- **What the provider still sees.** It sees the user's own words, apart from contact labels and the values above: the
  reason for a payment, names that are not in the address book, and writing style. That is why the preview exists.
- **What the provider learns about the user.** A remote provider learns the user's IP address and request timing. Tor
  or a zkAPI relay addresses that ([`PRIVACY.md`](PRIVACY.md)).
- **Strict JSON-schema mode.** Remote providers that enforce strict JSON-schema mode may reject schemas with optional
  fields. The request then fails and the planner asks a clarification question; nothing unsafe is sent or accepted.
- **Recordings.** A recording made against a non-default provider has its own fingerprint (provider and model are part
  of it). llama-server recordings keep their old fingerprints.
