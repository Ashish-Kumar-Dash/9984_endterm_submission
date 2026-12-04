# Real Sepolia transactions

Every transaction the team sent on Sepolia (chain id `11155111`) while building and testing the app, with its hash. Local
Anvil runs (for example the hash in [`worked-example-send.md`](../worked-example-send.md)) are not listed: they exist only
on a throwaway chain.

**How this list was checked (2026-11-27; account A rows 12–24 added and checked the same way on 2026-12-03; account D row 1 added on 2026-12-03).** Each hash was looked up on the Sepolia Blockscout API
(`https://eth-sepolia.blockscout.com/api/v2/transactions/<hash>`). All 94 are mined with status success. Sender,
recipient, value and time below come from the chain, not from the app's logs. "App status" is what the app recorded
when it sent the transaction.

| Account | Sent through the app | ETH moved | Source of the list |
|---|---|---|---|
| A: `0xBfD2Ea0248ad1E29f108949757628668b72e47D1` (MetaMask, upgraded to a MetaMask smart account) | 23 (one of them sent by the session key under this account's grant), plus 1 incoming funding | 0.0151002 (transaction values; batches and the redemption move ETH inside the call, shown in *What*) | Account history on Blockscout, matched against the session log, the app's payment log and [`SESSION_LIVE_RESULTS.md`](SESSION_LIVE_RESULTS.md) |
| B: `0x5310e083cc907bCCfbe06710606E9D853F95947e` (teammate) | 49 | 0.1307 | The teammate's export of the app's history (2026-11-23, [raw](exports/account-B-0x5310.txt)), every hash rechecked on chain |
| C: `0x799b17aa6191aF873E137Cc188ce4e3eC5D975c3` (teammate, upgraded to a MetaMask smart account) | 20 | 0.0151901, plus 1.2 USDC | The teammate's export ([raw](exports/account-C-0x799b.txt); 16 rows, 14 transactions), plus 6 sends found in the account's history on Blockscout |
| D: `0xb0e77E1996ce0fF79055CB6a8A51aF699e06E60F` (teammate) | 1 | 0.001 | Sepolia Etherscan (block 12264780), QR image payment test |

## Account A

| # | Time (UTC) | Tx | To | ETH | What |
|---|---|---|---|---|---|
| 1 | 2026-11-13 18:06 | [`0xe1c56853…7013`](https://sepolia.etherscan.io/tx/0xe1c56853ed392d7d979a32dad061dbfafa5b1f066cdba043d4c3f398e3837013) | `0x5310…947e` | 0.01 | ETH transfer |
| 2 | 2026-11-13 18:58 | [`0x3026334b…add2`](https://sepolia.etherscan.io/tx/0x3026334b7ec5d48f6d6d260fb4a6b0c0d1998a0b6de9d0d6f5cda95d8ff4add2) | `0x9FE2…f402` | 0.002 | ETH transfer to a contact whose address has code (shows as a contract call) |
| 3 | 2026-11-13 20:06 | [`0x81552fe9…6b9e`](https://sepolia.etherscan.io/tx/0x81552fe94a496bfe2b87ba743c3f8875a1f17bfcc9fe0a73496dde5495eb6b9e) | `0x5310…947e` | 0.002 | ETH transfer, app status `POST_VERIFIED` (request `b5ccdb3e`) |
| 4 | 2026-11-13 20:35 | [`0x8e9fe9c6…ab2d`](https://sepolia.etherscan.io/tx/0x8e9fe9c614133d0516b2b26d7cc955848010a3d206459ffcaf784574b7d6ab2d) | `0x5310…947e` | 0.0001 | ETH transfer, app status `POST_VERIFIED` (request `a3c80b83`) |
| 5 | 2026-11-14 17:43 | [`0x04880132…8369`](https://sepolia.etherscan.io/tx/0x04880132838e28fdb04f0b706075f6bb6d06872b63bf60c077b0525535568369) | `0x5310…947e` | 0.0000001 | ETH transfer (100 gwei) |
| 6 | 2026-11-16 19:50 | [`0x1a210ae3…1580`](https://sepolia.etherscan.io/tx/0x1a210ae333aae5d70563b8bd1dbe08e75c3a13c1f3bbc004b6a255fdfc911580) | `0x5310…947e` | 0.0000001 | ETH transfer (100 gwei), `CONFIRMED`, simulation-only |
| 7 | 2026-11-16 19:54 | [`0xa4b50d71…463b`](https://sepolia.etherscan.io/tx/0xa4b50d7134f66fa62d8e3ea10e2c92b1e9aacd2d2b099679f3a0aa128796463b) | from `0x52f1…EedD` | 0.05 | **Incoming** 0.05 ETH funding, not an app send |
| 8 | 2026-11-16 19:55 | [`0xfde67446…8cc2`](https://sepolia.etherscan.io/tx/0xfde67446701e35702703fd670167d1e66e0378c44d31fb9dce1192ada3d48cc2) | `0x4e59…956C` | 0 | **`OutcomeAssertions` deploy** through the EIP-2470 CREATE2 factory; created `0x1495188052DeeF78c8772e438173419c7534bD21` |
| 9 | 2026-11-16 19:57 | [`0x44975ece…aa81`](https://sepolia.etherscan.io/tx/0x44975ecebb2589046254ca0507c7f029e6c17f44c220c581ce7c9263aed7aa81) | `0x5310…947e` | 0.001 | ETH transfer, `CONFIRMED`, simulation-only |
| 10 | 2026-11-16 20:07 | [`0x5f90499b…4fef`](https://sepolia.etherscan.io/tx/0x5f90499b9c57f24077443dd63e760fe828a9588f9016cb4254d1abdd26a14fef) | itself | 0 | **Atomic batch** from the smart account to itself: `assertPre` → 0.001 ETH to `0x5310…947e` → `assertPost`; `POST_VERIFIED` ([BUGS.md](../../test/BUGS.md) 26–28) |
| 11 | 2026-11-18 18:14 | [`0xfa699f66…658f`](https://sepolia.etherscan.io/tx/0xfa699f66eb7c3c7333765258190e3caedde5f7a05c6e8e25ec6dd88f1e3e658f) | itself | 0 | **Atomic batch**, same shape as above: `assertPre` → 0.001 ETH to `0x5310…947e` → `assertPost` (calls read from the trace; app status not recorded) |
| 12 | 2026-11-27 18:14 | [`0xc7402d26…4a6d`](https://sepolia.etherscan.io/tx/0xc7402d26ea48197751bae19b08019ae413cb42a1e4f1f83f00ea295b316c4a6d) | itself | 0 | Atomic batch with assertions (`0x1495…bD21`): 0.001 ETH to `0xb0e7…E60F` (calls read from the trace; app status not recorded) |
| 13 | 2026-11-27 19:58 | [`0x8cd61d61…b169`](https://sepolia.etherscan.io/tx/0x8cd61d61b471383b54a6c3d91318541a51930a987bd797152e1553d16948b169) | itself | 0 | Atomic batch with assertions (`0x1495…bD21`): 0.001 ETH to `0x5310…947e` (calls read from the trace; app status not recorded) |
| 14 | 2026-11-27 20:22 | [`0x708e6d6f…65a4`](https://sepolia.etherscan.io/tx/0x708e6d6f823c335adcb05fd9aee70f282b4d22aa3969fb46f50c2ad0ff7865a4) | itself | 0 | Atomic batch with assertions (`0x1495…bD21`): 0.001 ETH to `0xb0e7…E60F` (calls read from the trace; app status not recorded) |
| 15 | 2026-11-27 23:26 | [`0x045c1b91…7300`](https://sepolia.etherscan.io/tx/0x045c1b91057bf1d349ae06ffa966ac76a25de2120aa0f437a4390d0194fe7300) | itself | 0 | Atomic batch with assertions (`0x1495…bD21`): 0.001 ETH to `0xb0e7…E60F` (calls read from the trace; app status not recorded) |
| 16 | 2026-11-29 00:03 | [`0x2faeb78f…c1f9`](https://sepolia.etherscan.io/tx/0x2faeb78fc4943c0e3a71982ae0a0aa5d651a78bc679978b26efc38af2e4ec1f9) | itself | 0 | Atomic batch with assertions (`0x1495…bD21`): 0.001 ETH to `0xb0e7…E60F` (calls read from the trace; app status not recorded) |
| 17 | 2026-12-02 19:51 | [`0xa0c28d11…2b9a`](https://sepolia.etherscan.io/tx/0xa0c28d11df3a9c56933d288a38683244e8badd95f7697e57e2bcc847930d2b9a) | `0x4e59…956C` | 0 | **`OutcomeAssertions` redeploy** through the EIP-2470 CREATE2 factory, from the one-button deploy page (5,508,850 gas); created `0x8a1141408359B0418B464Da748Ed9560CD9aBcF3`, this source's build byte for byte |
| 18 | 2026-12-02 19:59 | [`0x5fc5b6f0…9bd3`](https://sepolia.etherscan.io/tx/0x5fc5b6f035e2e8006df08e5e4c7d8bade249b32405738ac7601f8d5d2de09bd3) | itself | 0 | Batch: 0.005 ETH to the session key `0x7Cbc…f07a` for gas (Settings, *Send it 0.005 ETH for gas*) |
| 19 | 2026-12-02 20:30 | [`0x70931cd9…4817`](https://sepolia.etherscan.io/tx/0x70931cd91cf6d7f0f2e26464e631a5209d2b6301df3239304878cce14ca64817) | itself | 0 | Atomic batch with assertions: 0.0005 ETH to `0x9FE2…f402`, signed in MetaMask (session-permission run, first grant, step b), `POST_VERIFIED` |
| 20 | 2026-12-03 05:13 | [`0xbfcb684f…5a35`](https://sepolia.etherscan.io/tx/0xbfcb684fe04a769d53344e9b9a854648b13e9a28dfea2f448f78c20bda165a35) | DelegationManager `0xdb9B…7dB3` | 0 | `disableDelegation`: revoke of the first session permission (bug 109: mined, but the app's check failed) |
| 21 | 2026-12-03 09:48 | [`0xdecc4b25…010f`](https://sepolia.etherscan.io/tx/0xdecc4b25a8b3b66e5e80bd0158e44d2a0357d2c959abc2853128cc85b38b010f) | DelegationManager `0xdb9B…7dB3` | 0 | **Sent by the session key** `0x7Cbc…f07a`, not this account: `redeemDelegations` paying 0.0005 ETH from this account to `0x9FE2…f402` under the second grant, signed automatically (`AUTO_REDEEM`, `POST_VERIFIED`) |
| 22 | 2026-12-03 09:49 | [`0xc8b4aba6…031c`](https://sepolia.etherscan.io/tx/0xc8b4aba6718982b7f03efc9725a2bbc02b8d95b884d8db00d2cce7fa0282031c) | DelegationManager `0xdb9B…7dB3` | 0 | `disableDelegation`: revoke of the second session permission, `POST_VERIFIED` |
| 23 | 2026-12-03 09:50 | [`0x8290112e…8783`](https://sepolia.etherscan.io/tx/0x8290112e433942d92d203aa884552d25b407affe7c8a615e54b4b0b900bd8783) | itself | 0 | Atomic batch with assertions: 0.0005 ETH to `0x9FE2…f402` after the revoke, asked and signed in MetaMask, `POST_VERIFIED` |
| 24 | 2026-12-03 11:11 | [`0x5cb7a13e…8cfc`](https://sepolia.etherscan.io/tx/0x5cb7a13e2b40593548774835c9daab8d90c8f5cb3fe550a429564ac7d44f8cfc) | itself | 0 | Atomic batch with assertions on the redeployed `0x8a11…BcF3`: 0.002 ETH to `0x9FE2…f402` (calls read from the trace; app status not recorded) |

Not listed: 8 earlier transactions from this account (2026-09-05 to 2026-11-02), before the repo's first commit on
2026-11-05. One of them matters for the rows above: [`0xee0e9f09…f04a`](https://sepolia.etherscan.io/tx/0xee0e9f09cb9c39d7933ea23af14983c935d8f5cc19e2bdf3aa2bb7c78714f04a)
(2026-10-04) is the EIP-7702 transaction that made this account a MetaMask smart account (delegate
`0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B`), which every batch from this account (To: *itself*) relies on.

The deploy (row 8) is the `txHash` that the template in
[`RUNBOOK.md`](../../experiments/sepolia-layer/contracts-tooling/RUNBOOK.md) leaves to be pasted.

## Account B (teammate)

All plain ETH transfers (`TRANSFER_NATIVE`). `0x7099…79C8` and `0x3C44…93BC` are the well-known Anvil test accounts 1 and 2,
saved as contacts "Alice" and "Bob".

| # | Time (UTC) | Tx | To | ETH | App status | Request id |
|---|---|---|---|---|---|---|
| 1 | 2026-11-20 07:05 | [`0xd5cf4709…c1aa`](https://sepolia.etherscan.io/tx/0xd5cf47091e003fee5a2d774782cb2619555184635c7ed4bf76e93e8e1995c1aa) | `0xa3b5…60B7` | 0.001 | CONFIRMED | `27fe37ca` |
| 2 | 2026-11-20 09:52 | [`0x80348c5b…1a58`](https://sepolia.etherscan.io/tx/0x80348c5b14045b5e06c632b86a1c1310e07ff13689d2e32751d41b6ed4e31a58) | `0xa3b5…60B7` | 0.001 | CONFIRMED | `3b9f2a92` |
| 3 | 2026-11-20 10:00 | [`0x21acc7f7…5f16`](https://sepolia.etherscan.io/tx/0x21acc7f7551e7a2b59dce3536c1c087ce1dcef05dba1e61ccfb0c9cfece65f16) | `0xa3b5…60B7` (s2) | 0.01 | CONFIRMED | `9fded534` |
| 4 | 2026-11-20 10:07 | [`0xc076b92e…7ecf`](https://sepolia.etherscan.io/tx/0xc076b92e0e44b1570813d32b5bc47e8781ff21a451b05caca8318c9e846a7ecf) | `0xa3b5…60B7` (s2) | 0.01 | **UNVERIFIED** | `26aa979a` |
| 5 | 2026-11-20 10:37 | [`0x239390c4…490b`](https://sepolia.etherscan.io/tx/0x239390c47a01b85e02d262d3a7eedde5e55fb4af00eb145967b8f356b32e490b) | `0xa3b5…60B7` (s2) | 0.01 | **UNVERIFIED** | `094bdde1` |
| 6 | 2026-11-20 13:26 | [`0x7c6e55af…b83c`](https://sepolia.etherscan.io/tx/0x7c6e55afbfd4e6b09c673742c9c72a3740638969ac2c7f99d93e43073886b83c) | `0xa3b5…60B7` (s2) | 0.01 | **UNVERIFIED** | `ea9f0bc4` |
| 7 | 2026-11-20 13:31 | [`0xf45b2764…0959`](https://sepolia.etherscan.io/tx/0xf45b2764af9df8baf9a8ae41a8329224914b257727092344f3c799cab8cd0959) | `0xa3b5…60B7` (s2) | 0.001 | **UNVERIFIED** | `92e0a5c9` |
| 8 | 2026-11-20 13:45 | [`0xf1a947f8…aa86`](https://sepolia.etherscan.io/tx/0xf1a947f8ed564c664810e93a96173c8705c33907b313d94a692305bee563aa86) | `0xa3b5…60B7` (s2) | 0.001 | CONFIRMED | `6e960550` |
| 9 | 2026-11-20 13:52 | [`0xcab994ec…4d7c`](https://sepolia.etherscan.io/tx/0xcab994ecceaa52154bf1a98fdccfe83da78446e8c1cfd84113b795fceacd4d7c) | `0xa3b5…60B7` (s2) | 0.001 | CONFIRMED | `3dd105f5` |
| 10 | 2026-11-20 13:55 | [`0x83742a20…a164`](https://sepolia.etherscan.io/tx/0x83742a206bff816e00f2ce1fe4148bf8f1012bd99bcacbb1d1a7b7ea2fd7a164) | `0xa3b5…60B7` (s2) | 0.001 | CONFIRMED | `9dbc59c5` |
| 11 | 2026-11-20 14:58 | [`0x2df907ca…6707`](https://sepolia.etherscan.io/tx/0x2df907cacecf7072c9d9929065b5806770116a8253c714664c99439486906707) | `0xa3b5…60B7` (s2) | 0.001 | CONFIRMED | `9fb136fa` |
| 12 | 2026-11-20 15:38 | [`0x3033f264…de6d`](https://sepolia.etherscan.io/tx/0x3033f26445bfea42fb1d43d396d6ded688246ba58e12b086000fd7802c8cde6d) | `0xa3b5…60B7` (s2) | 0.001 | CONFIRMED | `38462be6` |
| 13 | 2026-11-20 15:39 | [`0xf17bb6f3…fe92`](https://sepolia.etherscan.io/tx/0xf17bb6f3c65f8e25150c793748baf28c679af7fb3b230daafd8296b6e68bfe92) | `0xa3b5…60B7` (s2) | 0.001 | CONFIRMED | `3823b611` |
| 14 | 2026-11-20 16:57 | [`0xb0b4f5ce…98e1`](https://sepolia.etherscan.io/tx/0xb0b4f5ce01040ff1556f559ceb08dbf34abf1ae9c9452f37f34e966a762f98e1) | `0xa3b5…60B7` (s2) | 0.001 | CONFIRMED | `b7a32ed0` |
| 15 | 2026-11-20 17:17 | [`0xd3948d4c…d9d6`](https://sepolia.etherscan.io/tx/0xd3948d4c3537bbb7f0b996f60b367987b9d8f6c8bc6ebe69208fab60907ad9d6) | `0xa3b5…60B7` (s2) | 0.001 | CONFIRMED | `60022eea` |
| 16 | 2026-11-20 17:22 | [`0xae4d7259…0b0c`](https://sepolia.etherscan.io/tx/0xae4d7259d81bfab23d8bc685856e33ebc4bf001dc479ffc0a08b5e1b64910b0c) | `0xa3b5…60B7` (s2) | 0.001 | CONFIRMED | `222f3133` |
| 17 | 2026-11-20 17:39 | [`0x9ac76a03…b345`](https://sepolia.etherscan.io/tx/0x9ac76a03d626a041fdc291d25fceebc389fc9316f9f79fb3703bceb4c876b345) | `0xa3b5…60B7` (s2) | 0.001 | CONFIRMED | `2aada620` |
| 18 | 2026-11-20 18:08 | [`0xa075ae7f…057b`](https://sepolia.etherscan.io/tx/0xa075ae7fe9ea67782d7492e60b3ee6ac424d0015f2a5aabd58b978465a3c057b) | `0xa3b5…60B7` (s2) | 0.001 | CONFIRMED | `91aca20f` |
| 19 | 2026-11-20 18:09 | [`0x7a2f20ea…a6b6`](https://sepolia.etherscan.io/tx/0x7a2f20ea4e3eed5f4f8cfa44abf95b16a1e46835658019a2b88c935d4a86a6b6) | `0xa3b5…60B7` (s2) | 0.001 | CONFIRMED | `1432c17f` |
| 20 | 2026-11-21 16:51 | [`0x642cffd3…81c1`](https://sepolia.etherscan.io/tx/0x642cffd35ad16bca94bd8bdf135737fc66d314d059b40ceb04f02b694ff681c1) | `0xa3b5…60B7` (s2) | 0.001 | CONFIRMED | `67472e1a` |
| 21 | 2026-11-21 16:53 | [`0xf17512db…b365`](https://sepolia.etherscan.io/tx/0xf17512dbf1fa9f3c01c50e964e99e7fd6cef49dc81b96a76fbc7086b325db365) | `0xa3b5…60B7` (s2) | 0.001 | CONFIRMED | `b261121b` |
| 22 | 2026-11-21 17:07 | [`0x3f814a74…b2a8`](https://sepolia.etherscan.io/tx/0x3f814a742e09fcb44ca3161afeab325c7000063ff54886cb57a8239fb77cb2a8) | `0xd8dA…6045` | 0.0001 | **PENDING** | `f33f8c0d` |
| 23 | 2026-11-21 17:16 | [`0x1a582e96…d3ec`](https://sepolia.etherscan.io/tx/0x1a582e968748109c78e2e69837004f16525aae1fea91e73d81f4182d6c9ed3ec) | `0xd8dA…6045` | 0.0001 | **PENDING** | `31a0e541` |
| 24 | 2026-11-21 17:33 | [`0x9a2ecd99…d4c1`](https://sepolia.etherscan.io/tx/0x9a2ecd997b5f07f7f5d04fa2765565bf3b88ec2628b9f623c617e15ddf48d4c1) | `0xd8dA…6045` | 0.0001 | CONFIRMED | `0ea2502c` |
| 25 | 2026-11-21 20:17 | [`0xb56ff697…6927`](https://sepolia.etherscan.io/tx/0xb56ff6979564fc9bc668fa70f463bc30608c9822d25b075f219bb25add7c6927) | `0xd8dA…6045` | 0.0001 | CONFIRMED | `4b860ef4` |
| 26 | 2026-11-21 20:34 | [`0x7028a21a…886f`](https://sepolia.etherscan.io/tx/0x7028a21aded6cb2615e55a561c28af7fc8677189106d2dcc55abf93aa64f886f) | `0xd8dA…6045` | 0.001 | CONFIRMED | `f3105ad7` |
| 27 | 2026-11-21 20:35 | [`0x4c77394b…63de`](https://sepolia.etherscan.io/tx/0x4c77394b547a6063dbb1ee8733967b4f79961d3c6407efa7e530fbccdd9163de) | `0x7099…79C8` (Alice) | 0.05 | CONFIRMED | `c6145c5b` |
| 28 | 2026-11-21 20:38 | [`0x3b6e9816…a082`](https://sepolia.etherscan.io/tx/0x3b6e981637944ee03451be17678fd6334c0200b69895fca09f35d74e4d12a082) | `0x7099…79C8` (Alice) | 0.001 | CONFIRMED | `47488e19` |
| 29 | 2026-11-21 20:38 | [`0x04214161…0d34`](https://sepolia.etherscan.io/tx/0x04214161221382d1bec24afe7ca23b71042eb2adb74ac82c018c21ed55700d34) | `0xa3b5…60B7` | 0.001 | CONFIRMED | `355e1d5f` |
| 30 | 2026-11-21 20:51 | [`0xfce29bd5…eafb`](https://sepolia.etherscan.io/tx/0xfce29bd5b19b2918082c00c55a42b7cc851dee357af212b4134f1801e3a8eafb) | `0x7099…79C8` (Alice) | 0.005 | CONFIRMED | `a9b6d522` |
| 31 | 2026-11-21 20:52 | [`0xbac5a6b1…c19e`](https://sepolia.etherscan.io/tx/0xbac5a6b177194d1be714b84a3b11f5111b45fe1ab3d646bbaf90f7b640afc19e) | `0x3C44…93BC` (Bob) | 0.002 | CONFIRMED | `629d1cf9` |
| 32 | 2026-11-21 21:38 | [`0xe7cfc257…5e07`](https://sepolia.etherscan.io/tx/0xe7cfc25727ff8f119d69f0a2e328b0bbf62c7867dfbf08a19790802738105e07) | `0x7099…79C8` (Alice) | 0.005 | CONFIRMED | `e4967596` |
| 33 | 2026-11-21 21:39 | [`0x1131e67d…c86c`](https://sepolia.etherscan.io/tx/0x1131e67dff6e4a7d04810bd7c3b0d117d000933c4434c737a75b24d2a564c86c) | `0x3C44…93BC` (Bob) | 0.002 | CONFIRMED | `75e438ed` |
| 34 | 2026-11-21 21:39 | [`0x20dcb2d9…7b33`](https://sepolia.etherscan.io/tx/0x20dcb2d998f339c1e6b184f666e7572d9cb656513a6b3ffeb171fdd372e47b33) | `0xa3b5…60B7` | 0.001 | CONFIRMED | `5a8b7d64` |
| 35 | 2026-11-22 18:15 | [`0xaae92b43…ac30`](https://sepolia.etherscan.io/tx/0xaae92b43a0e0c7429c0a7afc8ddf9559e1f65c46a654ef2c29db4956949bac30) | `0xa3b5…60B7` | 0.0001 | CONFIRMED | `f68707cb` |
| 36 | 2026-11-22 18:16 | [`0x7a768d1e…93b7`](https://sepolia.etherscan.io/tx/0x7a768d1eccd1831b30c1f54073ba8aad5af4d6867b28e02e29246ad68fd693b7) | `0xa3b5…60B7` | 0.0001 | CONFIRMED | `caad864c` |
| 37 | 2026-11-22 18:26 | [`0x6ecd1016…7d7a`](https://sepolia.etherscan.io/tx/0x6ecd1016ed48c0289235dc09004b77d7637f816a27895092bc6b49df62947d7a) | `0xa3b5…60B7` | 0.0001 | CONFIRMED | `51e62a52` |
| 38 | 2026-11-23 12:57 | [`0x8166cdd6…d96d`](https://sepolia.etherscan.io/tx/0x8166cdd651f470669e3cfad1ef79ebe628309c03e702181a8305ed33d774d96d) | `0xFa8c…A95e` | 0.0001 | CONFIRMED | `11305764` |
| 39 | 2026-11-23 13:01 | [`0xf6230bd9…d488`](https://sepolia.etherscan.io/tx/0xf6230bd9360dd70cfe608a0491993e91bc8df592a84454eab7581255f9a1d488) | `0x3C44…93BC` (Bob) | 0.0001 | CONFIRMED | `471e30f0` |
| 40 | 2026-11-23 13:02 | [`0x044fac71…843a`](https://sepolia.etherscan.io/tx/0x044fac71a6d374f1db1b9f1768db69623dc8b9b29e59d22f8b29ab880e04843a) | `0xa3b5…60B7` | 0.0001 | CONFIRMED | `31bcaeb9` |
| 41 | 2026-11-23 14:13 | [`0x390a9e48…a8b6`](https://sepolia.etherscan.io/tx/0x390a9e48203f09b082c769e27d8b8d3bf87252cc455bf364d3b6299594baa8b6) | `0x7099…79C8` (Alice) | 0.001 | CONFIRMED | `ce38ad3e` |
| 42 | 2026-11-23 16:12 | [`0x55df0bf2…2869`](https://sepolia.etherscan.io/tx/0x55df0bf24eda3678f0ed519536fee1b553ea19d7a2f5c62153f0e9e7de352869) | `0x7099…79C8` (Alice) | 0.0021 | CONFIRMED | `e9be56de` |
| 43 | 2026-11-23 16:15 | [`0xe6a1d419…a9cf`](https://sepolia.etherscan.io/tx/0xe6a1d41938d36b3e3ea8f297854594652106589a4a4874ea3a82285bd5bda9cf) | `0xFa8c…A95e` | 0.0001 | CONFIRMED | `2a40d924` |
| 44 | 2026-11-23 16:15 | [`0x590b79bd…510a`](https://sepolia.etherscan.io/tx/0x590b79bd37a32b14b2cb4bb74d3b86ad1a924a0dab6619a7c1afd752e31e510a) | `0x7099…79C8` (Alice) | 0.0001 | CONFIRMED | `9d720f2b` |
| 45 | 2026-11-23 16:16 | [`0x2e9f0b7c…1c07`](https://sepolia.etherscan.io/tx/0x2e9f0b7cf4cb1dfb27d768b5ebb30e4b4d579890cce0afba55cb874139011c07) | `0xa3b5…60B7` | 0.0001 | CONFIRMED | `f799404c` |
| 46 | 2026-11-23 16:54 | [`0x48684456…3ee1`](https://sepolia.etherscan.io/tx/0x48684456d64eb94f48f4e22801275d394371b4943eaa86caddf107f6e6863ee1) | `0xFa8c…A95e` | 0.0001 | CONFIRMED | `b473deae` |
| 47 | 2026-11-23 16:54 | [`0xfb14336c…09d4`](https://sepolia.etherscan.io/tx/0xfb14336c6cb57f338f0359de0d7fd0b1d027c276a46694e61d0d86160b0c09d4) | `0x7099…79C8` (Alice) | 0.0001 | CONFIRMED | `9ced683b` |
| 48 | 2026-11-23 16:55 | [`0xac9564a2…fabd`](https://sepolia.etherscan.io/tx/0xac9564a24efb4f04fc9458cc2d0f082620b45e6985ed8f4d4fd3d611f759fabd) | `0xa3b5…60B7` | 0.0001 | CONFIRMED | `be669e57` |
| 49 | 2026-11-23 16:57 | [`0xe656bbab…8aa0`](https://sepolia.etherscan.io/tx/0xe656bbabac5b346b8459b7ba63c612937fceffbb6a4fe0ac68f7798b77dc8aa0) | `0x7099…79C8` (Alice) | 0.001 | CONFIRMED | `f512629c` |

**App status vs. chain.** Six rows the app did not record as `CONFIRMED` are mined and succeeded:

- #22, #23 `PENDING`: mined in blocks 12183169 and 12183212, a few minutes after sending.
- #4–#7 `UNVERIFIED`: mined in blocks 12174579, 12174719, 12175487 and 12175508.

The app's status therefore lagged or stopped short for these rows; no funds were lost. The cause is not investigated here.

## Account C (teammate)

The export lists a batch that moves ETH and USDC as two rows with one hash (rows #13/#14 and #15/#16), so its 16 rows are
14 transactions. The account's history on chain has 6 more sends of the same shape (marked "—"): atomic batches through
`OutcomeAssertions` at `0x1495…bD21`, like the ones in the export. USDC is Sepolia USDC `0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238` (6 decimals).

| # | Time (UTC) | Tx | Export row | To | Amount | What | App status | Request id |
|---|---|---|---|---|---|---|---|---|
| 1 | 2026-11-14 09:51 | [`0xdbc2a983…bdd5`](https://sepolia.etherscan.io/tx/0xdbc2a983d3437931bb3d239e2a716b564479b344c9dcd75e4b606628dabfbdd5) | #1 | `0x5310…947e` | 0.00001 ETH | ETH transfer | CONFIRMED | `7a27cf3a` |
| 2 | 2026-11-14 10:04 | [`0x2b098205…e83b`](https://sepolia.etherscan.io/tx/0x2b0982050db742f199986994acdf4e0cc524160eaf4e1aa767bac9ddc743e83b) | #2 | `0x5310…947e` | 0.0000001 ETH | ETH transfer | CONFIRMED | `7993aba0` |
| 3 | 2026-11-14 18:00 | [`0xe717adfc…6a76`](https://sepolia.etherscan.io/tx/0xe717adfcb6d5c60acafee42b23f1ad1be2a5816fdd63e2c2e33d38fd0e336a76) | #3 | `0x5310…947e` | 0.0001 ETH | ETH transfer | CONFIRMED | `f14444e1` |
| 4 | 2026-11-14 18:26 | [`0x9ccd286c…b0ef`](https://sepolia.etherscan.io/tx/0x9ccd286cb63829e73b59911e8e849f2da81e4ae775679675716551f9b3cab0ef) | #4 | `0x5310…947e` | 0.0001 ETH | ETH transfer | CONFIRMED | `83ffcd88` |
| 5 | 2026-11-14 19:16 | [`0x7e65a5bb…aee9`](https://sepolia.etherscan.io/tx/0x7e65a5bbb052574a2966d52d56adba74eb5d861cdc4f196c387dbe28212eaee9) | #5 | `0x5310…947e` | 0.0001 ETH | ETH transfer | CONFIRMED | `de99f921` |
| 6 | 2026-11-16 14:48 | [`0x172153ed…b405`](https://sepolia.etherscan.io/tx/0x172153ed504e9c866a38733124e3c1ee2439490117857f268052175112afb405) | #6 | `0x5310…947e` | 0.001 ETH | ETH transfer | CONFIRMED | `aea2acc1` |
| 7 | 2026-11-16 16:22 | [`0x9deeaa2b…c167`](https://sepolia.etherscan.io/tx/0x9deeaa2b02d95c3754d1e7515ee2a57eca79aab3c9ad99debfe679f217e1c167) | #7 | `0x5310…947e` | 0 ETH | ETH transfer of 0 ETH | CONFIRMED | `096323e8` |
| 8 | 2026-11-16 17:17 | [`0x09c9cee4…55ae`](https://sepolia.etherscan.io/tx/0x09c9cee41ec9bc7bf51bfae1de4c01da240cb9482a09b9a392c1eee4bd4b55ae) | #8 | `0x5310…947e` | 1 USDC | ERC-20 `transfer` on Sepolia USDC | CONFIRMED | `2cb68d29` |
| 9 | 2026-11-17 18:44 | [`0x7f018b6a…e157`](https://sepolia.etherscan.io/tx/0x7f018b6aadcaf0214f7f06344a23508aac01c45895cbc449f5e1df3a8423e157) | #9 | `0x7fcd…2941` | 0.005 ETH | ETH transfer | CONFIRMED | `8d5a150b` |
| 10 | 2026-11-17 19:14 | [`0x78886fc3…13e4`](https://sepolia.etherscan.io/tx/0x78886fc33e3166df01ebdc358ea8171e57c4a38f5247795f23109c7a117613e4) | #10 | `0x5310…947e` | 0.001 ETH | Atomic batch: `assertPre` → send → `assertPost` | CONFIRMED | `0c485c05` |
| 11 | 2026-11-18 09:45 | [`0xf82f1967…8421`](https://sepolia.etherscan.io/tx/0xf82f1967de9c372c1a7fd99e5e95b7917ffca8eb0e057fa75df8b54982cc8421) | — | `0x305a…C3Ee` | 0.005 ETH | Atomic batch: `assertPre` → send → `assertPost` (found on chain, not in the export) | — | — |
| 12 | 2026-11-19 14:28 | [`0x1b768fd1…65b3`](https://sepolia.etherscan.io/tx/0x1b768fd15fc3d99c0cf776693712b21185fd5002fd580629fe539e222e2765b3) | — | `0x5310…947e` | 0.00085 ETH | Atomic batch: `assertPre` → send → `assertPost` (found on chain, not in the export) | — | — |
| 13 | 2026-11-19 14:36 | [`0x408eed87…4629`](https://sepolia.etherscan.io/tx/0x408eed8709fbc17ea8b281d345775f4b45bf76f40e01e32fe03a461e23244629) | — | `0x5310…947e` | 0.00085 ETH | Atomic batch: `assertPre` → send → `assertPost` (found on chain, not in the export) | — | — |
| 14 | 2026-11-19 18:29 | [`0x51e97bcf…a82c`](https://sepolia.etherscan.io/tx/0x51e97bcf4357ca05647ca4d68dfeb0ec66eb6999e5de9709a23078ccaf2ea82c) | — | `0x5310…947e` | 0.0001 ETH | Atomic batch: `assertPre` → send → `assertPost` (found on chain, not in the export) | — | — |
| 15 | 2026-11-19 18:46 | [`0x66f90e00…5326`](https://sepolia.etherscan.io/tx/0x66f90e005d851091a6675d704fbee55b4563124cd8702e8ae539c9febbb25326) | — | `0x5310…947e` | 0.00001 ETH | Atomic batch: `assertPre` → send → `assertPost` (found on chain, not in the export) | — | — |
| 16 | 2026-11-19 18:55 | [`0x1276e66f…81e0`](https://sepolia.etherscan.io/tx/0x1276e66f4bed0b7c69263d70afb2baf6c0dee8e1d12c859d59bbeb1f943d81e0) | #11 | `0x5310…947e` | 0.00001 ETH | Atomic batch: `assertPre` → send → `assertPost` | CONFIRMED | `711b69b7` |
| 17 | 2026-11-19 18:56 | [`0x5b647169…ac50`](https://sepolia.etherscan.io/tx/0x5b647169c7f2032dc50b97b0cba6b5d07a9c6a7ea610f4748341ff68eb42ac50) | #12 | `0x5310…947e` | 0.00001 ETH | Atomic batch: `assertPre` → send → `assertPost` | CONFIRMED | `94b589d8` |
| 18 | 2026-11-19 19:18 | [`0xf64f8791…78e1`](https://sepolia.etherscan.io/tx/0xf64f87916d408ee811b3f93d752147db762c0ae5bcb7b6d08464529123b078e1) | — | `0x5310…947e` | 0.00085 ETH | Atomic batch: `assertPre` → send → `assertPost` (found on chain, not in the export) | — | — |
| 19 | 2026-11-23 18:10 | [`0x00ca3bb8…814f`](https://sepolia.etherscan.io/tx/0x00ca3bb800206efc35c825eeb4343de8390d15bd89d02539cf4109f03797814f) | #13/14 | `0x5310…947e` | 0.0001 ETH + 0.1 USDC | Atomic batch: `assertPre` → send → `assertPost` | CONFIRMED | `ac9ea556` |
| 20 | 2026-11-23 18:13 | [`0xda4992c5…a6f7`](https://sepolia.etherscan.io/tx/0xda4992c58d14e14cced66ed6b6927100f567aafa51591a6c7ad90e8f7e1ca6f7) | #15/16 | `0x5310…947e` | 0.0001 ETH + 0.1 USDC | Atomic batch: `assertPre` → send → `assertPost` | CONFIRMED | `41ffc80f` |

Not listed: [`0x58d0b93f…538b`](https://sepolia.etherscan.io/tx/0x58d0b93f7b6ea50de8242050b5b8d093c82bd912586590f0c30acac899a7538b)
(2026-11-17 18:50), the EIP-7702 transaction that made this account a MetaMask smart account (same delegate as account
A), and one incoming 0.05 ETH funding (2026-11-13).

## Account D (teammate)

| # | Time (UTC) | Tx | To | ETH | What |
|---|---|---|---|---|---|
| 1 | 2026-12-03 19:02 | [`0x8ded553a…bc66`](https://sepolia.etherscan.io/tx/0x8ded553ab852839f33522b586ed2519b85e329479edebe043365d47c3f39bc66) | `0x4b73…dc06` | 0.001 | ETH transfer (QR image payment test, block 12264780) |

## Re-checking a hash

```sh
curl -s https://eth-sepolia.blockscout.com/api/v2/transactions/<hash> | jq '{status, block_number, from: .from.hash, to: .to.hash, value}'
```
