# Heimdall: quick install

These scripts install the interactive `heimdall` CLI with a single command. Each script installs Node 24 if no
supported version is present, activates pnpm 10.18.0, clones the repository into `~/.heimdall/app`, installs the
dependencies, builds the web UI, adds a `heimdall` command to the user's `PATH` and starts the CLI.

## Who can install

The repository is private. Only collaborators on `Ashish-Kumar-Dash/9984_endterm_submission` can install, and only
while signed in to GitHub. The usual `curl … | sh` or `irm … | iex` from `raw.githubusercontent.com` does not work for a private
repository, so the commands below fetch the script through the GitHub CLI with your own login.

Before the first install:

1. Accept the collaborator invite on GitHub.
2. Install the [GitHub CLI](https://cli.github.com/) and sign in, then let git use the same login:
   ```sh
   gh auth login
   gh auth setup-git
   ```

The scripts check access before cloning. Without it, they stop and print these steps.

## Install

**macOS / Linux:**
```bash
gh api -H "Accept: application/vnd.github.raw" repos/Ashish-Kumar-Dash/9984_endterm_submission/contents/source/installer/install.sh | sh
```

**Windows (PowerShell):**
```powershell
gh api -H "Accept: application/vnd.github.raw" repos/Ashish-Kumar-Dash/9984_endterm_submission/contents/source/installer/install.ps1 | Out-String | iex
```

**Without the GitHub CLI:** clone the repository first (on Windows, Git Credential Manager opens a browser sign-in;
on macOS and Linux, use SSH or a personal access token), then run the script from the clone:
```bash
git clone https://github.com/Ashish-Kumar-Dash/9984_endterm_submission.git
sh 9984_endterm_submission/source/installer/install.sh                                         # macOS / Linux
powershell -ExecutionPolicy Bypass -File 9984_endterm_submission\source\installer\install.ps1   # Windows
```

The script still makes its own clone in `~/.heimdall/app`, using the same credentials.

## Options

| Variable | Default | Use |
|---|---|---|
| `HEIMDALL_REPO_URL` | `https://github.com/Ashish-Kumar-Dash/9984_endterm_submission.git` | Clone over SSH instead: `git@github.com:Ashish-Kumar-Dash/9984_endterm_submission.git` |
| `HEIMDALL_REPO_BRANCH` | `main` | Install another branch |

Running the installer again updates `~/.heimdall/app` to the latest commit of the branch, using the remote it was
first cloned from.

After installation, run `heimdall` from any terminal. In a clone of the repository, `pnpm heimdall` (run from
`source/`) starts the same CLI.
