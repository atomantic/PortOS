# PortOS Setup Guide

Git 2.43 or newer is required for merge validation, detached-checkout retirement and branch-presence checks (`git show-ref --exists`).
The capability check requires both `git merge-tree --write-tree` and `--merge-base`
([Git 2.40 documentation](https://github.com/git/git/blob/v2.40.0/Documentation/git-merge-tree.txt)).
Run `node scripts/checkGitVersion.js` before setup or contribution work; setup and
`npm run doctor` also check it. Upgrade Git (Git for Windows on Windows), ensure
that the running process resolves the upgraded executable first on PATH, and
restart that process if its PATH changed. Unsupported Git fails closed before
merged-tree cloning; structural guards and retirement proofs are never skipped.

PortOS can automate local installation, certificate provisioning, and launch URLs, but two account-level decisions stay with you: joining a Tailscale tailnet and choosing which AI provider may run work. The CLI and **Settings → Setup** show the same ordered readiness checks so a missing prerequisite is visible instead of becoming a broken URL later.

## First install

```bash
git clone --recurse-submodules https://github.com/atomantic/PortOS.git
cd PortOS
```

### Choose the database before setup

Setup provisions only the selected backend; it does not detect and choose between
Docker and native PostgreSQL.

- **Docker (default):** install and start Docker with Compose available before
  running setup. With no `PGMODE` configured, PortOS uses Docker on port `5561`.
- **Fresh native install:** create or edit `.env` in the repository root and set
  `PGMODE=native`, preserving other settings. The default endpoint is
  `localhost:5432`; set `PGHOST` and `PGPORT` there if needed. Setup checks that
  endpoint and, if it is not ready, invokes the native bootstrap in
  `scripts/db.sh setup-native` (Homebrew provisioning).

A nonempty exported `PGMODE` overrides `.env`; an empty one counts as unset. Setup and PM2 (`ecosystem.config.cjs`) share this precedence; unset a conflicting shell value before
setup. If Docker is selected but unavailable, setup fails even if native
PostgreSQL is healthy. It leaves the selection unchanged so a missing Docker
daemon cannot silently redirect an existing install to another database.

**Existing installs:** retain the backend holding your records. Editing `PGMODE`
or rerunning setup does not migrate them. Use the coordinated cutover in
**Settings → Database** to move between backends; see
[Moving between Docker and native](./STORAGE.md#moving-between-docker-and-native).
For endpoint overrides and readiness checks, see
[Storage setup](./STORAGE.md#setup-path-npm-run-setupdb).

### Run the installer

```bash
./setup.sh                 # macOS / Linux guided installer
# or: .\setup.ps1         # Windows PowerShell
```

`npm run setup` is the non-wrapper equivalent. `setup.sh` and `setup.ps1` only add their own prompts (Ghostty, and in `setup.sh` the Tailscale CLI fix and starting PortOS) around `node scripts/setup.js`, so all three paths run the same steps: they install dependencies, ffmpeg and the pinned slash-do commands (the last two are fail-soft), provision PostgreSQL, prepare runtime data and the managed browser, ask about a local LLM when an interactive terminal is available, safely attempt Tailscale certificate provisioning, and print the remaining setup walkthrough.

On macOS, setup also adds fixed-path Time Machine exclusions for regenerable caches, agent worktrees, cloned repos, training runs, model weights, runtimes, dependencies, and scratch directories. Creative media, deployed LoRAs, personal records, and checkout recovery archives stay eligible for backup. This uses `sudo tmutil addexclusion -p` (macOS also requires Full Disk Access for the invoking terminal); if sudo is declined or unavailable, setup warns and continues, retrying on the next setup (or `node scripts/setup-timemachine.js`). Set `PORTOS_SKIP_TIMEMACHINE_EXCLUDE=1` to opt out. Existing user exclusions are never removed; an already-excluded creative directory must be restored to backup by the operator.

For a quick check on a running Mac, open **Dev Tools → System Resources → Storage → Time Machine exclusions**. The panel checks existing caches and dependencies. Select the folders to exclude, then confirm. These exclusions follow the folder rather than its path and do not require sudo; check again if an app recreates the folder. Whole harness homes, transcripts, configuration, and worktrees are not offered here. If macOS refuses the change, use [Time Machine → Options](https://support.apple.com/guide/mac-help/-mh15622/mac) on the host Mac.

## Network setup

The network sequence is:

1. Install [Tailscale](https://tailscale.com/download) on the PortOS host.
2. Open Tailscale and sign the host into your tailnet.
3. Enable MagicDNS and **HTTPS Certificates** in the [Tailscale DNS admin](https://login.tailscale.com/admin/dns).
4. Let PortOS run `tailscale cert` with `npm run setup:cert`.
5. Restart PortOS and open the exact URL printed by setup: `https://<machine>.<tailnet>.ts.net:5555`.

The installer performs step 4 automatically whenever the preceding account settings are ready. If an account setting is missing, it exits successfully with the exact next action; it never waits for a hidden prompt and never substitutes an untrusted self-signed certificate unless you explicitly pass `--self-signed`.

## URLs and ports

- `:5555` is always the user-facing PortOS port. It serves HTTP before a certificate exists and HTTPS after the trusted certificate is active.
- `http://localhost:5553` is a host-only HTTP mirror when HTTPS is active. It exists for local scripts and does not work from another device.
- `:5554` is only the Vite development UI.

Run `npm run setup:guide` at any time to print the current walkthrough and correct URL. Add `-- --summary` for one line or `-- --json` for automation. PortOS's managed browser also opens the trusted MagicDNS URL when one is provisioned rather than defaulting to localhost.

## Instance password

Authentication is optional and off by default. Set a strong, unique password in
**Settings → Security** to protect the instance API and data. **First-time setup
requires a browser on the PortOS host using a loopback URL**: use
`http://localhost:5555` without HTTPS, the local mirror
`http://localhost:5553` with HTTPS, or `http://localhost:5554` for the local Vite UI.
A LAN/tailnet URL or a remote browser relayed through Vite cannot set the first
password; the Security page displays the host-control refusal.

Once configured, sign in from your other devices over the private network.
Changing the password requires both an operator session and the current
password, and signs out existing sessions. Peer credentials cannot change it.

## Choose an AI provider

Initial setup is complete once at least one enabled provider is actually runnable. Choose one path under **Models → Providers**:

- **Subscription CLI:** install and authenticate a supported CLI such as Claude Code, Codex, or Antigravity. This is the recommended cost model for sustained autonomous work.
- **API provider:** add a key for the paid provider you intend to use. PortOS never enables a paid provider automatically.
- **Local/private:** install Ollama or LM Studio under **Models → Runtimes** and download a compatible model under **Models → Model Library**.

The Setup page checks binaries, credentials, local runtimes, and models without making an LLM request. PortOS never performs cold-bootstrap model calls.

## Setup guidance in the app

After PortOS starts:

- The global setup banner names the next missing essential and links to **Settings → Setup**. “Later” hides only the current state for the browser session.
- **Settings → Setup** keeps the complete network walkthrough and AI-provider choice above optional capability health.
- The Dashboard's **Network Exposure** widget shows the next network action.
- **Dev Tools → Instances** exposes the same full network guide alongside peer MagicDNS suggestions.

Certificate provisioning and the PortOS restart are one-click actions in the UI once MagicDNS and the Tailscale admin certificate toggle are ready.

## Start on boot

Once PortOS is running via `npm start` (or `npm run pm2:start`), register the PM2 startup hook and save the active process list so PortOS restarts automatically after a reboot:

```bash
npm run pm2:startup
npm run pm2:save
```

Follow any `sudo` command printed by `pm2:startup` to register the OS service. See [PM2 process management](./PM2.md) for process lifecycle commands.

### Keep the boot daemon from calling pm2.io

PM2's daemon asks `version.pm2.io` for a newer release every day, without verifying TLS. PortOS turns that off by setting `PM2_DISABLE_VERSION_CHECK` and `PM2_DISCRETE_MODE` wherever it starts PM2, but the boot service PM2 generates carries only `PATH` and `PM2_HOME`.

`npm run pm2:startup` adds both variables when that service file already exists and is writable. Otherwise it prints the line to add. After running the `sudo` command, either add the line yourself or let PortOS do it:

```bash
sudo env PATH=$PATH node scripts/pm2-cli.js boot-env -u "$(whoami)" --hp "$HOME"
```

For reference, the line goes in one of these places:

- **macOS** (`~/Library/LaunchAgents/pm2.<user>.plist`), inside the `<dict>` under `<key>EnvironmentVariables</key>`:
  `<key>PM2_DISABLE_VERSION_CHECK</key><string>true</string><key>PM2_DISCRETE_MODE</key><string>true</string>`
- **Linux** (`/etc/systemd/system/pm2-<user>.service`), under `[Service]`:
  `Environment=PM2_DISABLE_VERSION_CHECK=true PM2_DISCRETE_MODE=true`
  Then run `sudo systemctl daemon-reload` so systemd reads the edited unit.

Run it again after any later `pm2 startup`, which rewrites the file. **Settings → Software → PM2 boot privacy** checks the default boot service and can fill missing settings in a writable file without restarting PM2. For a protected file, it shows the exact edit.

The running daemon keeps its environment until it restarts. In **Settings → Software**, the pm2 row shows whether the daemon has both settings and offers **Apply privacy settings and restart** when one is missing. This restarts every app the daemon manages, including apps outside PortOS. PortOS preserves explicit values and verifies both settings after the restart. A regular PortOS update uses its existing PM2 refresh checks.

## Updates and recovery

`update.sh`, `update.ps1`, and the in-app updater retry the safe certificate provisioning step on every update, report the current network prerequisite in update progress, and print the full walkthrough afterward. An update does not fail merely because Tailscale is absent or an account toggle still needs you.

Updates check the target revision's Node.js requirement before pulling it or installing dependencies. Automatic updates perform this check before stopping apps; manual updates stop apps first and attempt to restart them if the check refuses. A second check after pulling attempts to roll back to the pre-pull revision on refusal. Read the reported checkout and restart status rather than assuming PortOS stayed running. Upgrade Node.js to the range reported by the failed check, then re-run the update; the unchanged or rolled-back checkout's `.nvmrc` may still name the older runtime. If rollback or restart fails, follow the recovery instructions in the update log before restarting.

Useful checks:

```bash
npm run setup:guide       # ordered network + provider walkthrough
npm run setup:cert        # retry trusted Tailscale certificate provisioning
npm run doctor            # read-only report of all install prerequisites
npm run pm2:restart       # activate a newly provisioned certificate
```

For HTTPS without Tailscale, `npm run setup:cert -- --self-signed` remains an explicit fallback. Browsers will warn because that certificate is not publicly trusted, and a stable MagicDNS URL is still preferable for remote use.

## Grok Bot box / CPU-only Persistent Mind

On a **CPU-only ~16 GB** host (for example a Grok Bot box with no GPU), prefer a
**free local Persistent Mind** on Ollama + `qwen2.5:7b-instruct`, and keep
**Cursor Agent / OpenCode Zen** for coding. PortOS offers that setup on
**Models → Providers**, **Models → Model Library**, and **Chief of Staff → Mind**. See
[features/grok-box-local-mind.md](./features/grok-box-local-mind.md).


## Getting started recipes

Open **Settings → Setup** or search for **Getting started** in the command palette. The guide checks the current machine. Local-only networking is a valid choice. A fresh dashboard offers a welcome once. An upgraded dashboard quietly offers unresolved recipe revisions. **Later** parks the current revision. **Not interested** persists until you reopen the recipe in Setup. Closing the guide leaves decisions alone.

**Configured** describes an enabled preset that targets a supported local endpoint and model. A configured runtime can be stopped. **Verify preset** reads the loopback model listing and checks the selected harness and exact model. Starting a runtime or downloading a model requires a separate action.

**Beyond the core recipes**, Setup groups the remaining options by goal: Voice, Creative, Knowledge, Operations and Explore. Only **Connect an AI provider** and **Run AI locally** take part in dashboard welcome and update prompts. The other recipes appear in Setup only. Explore integrations (Calendar, Messages, GitHub and Chief of Staff, MortalLoom, POST) appear after you pick a related interest or search. **Skip <category>** records **Not interested** for every card in the category. It never turns off something already configured. Reopen the category or any single card later. Built-in tools with no setup gate (Brain capture, Notes, POST) show **Ready to try** and are never incomplete.

Each card reads an existing status path and never installs, downloads, loads a model or starts a runtime:

| Recipe | Status source | Ready means |
| --- | --- | --- |
| Voice Call | `GET /api/voice/status` | Voice is on, the selected speech recognition and voice are usable and the voice LLM answers. **Enabled** alone is not ready. Browser speech recognition may need a network connection. |
| Animated avatar | `GET /api/voice/avatar/status` | AvatarForcing is installed and current. Declining it leaves Voice Call alone. |
| Realtime speech | `GET /api/voice/realtime/status` | Sophon is installed and realtime calls are on. |
| Local image generation | The Image Gen runtime diagnosis plus the selected model's weight status | The selected runtime is healthy and its weights are downloaded and intact. An older runtime is **Repair** even when the weights exist. A configured hosted provider counts as set up without a probe. |
| Local video generation | The selected model's hardware fit, its runtime status and its artifact status | The same rules as image, per the selected video model. |
| Local embeddings | `resolveEmbeddingSource()` | A selected embedding provider. Capture and keyword search work without one. |
| Persistent Mind | The local Persistent Mind checklist | The free local Mind profile is ready on a CPU-only host. |
| Recovery plan | The backup state and settings, not snapshot history | PortOS snapshots verified by a successful run, or an external backup you recorded. Recorded coverage is shown as reported, not verified. |
| Connect another PortOS | The trusted peer list | At least one peer. Pairing never enables sharing, client access or GPU hosting. |

Voice Call opens the same guided setup as **Settings → Voice**. Media cards, the avatar, realtime speech, federation and the Explore integrations link to their existing setup screens. Those screens own installs, progress and cancel.

| Host | Voice Call | Avatar, realtime speech | Local image and video | Recovery plan |
| --- | --- | --- | --- | --- |
| macOS, Apple Silicon | Piper or browser speech | Avatar: macOS 26 or later. Realtime: macOS 14 or later with enough memory | Models whose hardware checks pass | PortOS snapshots, plus Time Machine or another tool you record |
| macOS, Intel | Piper or browser speech | Unavailable | Only models whose checks pass; most local models are unavailable | Same as Apple Silicon |
| Windows with CUDA | Piper or browser speech | Unavailable | CUDA runtimes whose VRAM and compute checks pass | PortOS snapshots, or another tool you record |
| Windows without CUDA | Piper or browser speech | Unavailable | Unavailable, or a configured hosted provider | Same as Windows with CUDA |
| Linux | Piper or browser speech | Unavailable | Only models and runtimes whose hardware checks pass | Same as Windows |

Unknown hardware reads **Check unavailable** and is never offered setup.

Add recipes in `server/lib/setupRecipes.js` with a stable ID, presentation revision, group, requirements, settings route, actions and a read-only detector. Return `check_unavailable` for missing observations, and `unavailable` for unsupported hardware. A detector may return `{ state, detail }` to explain the state. Put its read-only reader in `server/services/setupRecipeObservations.js`. Set `proactive` only for a recipe that belongs in dashboard prompts, and `explore` for an integration that waits for an interest or search. Keep cheap core diagnostics and optional observations separate. Use existing installers for actions. Raise the revision for an actionable change worth presenting again. Machine-local settings retain only decisions, presented revisions and the external backup you record. A verified updater hint is advisory and never starts a setup action.
