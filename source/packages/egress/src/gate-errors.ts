/**
 * JSON-RPC answers for an `eth_sendRawTransaction` the gateway refuses before any node sees it (the `rawTxValidator`
 * hook). Used by both the listener (`index.ts`) and `RpcBackendManager.dispatch`, so the two say the same thing.
 *
 * `error` is an object `{ code, message }` (JSON-RPC 2.0), as for the gateway's other refusals (`-32601` for a method it
 * does not allow). It used to be a bare string, which a wallet does not read as an error message: MetaMask showed a
 * generic "Internal JSON-RPC error" instead of the reason.
 */

/** EIP-1474 "Transaction rejected": the transaction was refused, not malformed. */
export const TX_REJECTED_CODE = -32003;
/** JSON-RPC "Invalid params": the raw transaction could not be decoded or its signer recovered. */
export const INVALID_PARAMS_CODE = -32602;

/** The body for a transaction the approval gate refused. `reason` is the gate's (`SENDER_MISMATCH: …`, …). */
export function gateRefusalBody(id: unknown, reason: string | undefined): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code: TX_REJECTED_CODE, message: `TOCTOU_GATE_REJECTED: ${reason || 'Transaction mismatch with approval'}` },
  });
}

/** The body for raw bytes that do not decode as a signed transaction (fails closed: nothing is sent). */
export function rawTxDecodeFailureBody(id: unknown, detail: string): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code: INVALID_PARAMS_CODE, message: `RAW_TX_DECODE_FAILED: ${detail}` },
  });
}
