# Heimdall: a user-controlled AI access layer for Ethereum wallets

A local AI model turns plain requests ("send 0.05 ETH to Alice", "pay this invoice") into a typed plan. From that point,
code resolves, checks, builds and verifies the transaction, and **the user's own wallet** signs exactly what the user
approved. The team holds no key and runs no service in the request path.

| Path | What |
|---|---|
| [`docs/README.md`](docs/README.md) | **Start here:** setup, dependencies, resource usage |
| [`docs/components.md`](docs/components.md) | Existing components and the components the team built, with what each one can see and sign |
| [`docs/failure_analysis.md`](docs/failure_analysis.md) | Reproduced failures, their causes, fixes compared under the same conditions, remaining weaknesses |
| [`diagram/`](diagram/) | Architecture diagram (components, signing controls, information flows), with its editable source |
| [`source/docs/sepolia/SESSION_LIVE_RESULTS.md`](source/docs/sepolia/SESSION_LIVE_RESULTS.md) | Session permissions run live with a real MetaMask on Sepolia: an in-limit payment signed automatically by the session key, no MetaMask window ([`0xdecc4b25…`](https://sepolia.etherscan.io/tx/0xdecc4b25a8b3b66e5e80bd0158e44d2a0357d2c959abc2853128cc85b38b010f)); over-limit asked; revoke |
| [`tests/`](tests/README.md) | How to run the tests and where each required category is tested; results include failures |
| [`demo/`](demo/) | Demo video |
| [`installer/`](installer/README.md) | One-command installer for the interactive `heimdall` CLI |
| [`source/`](source/) | The complete system. Every command runs from this folder (`cd source`) |
