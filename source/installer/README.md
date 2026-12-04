# Heimdall: quick install

These scripts install the interactive `heimdall` CLI with a single command. Each script installs Node 24 if no
supported version is present, activates pnpm 10.18.0, clones the repository into `~/.heimdall/app`, installs the
dependencies, builds the web UI, adds a `heimdall` command to the user's `PATH` and starts the CLI.

The URLs below contain placeholders. Replace them before publishing the scripts, and set `HEIMDALL_REPO_URL`: both
scripts refuse to run while the repository URL still contains `<ORG>`.

## Install

**macOS / Linux:**
```bash
curl -fsSL https://raw.githubusercontent.com/<YOUR_GITHUB_USER>/<YOUR_INSTALLER_REPO>/main/install.sh | sh
```

**Windows (PowerShell):**
```powershell
irm https://raw.githubusercontent.com/<YOUR_GITHUB_USER>/<YOUR_INSTALLER_REPO>/main/install.ps1 | iex
```

After installation, run `heimdall` from any terminal. In a clone of the repository, `pnpm heimdall` (run from
`source/`) starts the same CLI.
