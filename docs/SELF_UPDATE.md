# Self-Update Flow

PortOS checks upstream releases and updates from the configured origin. Forks keep their independent history and configuration.

## Manual and automatic updates

Use **Update Now** for a newer release, **Reconcile Now** for an out-of-sync installation, or the managed app's **Update app** action to refresh after advancing its checkout. Terminal entry points are `bash update.sh`, `./update.ps1` and `npm run update`.

Manual updates close intake and recheck executing work under the hold, then follow the same order as automatic updates. If current work would be interrupted, the UI or terminal requests explicit consent. For a noninteractive run, `--interrupt` supplies that consent, and that update stops PortOS before it touches the checkout. Interrupted work retains failure or recovery evidence, and queued durable jobs stay queued. An active database maintenance operation, live installer, surviving runtime or unsafe checkout can still block the update. An existing Git rebase or patch marker blocks the update before PM2 is stopped. A lone `REBASE_HEAD` marker also blocks the update without changing Git state; investigate it rather than assuming a rebase is still active.

If an older UI cannot show the continuation, open the confirmation URL printed in the waiting step on the same instance and sign in. The URL is bound to its attempt and checkout. If the old server refuses to launch fresh scripts, **Dev Tools → Code → Command** (`/devtools/runner`) in the PortOS workspace can invoke `node scripts/manual-update-recovery.mjs --request`. That uses the normal path and retains interruption consent checks.

## What runs while PortOS is stopped

An update does everything that does not need a stopped server first. PortOS keeps answering while the update:

1. pulls the commit and its submodules, and checks the Node.js version
2. decides which workspaces keep their installed packages
3. checks the browser, terminal, certificate, ffmpeg, MuScriptor and slash-do setup
4. builds the client into a staging folder

A failure in any of these steps leaves the running server and the client it serves as they were, and the update reports the failure. The checkout can already be at the new commit, so run the update again after fixing the cause. The update also refuses to stop PortOS if the checkout moved while it was preparing.

PortOS is then stopped for the package installs, trusted native rebuilds, data and database setup, migrations and publishing the staged client. Migrations never run beside a live server, and the new client is never served by the old one. If a workspace needs a package install, the client build waits for it and also runs while PortOS is stopped.

The last line of each update gives the length of the stopped window: the time until PortOS was started again and the time until it answered. It is also in `data/update.log`.

## Which commit an update installs

| Update | Commit |
|--------|--------|
| **Update Now**, and automatic updates on the release channel | The commit the release tag names on origin |
| Automatic updates on the main channel | The newest commit on `origin/main` that CI passed |
| **Update app**, **Reconcile Now**, runtime refreshes and the terminal entry points | `origin/main` |

A release update replays local commits onto the tagged commit. If the checkout already contains that commit, it stays where it is and the update only rebuilds and restarts.

A release update follows `origin/main` when origin does not carry the tag, or when the checkout has commits published on `origin/main` that the release lacks. Both happen on forks: **Sync Fork & Update** copies the branch but not its tags. The update log and the **Pulling latest changes** step say so. In that case the update can include commits merged after the release, breaking ones included. To install the release itself, push its tag to the fork first. If origin cannot be reached to look up the tag, the update stops without moving the checkout.

### Automatic updates on the main channel

The scheduler asks GitHub for the newest successful push run of `ci.yml` on origin's default branch and installs that commit, not the branch tip. It reads with `gh`. When `gh` cannot answer (missing, signed out, blocked by a firewall, no right to read Actions), it reads from `api.github.com` without a token, which is enough for a public repository.

| Answer | What happens |
|--------|--------------|
| A commit on `origin/main` that the checkout lacks | Update to exactly that commit. Local commits are replayed onto it |
| A commit the checkout already contains | No update. The Update tab says how many newer commits wait for CI, and names the commit when CI failed. A pending repair of the installed code still runs, without pulling |
| No successful push run, no such workflow in a repository that can be read, or an origin that is not on GitHub (a fork without Actions) | Follow `origin/main`, because there is nothing to wait for |
| The call failed, the repository is not visible, or the commit is not on `origin/main` | No update. The Update tab says why and what to do. The scheduler tries again on its next check |

An agent task that runs in the PortOS checkout instead of its own worktree follows the same table when it pulls before it starts. It also stops at a major version or a commit that marks a breaking change, so such an upgrade is always one you start.

**Update app**, **Reconcile Now** and the terminal entry points are the way to take a fix before CI has finished. A fork that ran CI once and then turned Actions off keeps waiting on that last run; use them to update it, or delete the old `ci.yml` runs. A PortOS app record with its own update command cannot be held to one commit, so automatic main-channel updates refuse it while CI results exist.

## Releases, origin and forks

Release polling always reads upstream `atomantic/PortOS`. Use `server/lib/gitRemote.js` for upstream identity and local `remoteInfo` classification. The scripts update the local `main` branch from origin. A clean checkout can move to `main` without deleting another branch. The scripts refuse dirty checkouts and do not stash. Submodules advance to parent-pinned gitlinks only, preserving edits, untracked work and independently advanced commits.

The Update tab distinguishes **Sync Fork & Update**, **Sync Fork Only**, and **Update from Fork As-Is**. Server-side fork sync fast-forwards from upstream and returns `FORK_DIVERGED` on divergence. Never pass `--force`. Keep a customized fork's changes on a separate branch if using upstream fast-forward sync, then rebase that branch and rebuild dependencies and the client before restarting it. PM2 boots the checked-out code.

For other managed apps, **Sync fork & update app** also merges the fork's
synced branch into its configured runtime branch (`git config portos.runtimeBranch`)
when the branches differ. This runs on GitHub before pulling the checkout or
restarting the app. A conflict or blocked merge stops the update; reconcile
the branches on the fork, then retry. **Sync fork** alone does not merge into
the runtime branch. Both fork actions require confirmed GitHub push access.
Without it, **Update app from fork** only pulls the deployment branch and
companions; canonical upstream drift is informational.

## Every PortOS update goes through the detached launcher

The service entry points share `startPortosSelfUpdate()` and the detached launcher. Direct scripts and service launches enter `scripts/deferred-update.mjs` before touching git, logs or PM2. A waiting operation leaves admission open until it can take the maintenance hold atomically. A manual or peer maintenance hold superseding a waiting update cancels that update without releasing the new owner. A retry can replace only an older waiting supervisor that has no worker or hold.

The supervisor survives server restart and records ordered `STEP:` progress and terminal status. POSIX settlement also proves process-group completion. Windows uses a detached console-less supervisor and requires operation-specific terminal evidence. A console close or forced kill can leave a hold pending. A missing process or timeout alone cannot settle ownership. With the API offline, `node scripts/deferred-update.mjs --recover` reconciles update ownership. For workflow publication and inactive-reservation recovery, see [Storage](STORAGE.md#workflow-maintenance-journal).

The managed app receives launch acceptance while the supervisor is still running. Its UI follows the progress and restart watcher. A raw socket disconnect and a successful spawn are insufficient to establish a restart. `/api/system/health` reports the version the running process booted with, so a finished pull does not read as one either.

## Post-update health verification

Routine updates leave an existing `portos-browser` process alone, including one you deliberately stopped. The updater can start it if it has never been registered. Updating the PM2 daemon itself (for example, after a PM2 or Node upgrade or an explicit PM2 privacy repair) can restart the browser and other PM2 apps. To load browser process changes separately, restart `portos-browser` when no one needs the session.

The updater verifies `/api/system/health` after starting the production PM2 apps, beginning with the loopback HTTP mirror when available. If the probe cannot confirm healthy startup, it attempts the production restart recovery and probes again. A remaining failure exits nonzero and records diagnostic guidance in `data/update.log`. A trigger tag, an old marker or a launch that never emitted progress cannot prove success.

## Automatic updates (unattended, idle-gated)

The opt-in Update tab setting selects release or main. The scheduler uses the corresponding manual implementation and dispatches only when cooldown, update availability, checkout readiness and system idleness all pass. It never installs a breaking upgrade: on the release channel it stops at a newer major version, and on the main channel at a major version or a commit marked `!:` or `BREAKING CHANGE:` among those up to the commit it would install ([versioning](VERSIONING.md#what-counts-as-breaking)). Such an upgrade can retire a feature and delete its data, so the panel reports it and waits for the user to read the release notes and update by hand. An unreadable version or commit range stops it too. The default cooldown is six hours. On the main channel, if the checkout already advanced while PortOS was running, the scheduler can reconcile that exact local revision during cooldown. It still waits for a clean, idle installation and runs dependency checks, migrations, the client build, and health verification without pulling another commit. It records launch before restart and persists the latest skip reason for the panel.

Running renders and jobs, a Film batch also between two of its shots, LLM and pipeline runs, CoS agents, a Persistent Mind turn, app operations, a backup and unresolved ownership can block the idle gate. Queued renders, tasks and messages do not hold back an update: they stay queued and continue after the restart. The one exception is a queued message with images ([below](#image-bearing-persistent-mind-work-must-drain-before-source-transitions)). Unreadable activity is not proof of idleness. Readiness can switch a clean branch back to the default, restore approved generated lockfile drift, or repair a clean stale submodule ancestor to the pinned revision. Local commits, staged gitlinks, conflicts and untrusted state remain protected. The optional agent escalation waits until the blocked checkout has stopped changing for 30 minutes (head, branch, file contents and submodules), so a person or interactive session still editing it is left alone. It is deduplicated and off when the operator disables it.

## Node.js runtime and dependencies

The Update tab reports the running Node version and supported alternatives, plus the shipped, daemon and global PM2 versions. An authorized Node switch requires idle state, pins the selected interpreter in `PORTOS_NODE_INTERPRETER` and uses the normal detached refresh path. If the update fails before its install step finishes, the previous pin and the macOS pm2 LaunchAgent are restored: by the running server, or by the update script when PortOS is already stopped. An update that takes over a waiting Node switch restores them the same way if it fails. When another process takes it over, such as `manual-update-recovery.mjs` in the Command Runner, or PortOS after a restart, the switch is undone first and the update runs on the previous Node. A later failure keeps the new pin, because the native addons then match it. The PM2 sync action aligns an older daemon or global CLI to the shipped version.

The server workspace supplies PM2 for startup, updates and the root `pm2:*` commands. During the first update from an older release, the updater can create a compatibility link at the previous CLI location so it can complete the restart with the server copy.

Workspace dependencies can be reused when the install receipt, manifests, lockfile, project npm configuration and installed packages agree, also when the update reuses the checked-out commit and has no earlier commit to compare. A changed lockfile, manifest or npm configuration, a pending dependency repair, a forced clean install, a damaged tree or a missing receipt still causes an install. Trusted native rebuilds, client build, restart and verification still run. A primary-install update is separate from dependency linking in a CoS worktree.

## Image-bearing Persistent Mind work must drain before source transitions

The update preflight and the detached script both refuse while a queued message or active turn carries image references. Drain the work, verify preflight, take a normal backup, then retry. When a stopped provider prevents draining, back up `data/cos/state.json` and `data/screenshots/` before explicitly passing `acknowledgePersistentMindImageBackup: true` or `PORTOS_UPDATE_IMAGE_BACKUP_ACKNOWLEDGED=1` for a direct launch. Unreadable persisted state still blocks the transition. Rolling back manually with live image references is unsupported.

## Verifying a change to the updater itself

Use a disposable install with its own service ports, DB and PM2 state. Record the starting commit, runtime versions, healthy endpoint, PM2 state and a restorable snapshot. First run the old updater into the candidate, then run the installed candidate into a content-identical descendant. Verify ordered progress, exact checkout, completion evidence and live health after each. Retain the logs and restore the disposable snapshot on failure.
