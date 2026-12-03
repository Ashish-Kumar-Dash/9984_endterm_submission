# Diagram source

[`architecture.html`](architecture.html) is the editable source of [`../9984_architecture.svg`](../9984_architecture.svg).
It is one self-contained HTML file holding a hand-placed inline SVG, drawn with the
[diagram-design](https://github.com/cathrynlavery/diagram-design) skill (MIT): Architecture type, every coordinate on a
4px grid, orthogonal connectors only. Open it in a browser to view it.

**To edit:** change the `<svg>` inside `architecture.html` in a text editor. The SVG has one commented section each for
the zones, the arrows, the arrow labels, the nodes and the legend. A node is two `<rect>`s (paper mask, then the box), a
tag, a name and up to two sublabels; an arrow is a `<path>`; an arrow label is a paper `<rect>` plus a `<text>`.

**To publish the SVG** (Python 3 and Playwright; the two scripts come from the diagram-design skill):

```bash
python <diagram-design>/scripts/self_check.py      diagram/source/architecture.html   # accessibility, text fit
python <diagram-design>/scripts/verify_geometry.py diagram/source/architecture.html   # connector and label rules
python <diagram-design>/scripts/export_svg.py      diagram/source/architecture.html /tmp/architecture.svg
python diagram/source/embed_fonts.py /tmp/architecture.svg diagram/9984_architecture.svg
```

`embed_fonts.py` replaces the exported Google Fonts `@import` with the three faces (Geist, Geist Mono, Instrument
Serif, all SIL Open Font License) inlined as base64 WOFF2, cut down to the characters the diagram uses. GitHub and any
`<img>` that shows an SVG block external fonts, so without this step the diagram falls back to system fonts.

## How to read the diagram

- **Zones are trust boundaries.** The dark strip on the left numbers the three tiers: 01 propose, 02 check, build
  and bind the digest, 03 publish. *Untrusted* (top): the user's message, documents, an outside agent and the local
  model can only propose. *Access layer*: deterministic code on the user's computer. *Authority*: the user, the wallet
  and the optional session signer, the only places a signature can come from. *Third parties*: RPC providers, MetaMask's
  own RPC and the chain; the team runs none of them and each can be replaced. Dashed zone borders mark the two
  zones the system does not trust.
- **Components.** Each box names its stage number (`[1a]`-`[13]`, `[S]`, `[U]`), matching
  [`source/docs/architecture.md`](../../source/docs/architecture.md). A box tagged `CHECK` can stop a request and never
  signs.
- **Signing controls.** The orange box is the approval digest (K5): the hash of what the confirmation screen shows, the
  payload and the assertions. The single orange arrow is the signing path: only a payload that hashes to the digest the
  user approved reaches MetaMask. Policy runs three times (before build, after verify, at confirm), the verifier decodes
  the calldata twice, and the gateway's broadcast gate refuses any signed transaction that does not match an approved
  call. The session signer `[S]` is optional and signs only a redemption inside the grant the user signed on-chain.
- **Information flows.** Grey arrows stay on the user's computer. Blue arrows carry data bound for a third party, always
  through the gateway, except MetaMask's default route to its own RPC. The model gets handles and, for an undecided
  document, short text windows; keys and seed phrases are blocked at the sanitiser before any model, log or request (the encodings that still
  slip through are measured in [`docs/failure_analysis.md`](../../docs/failure_analysis.md)).
  The chain sees sender, recipient, amount and gas, never a note. Dashed arrows are optional or passive.
