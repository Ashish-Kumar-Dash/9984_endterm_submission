# Heimdall: a user-controlled AI access layer for Ethereum wallets

A local AI model turns plain requests ("send 0.05 ETH to Alice", "pay this invoice") into a typed plan. After that,
code resolves, checks, builds and verifies the transaction, and **your own wallet** signs exactly what you approved.
The team holds no key and runs no service in the request path.

| Path | What |
|---|---|
| [`docs/README.md`](docs/README.md) | **Start here:** setup, dependencies, resource usage |
| [`docs/components.md`](docs/components.md) | Existing components vs what we built, and what each one can see and sign |
| [`docs/failure_analysis.md`](docs/failure_analysis.md) | Reproduced failures, their causes, fixes compared under the same conditions, remaining weaknesses |
| [`diagram/`](diagram/) | Architecture diagram (components, signing controls, information flows), with its editable source |
| [`tests/`](tests/README.md) | How to run the tests and where each required category is tested; results include failures |
| [`demo/`](demo/) | Demo video |
| [`source/`](source/) | The complete system. Every command runs from here (`cd source`) |
