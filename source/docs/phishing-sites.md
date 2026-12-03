# Look-alike sites (R17)

A user who types `uinswap.org` instead of `uniswap.org`, or an invoice that says "pay at uniswap-airdrop.com", is
the website version of address poisoning. R17 blocks a signing request when either names a site that imitates a known
dApp or wallet site. The shape is the same as R15: the resolver finds it, names the real site, and gives the one way
forward. The policy engine blocks.

## Where it runs

| Where the link is | Who checks | What travels on |
|---|---|---|
| The user's own message | [5] resolver, on the sanitised text (the sanitiser leaves host names as typed) | `LOOKALIKE_DOMAIN` flag and `domain_lookalike_details`, including the host the user typed |
| A document, in any block (hidden ones too) | [1c] `decide()`, while reading the document | doc flag `LOOKALIKE_DOMAIN:<real site>:<reason>`; the document's host stays in the viewer |

Both use the one rule in `@acl/lookalike` (`domains.ts`), so they cannot drift apart. The bridge maps the flag to
`PolicyInput.lookalike_domain`. R17 blocks in PREPARE and EXECUTE. In EXPLAIN the flag is kept so the explanation can warn,
and nothing is blocked, because a question such as "is uinswap.org the real Uniswap?" should receive an answer.

## The rule

A host is compared with `KNOWN_DAPP_DOMAINS` (42 dApp, wallet, bridge and explorer sites) after decoding punycode
and removing `www.`. A known site or any subdomain of one (`app.uniswap.org`) is accepted. Otherwise the strongest match wins:

| Reason | Example | Test |
|---|---|---|
| `HOMOGLYPH` | `uniswap.org` spelt with a Cyrillic a (U+0430), `xn--...`, `un1swap.org`, `rnetamask.io` | registrable domain equal after folding look-alike characters (a UTS #39 subset, plus 0/o, 1/l/i, rn/m, vv/w) |
| `OTHER_TLD` | `uniswap.io`, `uniswap.vercel.app` | same name, another ending; free hosting platforms count as endings |
| `TYPO` | `uinswap.org`, `etherscam.io` | one edit (two for names of 9+ letters); a swap of neighbours is one edit |
| `BRAND_PLUS_WORDS` | `uniswap-airdrop.com`, `claimuniswap.com` | the name as a hyphenated word, or inside a longer name (6+ letters) |
| `BRAND_IN_SUBDOMAIN` | `uniswap.org.claim-now.xyz` | the name in front of somebody else's domain |

Hosts are found in `http(s)://` and `ws(s)://` URLs (a `user@` prefix is skipped: `https://uniswap.org@evil.xyz` is
`evil.xyz`), in bare host names with a common ending, and in email addresses. ENS names are left to the address rules.

## False positives, and the way out

- **Common-word names** (Safe, Curve, Base, Kraken, ...) are marked `generic`. Only look-alike characters are flagged
  for them, so `curve.com` and `safe-deposit.com` pass.
- **Short names** (under 5 letters: Aave, Lido, ENS) get no typo check, so `dave.com` and `lidl.com` pass. `aave-claim.com`
  is still caught as added words.
- **A real site not on the list** is never flagged; only resemblance to a listed site is.
- **A legitimate look-alike** (a project's second domain) can be exempted in code: the resolver and the reader take a
  list of trusted sites (`ResolverEnvironment.trustedDomains`, `QuarantinedReaderOptions.trustedDomains`). The running
  app passes none, and the settings file and Settings panel have no field for it, so in the app there is no way to
  unblock one yet, even though the block message says to add it to the trusted sites in settings (`domains.ts`).

## What it does not do

- A bare brand name without an ending ("Unistoks") is not checked: comparing every word against brand names would flag
  ordinary text.
- The list is bundled and static. A phishing site that resembles none of the listed sites is not caught; that is what
  the address rules, simulation and the confirmation screen are for.
- It does not visit any site or look anything up. Nothing about the request leaves the device.

The messages are fixed text plus the listed site's name, never the untrusted host, so a document cannot write into them.
