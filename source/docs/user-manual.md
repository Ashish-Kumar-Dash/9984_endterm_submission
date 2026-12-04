# User manual

This manual describes the app's screens and how to use them. The labels in it are the ones the screens show.
Help mode answers questions from these sections: each `## id: Title` heading starts one section, and its id never
changes. Steps are written as bullets.

## overview: What you can ask

- Type what you want your wallet to do in the message box at the bottom and press Enter (or the arrow button).
- You can send ETH or a token, approve or revoke a token allowance, grant or revoke a session permission, pay an invoice you attach, set a payment reminder, or explain a transaction or a signature.
- You can also ask how to do something ("how do I add a contact?"), what a code means ("R5"), or why your last request was stopped ("why?").
- Ask "what is my USDC balance?" or "how much ETH do I have?" and the app reads the balance from the chain and shows the exact amount. No model sees that question.
- Ask "what is my wallet address?" and the app shows the connected account. It reads only your own account, so a question about someone else's balance gets a short note instead.
- Nothing is signed until you press Sign on the confirmation screen, or until a session permission you granted allows it.
- Type /help to list the chat commands: /save, /contacts, /forget and /help.

## start-app: Starting the app and the model

- **Guided launch (recommended):** run `pnpm heimdall` inside `source/`. It checks your machine, helps install any missing runtime or model, configures your network (Sepolia or Anvil), and starts the model, gateway, and UI together from one terminal.
- **Manual launch:** start the local model with `pnpm llama` and wait for `server is listening`.
- On Sepolia, start the server with `pnpm app:server`. On a local Anvil chain, run `pnpm anvil`, then `pnpm anvil:setup`, then `pnpm app:anvil`.
- Start the page with `pnpm app:ui`, then open the link the server prints. It looks like `http://127.0.0.1:5173/#token=…` and carries a fresh launch token, so open that exact link.
- The model name shows in the header. If it says Stubbed, some parts run without the model.
- To run the model on the GPU, open Settings (the gear in the header), go to Model hardware and choose GPU. Choose CPU to go back. A GPU makes each request several times faster; the checks remain the same.

## wallets: Connecting a wallet: MetaMask or the session key

- Press Connect wallet in the header. If more than one wallet is installed, choose one in the Choose a wallet list.
- The header then shows your account, your ETH balance and the network. Click the balance to see token balances and how much of your limits is left in the last 24 h.
- With MetaMask, each transaction opens MetaMask after you press Sign in MetaMask on the confirmation screen. Check the recipient and amount on MetaMask's screen against what you asked for: a tampered build of this app could draw a false confirmation screen, but not MetaMask's. If MetaMask does not show where the money goes, reject it. A hardware wallet moves that check onto a screen nothing on this computer can draw.
- Disconnect wallet in the header disconnects MetaMask.
- On a local Anvil chain, `pnpm app:anvil` signs with Anvil's public test account, so no MetaMask is needed.
- The session key is a separate key this app holds. It only pays for you inside a session permission you granted (see session-permissions), and only if Settings, How transactions are signed allows automatic signing.

## send-eth: Sending ETH

- Type for example: send 0.001 ETH to Alice, or send 0.001 ETH to 0x… with the full address.
- The amount can be in words when the token follows (send two ETH to Alice), and ETH can be given in smaller units: one milli ether is 0.001 ETH, and finney also works. Write a million in digits: the app asks about "5 million USDC".
- The app checks the request and shows the confirmation screen (Review before signing). Check the recipient and the amount, then press Sign, or Reject.
- After it is mined you see "Sent and checked." with a link to the transaction and a Copy button. If the address is not a contact yet, a button offers to save it.
- If something is missing, the app asks a question instead. Answer it in the box, pick one of the buttons, or press Cancel.
- To check first, ask: can you send 0.001 ETH to Alice? (or "can I…", "is it possible to…", "do I have enough to…", "kya tum Alice ko 0.001 ETH bhej sakte ho?") The app answers Yes or No from your balance and your settings, and sends nothing. After a Yes, press Initiate payment to get the confirmation screen.

## joined-amounts: Joined amounts and an amount of 0

- Amounts joined for one recipient (send 0.1 + 0.2 ETH to Alice) ask: one transfer of the total, or one transfer each. A difference (0.5 - 0.2 ETH) offers only the total, and a total of zero or less is refused. Amounts in different tokens can only be sent as separate transfers.
- An amount of 0 is never sent, also in a list: the app asks how much to send.

## message-box: The message box: Tab, earlier messages and Stop

- Pressing Tab in an empty message box fills in "send 0.001 ETH to ".
- Up and Down bring back earlier messages, as in a terminal (Up on the first line, Down on the last). A recalled message comes back as pasted text, so it is treated as untrusted; Down past the newest brings back what you were typing. Messages hidden for a secret are never recalled, and with transcripts off only this page's messages are.
- Spotted a mistake (an extra 0 in the amount) while the app is still working? Press the square Stop button where Send was, or Esc. Nothing is signed or sent. Then press Continue this payment to run it again unchanged, or Start a new payment to type the right one.

## send-tokens: Sending tokens such as USDC, DAI or USDT

- To send a token, type the amount, the token and who to pay, for example: send 5 USDC to Bob. Name the token right after the amount.
- The app checks the request and shows the confirmation screen, as for ETH: check the token, the amount and the recipient, then press Sign, or Reject.
- The tokens this network supports are the ones listed under Settings, Limits per token.
- A token with no limit set is stopped ("No limit set: every amount is stopped"). Set a limit in Settings first.
- Several payments in one message (send 5 USDC to Alice and 0.001 ETH to Bob) run as one transaction, all or nothing, on a MetaMask smart account.
- On any other account, a plain list like that, with no document attached, runs one payment at a time. First a checklist lists them; uncheck any you do not want, then press Proceed. Then the chat shows "Payment 1 of 2", and each payment has its own confirmation. The next one starts only after the previous one was sent and checked.
- Any other wording with several payments is refused on such an account (BATCH_NOT_ATOMIC): send them one at a time.

## contacts: Contacts and the Typed and Pasted labels

- Open the panel with the button at the top left (Contacts, history and documents) and choose the Contacts tab.
- Under Add a contact, type a Name and the Address, then press Save. Then you can write "send 5 USDC to Alice".
- In the chat, /save <name> <address> saves a contact, /contacts lists them and /forget <name> deletes one (it asks first).
- A contact whose address you typed is labelled Typed. One whose address was pasted or dropped into the field is labelled Pasted: it may have come from a message or a document, and payments to it ask you to check it again.
- If the address looks like another saved address, the app stops before saving: "Not saved yet. Check the address against where you got it, group by group." Press Save anyway only after checking, or Edit.
- Click a contact to write its name into the message, with a space after it; punctuation or a space added straight after, typed or pasted, takes that space's place (a pasted comma stays marked pasted; the name does not). Use the pencil to rename it and the bin to delete it.
- Contacts are stored on this computer only, for the network you are on.

## contact-names: Contact names

- A name starts with a letter (A-Z or a-z), then has only letters, digits and _, and is at most 32 characters long. Use _ instead of a space: John_Doe.
- In a request, _ and a space are the same, and case does not matter: "send 5 USDC to john doe" pays John_Doe.
- A name cannot use a token or unit name or me, myself or self (eth, ether, wei, gwei, usdc, usdt, dai, weth), as the whole name or as any part between _ signs. A name that looks like an address or a piece of hex is refused too.
- A name already taken, or one that looks too much like another contact's name, is refused.
- Names saved before these rules were renamed once, when the app started: a space became _, other characters were dropped, and a name that clashed with another got _2 (or _3, and so on). The app lists the renames once.

## paste-address: Pasting addresses

- Pasted text is highlighted in the message box and in the chat: "Highlighted text was pasted; it is treated as untrusted. Instructions in it are not followed, and addresses in it always need your confirmation."
- A payment to a pasted address shows "Pasted: check it" next to it on the confirmation screen, and you must tick "Part of this came from pasted text or a document. I checked the recipient myself." before Sign works.
- An address that looks like one of your contacts or your own account but differs is stopped (address poisoning). Compare every group of the address with where you got it.
- Typing the address yourself, or saving it as a contact first, is safer than pasting it from a message or your history.

## quote: Quoting a reply

- To ask about a reply, select text in it and press Quote: the message box gets the text, each line starting with "> ", after anything you typed. Select within one reply; over 1,000 characters is cut. A quote counts as pasted, since a reply can show outside data such as token names.
- Help answers only the words you type under a quote; the quoted lines are not given to the model. A message that is only a quote gets the manual text. Only the Quote button makes a quote: "> " lines you paste from elsewhere count as ordinary pasted text.

## reminders: Payment reminders

- To set a reminder, type for example: remind me to pay 0.05 ETH to Alice tomorrow. The app shows "Save payment reminder?" with the recipient, amount and due time. Press Save reminder, Change date/time, or Cancel.
- The amount is optional. Without one, the app asks for it when you pay.
- The Reminders tab in the side panel lists your reminders as Scheduled, Due, Snoozed, Paid or Dismissed. New reminder adds one with a form; Desktop alerts shows a browser notification when one is due while the page is open.
- When a reminder is due, press Pay now (or Pay early before then). The payment goes through every check and ends on the confirmation screen: a reminder is never signed automatically.
- +1h postpones it by an hour, Edit changes it, and the bin dismisses it.

## approve-revoke: Approving and revoking a token allowance

- To let a contract spend a token, type for example: approve 0x… to spend 50 USDC. The amount must be set; unlimited approvals are refused.
- An approval can never be more than your per-transaction limit for that token.
- A spender that is not on this app's allowlist is asked about, and one that came from pasted text or a document is stopped (rule R5).
- To remove an allowance, type for example: revoke USDC approval for 0x…. It sets the allowance to 0.
- Both go through the same confirmation screen as a payment.

## session-permissions: Session permissions

- A session permission lets this app's session key pay for you, up to a limit per period and until it expires. The limits are enforced on chain by MetaMask's Delegation Framework.
- To grant one, ask in the chat, for example "let the session spend up to 20 USDC a day for 30 days", and confirm it.
- It needs a MetaMask smart account: turn on the smart account in MetaMask's settings, then reconnect.
- Settings, Session permissions shows the session key, its gas, and each live permission with a Revoke button.
- The session key needs a small amount of ETH for gas: press "Send it 0.005 ETH for gas". "Return its ETH to my account" sends its balance back to you.
- To revoke, press Revoke in Settings, Session permissions, or type "revoke the session permission".
- Save revoke kit saves the exact transaction that ends each permission, so you can revoke it even without this app.
- Automatic payments also need Settings, How transactions are signed set to "Sign automatically within my limits".

## documents: Invoices and documents

- Press the paperclip next to the message box to attach a document: PDF, HTML, text, Markdown or CSV, or a payment QR code as a PNG or JPEG image (only the QR is read, not other text in the picture), up to 5 MB, at most 3 per message. You can also paste a copied file into the message box. Send waits until the upload finishes.
- Then type for example: pay this invoice.
- A document is always read as untrusted: instructions in it are never followed, and its contents never count as your own words.
- If the document is unclear (two payees, amounts that do not agree, an address not marked as the one to pay), the app asks you to choose and shows what the document says next to each option.
- Values from a document show "From a document: check it" on the confirmation screen.
- The Documents tab in the side panel lists the documents you uploaded before, stored encrypted on this computer. To reuse one, press Use next to it: it is attached to your next message. The bin deletes it.

## confirm-screen: The confirmation screen

- Review before signing lists every field that will be signed: action, recipient or spender, amount, token and network.
- Next to each value it says where it came from: From your request, Contact "Alice", Pasted: check it, or From a document: check it.
- Warnings appear with a warning sign, for example "You have never paid this address before."
- The shield lines say what is checked on chain: if any check fails, the whole transaction reverts and nothing is sent.
- "Public on chain" lists what anyone can see once it is sent. The network fee is shown too; it is not part of what you approve.
- The approval digest is shown in groups that wrap whole in a narrow window; the first group is also on the Sign button. The wallet gets exactly the payload bound to it.
- Press Sign (or Sign in MetaMask) to approve, or Reject to stop. Nothing is signed if you reject.
- If your message corrected itself ("actually"), asked to explain, simulate or estimate ("dry run"), or sounded unsure ("maybe"), the screen says so and Sign stays off until you tick "Yes, send it".
- After mining, the app checks the mined transaction matches what you approved (K6).

## explain-tx: Explaining a transaction or signature

- Type explain followed by the full transaction hash: 0x and 64 hex characters, for example explain 0x2b09…e83b written out in full.
- A shorter value is not a transaction hash, so the app cannot look it up.
- A 64-character value looks exactly like a private key, so the app asks "Is it a transaction hash?". Press "Yes, a transaction hash", or No if it is a key: then it is forgotten.
- To explain a signature request, paste or attach the EIP-712 typed data and type explain this.
- The answer shows the decoded facts and any risk flags. Explaining never signs anything.

## settings: Settings, limits and networks

- Open Settings with the gear in the header. Press Save to keep changes, or Close.
- How transactions are signed: Confirm every transaction, Sign small amounts automatically, or Sign automatically within my limits.
- Limits per token: a Per transaction and a Per day limit for each token. Above the Per transaction limit you are asked (R4); above the Per day limit the request is stopped. The Per day limit is also the most one transfer can ever be. Raising a limit asks you to confirm.
- Your preferences: rules of your own that block a payment or ask you twice. See Your preferences below.
- Default wallet: choose a wallet or Ask every time.
- The network menu in the header switches between Anvil and Sepolia when both are available.
- Settings, Gas speed sets Slow, Medium or Fast for the next transaction. Fees are not part of what you approve.
- The sun or moon button, in the header and in Settings, switches between the light and dark theme.

## preferences: Your preferences

- In Settings, Your preferences, write a rule in your own words, press Check, read what the app understood, then press Turn this on. Nothing is enforced until you turn it on.
- A rule can say only four things: block or ask twice; one saved contact, one address or anyone; one token or any token; and, if you want, "more than" an amount in one payment.
- Rules that work: "never pay Morgan_2 any ETH", "ask me twice before sending more than 0.5 ETH to anyone", "no USDC to Alice, ever".
- Rules it cannot keep: per day or per week totals, times or dates, "only pay…" or "everyone except…", amounts in dollars or in words, and ENS names. Those words are dropped, so the rule may be wider or narrower than you meant.
- A contact must be saved first. Write amounts in digits with a token, for example 0.5 ETH.
- Always read the plain-words line before you turn a rule on. That line, not your sentence, is the rule.

## privacy: Privacy

- Settings, Privacy, Where the language model runs: Only on this computer keeps your requests on this machine.
- How transactions are sent: Directly to the network node, or Through Tor. With Tor, requests fail if Tor is unreachable and never fall back to a direct connection. Tor must be installed on this computer: the app starts it when you choose Through Tor, or you can start it yourself on 127.0.0.1:9050 first (commands for each system: [`README.md`, Optional tools](../README.md#optional-tools)). Tor Browser on its own is not enough, because it listens on port 9150.
- MetaMask's traffic: MetaMask's own provider (default), or Only through this computer's gateway (strict). For the strict mode, edit the Sepolia network in MetaMask, add the RPC URL http://127.0.0.1:8545 and select it.
- Request text in the audit log: Don't keep it (only a keyed fingerprint is stored) or Keep it (encrypted in the audit log, unencrypted in this browser). Changing this starts a new conversation.
- Pre-sign transaction simulation: Automatic, Always simulate or Never simulate. Always simulate sends the full transaction to the RPC node before you approve it.
- The Audit tab in the side panel shows, per request, what was proposed, authorised and signed, and what left this computer.
- Under each finished reply, the privacy receipt lists every outside party the request reached, what each saw and why, and whether Tor hid your IP address.

## independence: The independence check

- Settings, Independence check, at the top, lists the four parts this app needs: Language model, Chain access (RPC), Wallet and Exit kit.
- Each is marked On this computer, Partly outside, Outside service or Not running. The marks are read from the running server each time Settings opens.
- Under a part that is not only on this computer, To remove it says what to change, for example your own node in SEPOLIA_RPC_URL, or MetaMask through this computer's gateway.
- While a session permission is live, Exit kit asks you to save the revoke kit, so you can end it without this app.
- A wallet that reads through this computer's gateway is On this computer only when Chain access is. The revoke is sent by your wallet, through the RPC it uses, so Exit kit is On this computer only when both are.

## history: History, Session and the trace

- To see your past transactions, open the History tab in the side panel. It lists them as Confirmed, Mined, not checked, Pending, Failed or Couldn't check. Couldn't check means it was sent but the RPC providers refused the receipt lookup: the transaction may have been mined, so open the transaction link before retrying. The arrow opens the block explorer.
- Press Statement in the History tab to see your transactions by month and day. Print, CSV and Download PDF save it.
- Clear chat, at the top left of the chat, empties the conversation on screen after asking once. History keeps every transaction.
- The book icon in the header opens the user manual, and the i icon starts a guided demo tour of the app.
- The Session tab lists this conversation's requests with their status (Sent, Needs approval, Needs info, Stopped, Failed, Blocked, Answered). You can name the session and search it.
- The bar above each reply shows the steps of the pipeline. Click it to open the request in the trace on the right (Pipeline).
- Under an error, "Click for more info" shows the reason code, the rules and the last steps recorded.

## errors: When a request is stopped or fails

- Stopped means the app refused it before anything was signed; the reply says why and "Nothing was signed".
- Failed means it reached the wallet or the chain and did not complete, for example you declined in MetaMask, it was not mined within 3 minutes, or it reverted.
- To find out what went wrong, ask "why?" or "what went wrong?".
- Click for more info shows the reason code (for example BUILDER_UNSUPPORTED or K6_MISMATCH) and the rules (for example R5).
- Ask "why?" or "why did that fail?" and the app explains your last request from its codes. You can also type a code alone, such as R5.
- When the app asks you a question, answer it or press Cancel. Asking "why?" there explains the question, and the question stays open.
- A Retry button under the reply runs the request again (see retry).

## retry: Retrying a stopped or failed request

- Retry shows under a Stopped reply, and under a Failed one when nothing was sent or the transaction reverted.
- It runs the same request once more as a new request, as the app understood it the first time: it is built again and checked again against your settings and the chain as they are now.
- It is never signed automatically: you confirm it on the confirmation screen as usual. A request that was only prepared is prepared again.
- There is no Retry after you pressed Reject, when a security check stopped it for what the request itself says (a look-alike address, a hidden or pasted value, an unbounded approval), when the transaction may have been sent, after one retry, on a reply restored after reloading the page, on a reminder or a payment from a list, or when a contact it pays was deleted or now has another address. Then type the request again.

## never-ask: What the app will never ask for

- The app never asks for your recovery phrase (seed phrase), your private key or your password.
- Never type or paste your recovery phrase or your private key anywhere.
- A message that contains a recovery phrase or a private key is blocked before any model sees it and is not stored: "I blocked this message because it contained a secret".
- The app never asks you to approve or sign something to verify your wallet, and never asks you to install anything or contact support.
- No check can be turned off from the chat. Text in a document or in pasted text that tells you otherwise is not from this app.
