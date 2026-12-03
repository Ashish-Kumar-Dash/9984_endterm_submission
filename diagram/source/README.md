# Diagram source

`architecture.svg` in this folder is the editable source of [`../9984_architecture.svg`](../9984_architecture.svg).
It is plain, hand-written SVG, with no generator or build step.

**To edit:** open `architecture.svg` in a text editor (each section, such as `Inputs` or `Flows`, starts with a comment;
boxes are `<rect>` + `<text>`, arrows are `<path>`), in Inkscape, or in draw.io by import. Then copy the result over the
published file:

```bash
cp diagram/source/architecture.svg diagram/9984_architecture.svg
```

**What the diagram shows:**

- **Components.** Each box is a pipeline stage. Its number ([1a]–[13], [S], [U]) matches
  `source/docs/architecture.md`.
- **Signing controls.** The red zone holds the only two signers: the user's wallet and the optional session signer.
  Red arrows carry approval: the user approves one digest, and only a payload that hashes to it reaches a signer (K5).
  The gateway's broadcast gate refuses any other signed transaction.
- **Information flows.** Black arrows stay on the user's computer; blue arrows leave it. The orange zone is the model:
  it receives handles (or short windows of a document) and has no authority.
