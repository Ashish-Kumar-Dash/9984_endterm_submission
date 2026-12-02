/**
 * The signer process [S] (§5.12): a child process, forked by processManager.ts, that alone holds the session key.
 *
 *   { id, type: 'INIT', keyPath, protector }  -> { id, status: 'READY', address }   reads or creates the key file
 *   { id, type: 'SIGN', request }             -> { id, status: 'SIGNED', raw_tx }    a checked redemption
 *   { id, type: 'SWEEP', request }            -> { id, status: 'SIGNED', raw_tx }    the session ETH, back to its owner
 *                                             -> { id, status: 'ERROR', code }       anything else
 *
 * It answers with fixed codes only and never logs what it was sent. The key never leaves this process: not in a
 * message, not in an error, not on disk except in its protected form.
 */
import type { Hex } from 'viem';
import { RAW_PROTECTOR, defaultProtector } from './key-protector.ts';
import { checkRedemption, checkSweep, loadOrCreateSessionKey, sessionAddressOf, sessionKeyOwnerOf, signRedemptionTx, signSweepTx, type RedemptionRequest, type SweepRequest } from './session-worker-core.ts';

type Message =
  | { id: number; type: 'INIT'; keyPath: string; protector: 'default' | 'raw' }
  | { id: number; type: 'SIGN'; request: RedemptionRequest }
  | { id: number; type: 'SWEEP'; request: SweepRequest };

let key: Hex | null = null;
/** Whose key this is, from the key file's name at INIT: the only address a SWEEP may pay. */
let bound: ReturnType<typeof sessionKeyOwnerOf> = null;

async function handle(msg: Message): Promise<Record<string, unknown>> {
  if (msg?.type === 'INIT') {
    if (key) return { status: 'ERROR', code: 'ALREADY_STARTED' };
    try {
      key = loadOrCreateSessionKey(msg.keyPath, msg.protector === 'raw' ? RAW_PROTECTOR : defaultProtector());
      bound = sessionKeyOwnerOf(msg.keyPath);
    } catch (e) {
      // The message names the file and the reason; it never holds key material.
      return { status: 'ERROR', code: 'KEY_FILE', message: e instanceof Error ? e.message : 'cannot read the session key' };
    }
    return { status: 'READY', address: sessionAddressOf(key) };
  }
  if (msg?.type === 'SIGN') {
    if (!key) return { status: 'ERROR', code: 'SIGNER_LOCKED' };
    const refusal = checkRedemption(msg.request, sessionAddressOf(key));
    if (refusal) return { status: 'ERROR', code: refusal };
    try {
      return { status: 'SIGNED', raw_tx: await signRedemptionTx(key, msg.request) };
    } catch {
      return { status: 'ERROR', code: 'SIGNING_FAILED' };
    }
  }
  if (msg?.type === 'SWEEP') {
    if (!key) return { status: 'ERROR', code: 'SIGNER_LOCKED' };
    const refusal = checkSweep(msg.request, bound);
    if (refusal) return { status: 'ERROR', code: refusal };
    try {
      return { status: 'SIGNED', raw_tx: await signSweepTx(key, msg.request, bound!) };
    } catch {
      return { status: 'ERROR', code: 'SIGNING_FAILED' };
    }
  }
  return { status: 'ERROR', code: 'BAD_MESSAGE' };
}

if (process.send) {
  process.on('message', (msg: Message) => {
    void handle(msg).then((reply) => process.send?.({ id: msg?.id, ...reply }));
  });
  // The parent going away ends [S]: nothing is left holding the key.
  process.on('disconnect', () => process.exit(0));
}
