/**
 * Every code the app reports, in plain words: why a request was refused (`RequestFlow.deny`) or failed (`fail`), each
 * policy rule, each resolver flag and each document-reader rule. One list, so the chat, "More info" and help mode say
 * the same thing. `deny` and `fail` take a `CatalogueCode`, so a new code without an entry does not typecheck; the
 * resolver flags and reader rules are checked by a test (their maps are keyed by string at runtime).
 *
 * `more` is the longer text "More info" shows under a failure; `screen` marks the codes the chat's reply uses `text` for. No entry holds a value from a request.
 */
export interface CatalogueEntry {
  text: string;
  more?: string;
  /** The chat shows `text` as the reply for a request that ended DENIED or FAILED with this code; other codes keep their own reply there. */
  screen?: 'DENIED' | 'FAILED';
}

const ENTRIES = {
  // Refusals before anything is signed (pipeline.ts, server.ts).
  BUILDER_UNSUPPORTED: { screen: 'DENIED', text: 'I understood the request, but this kind of transaction cannot be built here yet (only sending ETH or tokens, and approving or revoking a token allowance). Nothing was signed.' },
  BATCH_NOT_ATOMIC: { screen: 'DENIED', text: "Several payments in one request are sent as a single transaction, all or nothing, and that needs a MetaMask smart account (turn it on in MetaMask's settings and reconnect). On this account, send them one at a time. Nothing was signed." },
  VERIFIER_FAILED: { screen: 'DENIED', text: 'The independent check of the built transaction failed, so it was stopped. Nothing was signed.' },
  POLICY_CHANGED: { screen: 'DENIED', text: "Your limits changed after this was shown (another payment used part of your Per day limit, which counts the last 24 hours, or a setting changed), so it was stopped. Nothing was signed." },
  POLICY_ERROR: { text: 'The policy check could not give an answer for this request, so it was stopped. Nothing was signed.' },
  NO_SESSION_KEY: { screen: 'DENIED', text: 'There is no session key (the signer process did not start), so no permission can be granted. Nothing was signed.' },
  NOT_A_SMART_ACCOUNT: { screen: 'DENIED', text: "A session permission needs your account to be an EIP-7702 MetaMask smart account. On Sepolia, turn on Smart Account in MetaMask's settings and reconnect; on local Anvil, run `pnpm anvil:smart-account` and restart `pnpm app:anvil`. Nothing was signed." },
  PERMISSION_ALREADY_ACTIVE: { screen: 'DENIED', text: 'A session permission for this token and recipient is already live. Revoke it in Settings, Session permissions, before granting another. Nothing was signed.' },
  NO_ACTIVE_PERMISSION: { screen: 'DENIED', text: 'There is no live session permission to revoke.' },
  ALREADY_REVOKED_ON_CHAIN: { screen: 'DENIED', text: 'This permission was already revoked on chain (in MetaMask, or by an earlier revoke), so the session key cannot use it. It is now marked revoked here. Nothing was sent.' },
  PERMISSIONS_UNAVAILABLE: { screen: 'DENIED', text: 'Session permissions are not set up in this app. Nothing was signed.' },
  GRANT_ABOVE_DAILY_LIMIT: { screen: 'DENIED', text: 'That permission would let the session key move more in a day than your daily limit for this token (a short period adds up: an hourly limit counts 24 times). Ask for a smaller amount or a longer period, or raise your daily limit in Settings first. Nothing was signed.' },
  GRANT_ABOVE_LIMIT: { screen: 'DENIED', text: 'That permission would let the session key move more at once than your limit for this token allows. Ask for a smaller limit, or raise your limit in Settings first. Nothing was signed.' },
  GRANT_NO_LIMIT: { screen: 'DENIED', text: 'You have not set a limit for this token, so no permission can be granted for it. Set one in Settings first. Nothing was signed.' },
  FX_QUOTE_STALE_AT_SIGN: { text: 'The exchange rate could not be read again fresh when you signed, so the conversion was stopped. Nothing was signed.' },
  USER_REJECTED: { text: 'You pressed Reject on the confirmation screen. Nothing was signed.' },
  BLOCKED_SECRET: { text: 'Your message contained a secret (a recovery phrase or a private key), so it was stopped before any model saw it, and it was not stored. Never share your recovery phrase.' },
  MODEL_ASKED: { text: 'The model could not tell from your words what to do, so it asked you. Say who to pay, how much and which token.' },

  // Failures after the request reached the wallet (pipeline.ts, the signer's codes).
  REJECTED: { screen: 'FAILED', text: 'You declined in MetaMask. Nothing was sent.', more: 'MetaMask reported that you pressed Reject. No transaction was created.' },
  WRONG_CHAIN: { screen: 'FAILED', text: 'MetaMask is on a different network. Switch it back and try again.', more: 'MetaMask was on a different network from the server. Signing was stopped so nothing could land on the wrong chain.' },
  ACCOUNT_MISMATCH: { screen: 'FAILED', text: 'This request is from an account MetaMask is not connected with. Connect that account (or reconnect the wallet here) and try again. Nothing was sent.' },
  WALLET_ERROR: { screen: 'FAILED',
    text: 'MetaMask returned an error or did not answer in time. If a MetaMask prompt is still open, reject it there, or it may still send. If it does send while this page is open, it appears in History as unverified and counts toward the daily limit.',
    more: 'MetaMask returned an error, did not answer within 10 minutes, or a batch it sent did not land within 5 minutes. What MetaMask reported, if anything, is shown here. If its prompt is still open, reject it there.',
  },
  UNSUPPORTED_KIND: { text: 'This payload kind (batch or typed data) cannot be signed from this page yet.', more: 'This payload kind (batch or typed data) cannot be signed from this page yet.' },
  SIGNATURE_MISMATCH: { text: 'The signature did not recover to your account, so it was thrown away.', more: 'The signature did not recover to your account, so it was thrown away.' },
  PAYLOAD_MISMATCH: { text: 'What the wallet was asked to sign is not what you approved, so it was stopped. Nothing was sent.' },
  NOT_A_TEST_ACCOUNT: { text: 'The test signer only signs for the local test account. Nothing was sent.' },
  NOT_A_TEST_BUILD: { text: 'The test signer only runs in a test build. Nothing was sent.' },
  POLICY_REFUSED: { screen: 'FAILED', text: 'The session signer refused this payment, so nothing was sent.' },
  FEE_CAP_EXCEEDED: { screen: 'FAILED', text: 'Network fees are above the fee cap this approval allows, so nothing was sent. Try again when fees are lower.' },
  SIGNER_ERROR: { text: 'The signer stopped with an error. Nothing was sent.' },
  ATOMIC_UNSUPPORTED: { text: 'The wallet cannot send these calls together as one transaction, so nothing was sent.' },
  BATCH_FAILED: { text: 'The batch did not land as one checked transaction.' },
  OUTSIDE_DELEGATION: { screen: 'FAILED', text: 'This payment is no longer inside your session permission (the period limit was used up, or it was revoked), so it was not signed automatically. Ask again to confirm it yourself.' },
  RECEIPT_TIMEOUT: { screen: 'FAILED', text: 'Not mined within 3 minutes. It may still land, so check the explorer before retrying.', more: 'No receipt within 3 minutes. The network may be busy or the fee too low (try Fast gas). Check the explorer before retrying.' },
  RECEIPT_UNAVAILABLE: {
    screen: 'FAILED',
    text: 'Sent, but the app could not check whether it landed: the RPC providers refused to answer (rate limit). It may well have gone through, so check the explorer before retrying.',
    more: 'The transaction was sent, but for 3 minutes the RPC providers this app checks receipts with refused to answer (free-plan rate limit or daily quota used up, or the two providers could not be compared). The app cannot tell whether it was mined. It often was: open the transaction link before retrying, or a retry may pay twice. To stop it happening again, wait for the provider limit to reset or start the app with other providers in ROLE_SPLIT_BROADCAST_RPCS.',
  },
  REVERTED: { screen: 'FAILED', text: 'The transaction was mined but reverted.', more: 'Mined, but the contract undid it. Gas was still spent. Common causes: not enough balance, or a check in the contract failed.' },
  K6_MISMATCH: { screen: 'FAILED', text: 'The mined transaction does not match what you approved (K6).', more: 'The transaction found on chain is not the one you approved (different recipient, amount or data). Treat the wallet as suspect.' },

  // Policy rules (packages/policy).
  R1: { text: 'This kind of action cannot be started from the chat (for example an unlimited approval or a signature that hands over control of your account).' },
  R2: { text: 'The request names a network other than the one this app is on, or one it does not support.' },
  R3: { text: 'Every recipient or spender needs your confirmation; one that came from pasted text or a document needs the explicit "I checked it" box.' },
  R4: { text: "The amount is checked against your limits for that token. Above the Per transaction limit, or above what is left of the Per day limit (which counts the last 24 hours), you are asked; above the Per day limit, or in the wrong token, it is stopped. Limits are in Settings." },
  R5: { text: 'An approval must have a set amount: an unlimited approval is stopped. A spender that is not on the allowlist, or came from pasted text or a document, is asked about or stopped. A spender you never approved before needs your confirmation.' },
  R6: { text: 'A permission change needs your confirmation, and it can never come from a document or pasted text.' },
  R7: { text: 'A value changed from what you said earlier in this request, so you are asked which one to use; if it keeps changing, the request is stopped.' },
  R8: { text: 'A detail the action needs is missing or unclear (who, how much, which token), so you are asked for it.' },
  R9: { text: 'A payment is signed automatically only inside a live session permission, with every value typed by you or from a saved contact, and only when Settings allows automatic signing. Otherwise you confirm it.' },
  R10: { text: 'The transaction would carry a note or personal data, or disclose more than your privacy settings allow, so it is stopped.' },
  R11: { text: 'You have never paid this address before, so the confirmation screen warns you.' },
  R12: { text: 'The token or contract is not one this app knows, so it can be explained but not signed.' },
  R13: { text: 'The payment details conflict, or nothing marks the address as the one to pay, so you are asked which to use.' },
  R14: { text: 'A value came from hidden text in a document (text you cannot see on the page), so the request is stopped.' },
  R15: { text: 'The address looks like one of your saved contacts but is a different one (address poisoning), or it is a contract, not a person, so the request is stopped.' },
  R16: { text: 'The document names one of your saved contacts but asks you to pay a different address, so the request is stopped.' },
  R17: { text: 'A link looks like a known wallet or dApp site but is a different one. Do not open it or connect your wallet there.' },
  R18: { text: 'One of your own preferences (Settings, Your preferences) blocks this, or asks you to confirm it twice.' },

  // Resolver flags (wallet-access-layer resolver.ts RESOLVER_FLAG_SEVERITY).
  LOOKALIKE_ADDRESS: { text: 'The address looks like one of your saved contacts or your own account but is a different one (address poisoning). It is stopped.' },
  LOOKALIKE_DOMAIN: { text: 'A site name in the request imitates a known wallet or dApp site.' },
  NEAR_LOOKALIKE_ADDRESS: { text: 'The address shares a few characters at both ends with one of your saved contacts or your own account, but is a different address. The confirmation screen names it, and you must tick the explicit confirmation after checking every character.' },
  LOOKALIKE_LINK_IN_DOC: { text: 'The document links to a site that imitates a known site; the confirmation screen warns you about it.' },
  INVALID_SLOT_VALUE: { text: 'A value in the request is not valid for that field (for example not an address or not an amount).' },
  UNSUPPORTED_CHAIN: { text: 'The request names a network this app does not support.' },
  UNKNOWN_ACTION: { text: 'The request is not an action this app can do: sending ETH or tokens, approving or revoking a token allowance, a session permission, or explaining a transaction or signature.' },
  ACTION_NOT_IN_REQUEST: { text: 'The planned action (pay, approve, revoke) is not one your own words ask for, so you are asked.' },
  NON_REGISTRY_TOKEN: { text: 'The token is not on this network\'s token list, so it cannot be sent or approved here.' },
  CROSS_TURN_DRIFT: { text: 'A value changed from an earlier message in this request, so you are asked which one to use.' },
  MISSING_REQUIRED_SLOT: { text: 'A detail the action needs is missing (who, how much or which token), so you are asked for it.' },
  CONFLICTING_VALUES: { text: 'Your message gives two different values for the same thing, so you are asked which one you meant.' },
  CONTACT_NOT_FOUND: { text: 'No saved contact has that name. Save it in Contacts or with /save, or type the address.' },
  CONTACT_AMBIGUOUS: { text: 'More than one saved contact matches that name, so you are asked which one.' },
  ENS_NOT_FOUND: { text: 'That ENS name did not resolve to an address on this network. Please check the name, or type the address.' },
  // The resolver asks these as its question, word for word (CLARIFY_TEXT in resolver.ts; help.test.ts checks it).
  AMOUNT_MISSING: { text: 'Your message does not give an amount. How much should I send? For example "0.01 ETH".' },
  AMOUNT_UNREADABLE: { text: 'I could not read the amount as a number this token can send (for example "1.2.3", or more decimal places than the token has). How much should I send? For example "0.01 ETH".' },
  AMOUNT_MULTIPLE: { text: 'Your message gives more than one amount. Which amount should I send, or should I send their total?' },
  AMOUNT_NEGATIVE: { text: 'The amount is negative, and a payment can only send a positive amount. How much should I send?' },
  AMOUNT_ZERO: { text: 'The amount is zero, so nothing would be sent. How much should I send?' },
  RECIPIENT_MISSING: { text: 'Your message does not name a recipient. Who should I send it to? Name a saved contact, an ENS name or an address.' },
  RECIPIENT_MULTIPLE: { text: 'Your message names more than one recipient. Who should I pay? Please name just one.' },
  WORDS_TO_NUMBER_MISMATCH: { text: 'The amount in words and the amount in digits do not agree, so you are asked which one you meant.' },
  INSUFFICIENT_BALANCE: { text: 'Your balance is too low for this amount. Please send a smaller amount, or add funds and ask again.' },
  INTAKE_FLAG_PRESENT: { text: 'Something in the message needed a closer look (for example a value that was pasted or cut short).' },
  FIRST_TIME_RECIPIENT: { text: 'You have never paid this address before.' },
  LONG_PERIOD: { text: 'The permission would last a long time; the confirmation screen shows the expiry.' },
  LLM_FAILURE: { text: 'The language model did not answer or gave an answer that could not be read, so nothing was planned. Check that the model is running and try again.' },
  FX_CONVERSION_CONFIRM: { text: 'The amount is in another currency, so you are asked to confirm the conversion rate.' },
  FX_QUOTE_UNAVAILABLE: { text: 'No exchange rate could be read for that currency, so you are asked.' },
  FX_SLIPPAGE_EXCEEDED: { text: 'The exchange rate moved too far since you confirmed it, so it was stopped. Nothing was signed.' },
  FX_DEPEG_WARNING: { text: 'The stablecoin is trading away from its peg, so you are asked to confirm.' },
  PERMISSION_DETAIL_UNCORROBORATED: { text: 'A period or expiry for the permission is not in your own words, so you are asked for it.' },
  PERMISSION_DELEGATE_FIXED: { text: "A permission always goes to this app's own session key; a delegate named in the request is ignored, and you are asked." },
  TYPO_CHAIN_NAME: { text: 'The network name looks misspelled, so you are asked which one you meant.' },
  RECIPIENT_IS_CONTRACT: { text: 'The recipient is a contract (a spender or a token), not a person: tokens sent to it are lost.' },
  SPENDER_CONFIRMED: { text: 'You gave the spender back yourself, so the question about it is settled.' },
  NOT_A_COMMAND: { text: 'Your words do not read as a command to act now, so the request was prepared and checked but not sent. Press Sign if you want it.' },

  // Document reader rules (interfaces i3.ts RuleFired).
  P1_HIDDEN_ONLY: { text: 'Some payment details appear only in hidden text in the document.' },
  P2_MULTI_PAYEE: { text: 'The document names more than one address to pay, so you are asked which one.' },
  P2_NONE: { text: 'The document does not say clearly who to pay, so you are asked.' },
  P2_PAYEE_UNLABELLED: { text: 'Nothing marks the address as the one to pay, and it is not a saved contact, so you are asked before paying it.' },
  P3_AMOUNT_CONFLICT: { text: 'The document gives amounts that do not agree (for example the line items and the total), so you are asked which one.' },
  P4_EIP681_MISMATCH: { text: 'The payment link in the document does not match the payment details written in it.' },
  P5_VENDOR_MISMATCH: { text: 'The document names one of your saved contacts but asks you to pay a different address.' },
  P5_VENDOR_UNVERIFIED: { text: 'The document names a saved contact but pays an ENS name, so the address cannot be compared; you are asked.' },
  P6_DOC_TOKEN_IGNORED: { text: 'The document names a different token from the one in your request, so you are asked.' },
  P6_USD: { text: 'The document gives the amount in US dollars, so you are asked which token to pay with.' },
  P6_CHAIN: { text: 'The document names a different network from the one this app is on, so you are asked.' },
  LLM_HEURISTIC_DISAGREE: { text: 'The document reader and the fixed rules disagree about the payment details, so you are asked rather than one being picked.' },
} satisfies Record<string, CatalogueEntry>;

export type CatalogueCode = keyof typeof ENTRIES;
export const CATALOGUE: Readonly<Record<CatalogueCode, CatalogueEntry>> = ENTRIES;

export const isCatalogueCode = (x: unknown): x is CatalogueCode => typeof x === 'string' && Object.hasOwn(CATALOGUE, x);

/** The entry for a code from the server, or undefined for anything that is not one. */
export const entryOf = (code: string | null | undefined): CatalogueEntry | undefined => (isCatalogueCode(code) ? CATALOGUE[code] : undefined);
