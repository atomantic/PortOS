# Containment profiles

PortOS contains generated code, dependency lifecycle scripts and Autofixer
verification. Profiles refuse when the required boundary is unavailable.

| Work | Boundary |
| --- | --- |
| Code Animation | Single-process Seatbelt on macOS or bubblewrap and seccomp on Linux |
| Autofixer verification on Linux | Bubblewrap, PID namespace and seccomp with network and Unix-domain sockets denied |
| [SuperCollider](SUPERCOLLIDER.md) | PortOS-built Docker image with no network |
| Dependency validation, [sandboxed apps](#sandboxed-managed-apps), `contained-run` and Autofixer Docker verification | Local Linux Docker engine with a pinned Node image and phased network policy |
| Coding trials | Seatbelt for native macOS harnesses, with a loopback inference relay. Disposable Docker validate runs score patches without network access. |

Autofixer uses Docker when bubblewrap is unavailable. macOS requires Docker
for Autofixer verification and promotion. See the
[Docker containment decision](decisions/2026-10-21-docker-containment.md).

## Enable and diagnose Docker containment

Docker containment turns on by itself while a managed app
[runs its installs and tests in Docker](#sandboxed-managed-apps). You can
also turn it on or off under **Settings → Features → Docker containment**,
and an explicit choice there wins. Enabling verifies the engine. Disabling
cancels runs and removes PortOS-owned containers, networks and volumes.

A contained run starts Docker when it is installed but stopped, and pulls
the image it needs. On macOS PortOS opens Docker Desktop, OrbStack or
Rancher Desktop, or starts Colima. On Linux it starts the system service as root or with
passwordless sudo.

When Docker is missing, PortOS installs it: at the first contained run, when
you set an app to Docker, when you turn the feature on, or from **Settings →
Software**. On macOS it uses Homebrew's `colima` and `docker` and starts a
virtual machine named `portos` that shares your home folder and the system
temp folder. A worktree elsewhere, such as an external disk, needs Docker
Desktop or a folder added to that machine. On Linux it uses the
distribution's package as root or with passwordless sudo. That adds your
account to the `docker` group, which takes effect after a restart.

Turning the feature off, or moving the last app off Docker, removes what
PortOS installed. It stays while the engine holds anything that did not come
from contained runs, such as the SuperCollider image. A Docker you installed
yourself is never removed.

The shared engine resolver finds Docker in PATH and standard Desktop
locations. It tries Desktop's `desktop-linux` context, the active context,
then default. An explicit `DOCKER_HOST` becomes the only candidate. Only
local Unix sockets and named pipes qualify. A remote endpoint could send a
worktree to another machine and is refused. Use a local engine in Linux
container mode on macOS or Linux.

The feature card reports missing, stopped, unsupported or remote engines.
**Pull image** fetches one ahead of a run. The app selects a digest-pinned
Node 22, 24 or 26 image from repository declarations (24 by default).
Open **Containment settings** on the feature card to set resource limits,
allow extra DNS hostnames during install, or configure digest-pinned
images for additional Node majors. Leave a limit blank to use its default.
Save the settings before pulling a newly configured image. These settings
apply only to this PortOS installation.

## Sandboxed managed apps

Each managed app says where agents run its installs, tests and builds:
**Apps → the app → Edit → Workflow → Run installs and tests in**. The
default follows the contribution workflow: Docker for a shared repository
or a contribution to an upstream one, this machine for your own repository
and for PortOS itself. Any app can choose either. The tab names the repository's owner when no signed-in account of
yours owns it.

For an app set to Docker, each Chief of Staff agent launch:

- removes links from the agent's worktree to packages installed on the host
- points npm, pnpm and Yarn 1 at a script shell that refuses every package
  script, dependency lifecycle script and `npx` command inside the
  repository or another worktree of it, and turns off dependency build
  scripts in Yarn 2 and later
- turns git hooks off
- adds a prompt section that sends installs and checks through
  `contained-run` and forbids running repository code on the host
- gets Docker ready in the background

What this does not cover:

- The agent process itself. It runs on the host with your access, so this
  protects against a repository's scripts, not against an agent that
  ignores its prompt. Direct commands such as `node file.js` or `bun run`
  and Yarn 2 package scripts rely on the prompt.
- Running the app. Its start, build and update commands run on the host.
- Repositories that need more than Node. The agent finishes the change and
  names the checks it could not run in the pull request.
- Windows hosts, which have no contained runs yet. Agents skip the checks.

## Run a step

```bash
node scripts/contained-run.js --phase install -- npm ci
node scripts/contained-run.js --phase validate -- "npm run lint && npm test"
node scripts/contained-run.js --phase install --apply-patch -- npm install --package-lock-only
```

Run from the intended worktree. The command uses PortOS host-control
credentials and exits with the step status, 2 for refusal or 124 on timeout.
The dependency-update task reports any validation it performs outside this
profile.

The container copies a read-only source mount into a private work volume.
Install can reach public registry HTTPS hosts through a per-run proxy.
Hostnames allowed by project npm configuration and operator settings can
extend that list, while private addresses and host credentials stay out.
Validate runs with no network and a read-only npm cache. A non-root user,
read-only root, limits and private HOME and temp directories bound both
phases. Host credentials, the Docker socket and sensitive host mounts
are excluded. The profile shares the engine's kernel.

Steps are serialized per worktree. Default limits are 20 minutes for
install and 30 for validate. Timeout and cancellation remove the container
and work volume. A maintenance sweep removes abandoned resources. Treat
the exported patch as untrusted. Applying requires `--apply-patch` and
only lockfile hunks qualify.

## Verification

The live suite exercises a local Docker engine and is required on relevant
Linux CI changes. Use it on macOS with Docker Desktop for platform evidence.

```bash
cd server && PORTOS_DOCKER_CONTAINMENT_LIVE=1 npx --no-install vitest run --configLoader native services/dockerContainment.live.test.js
```
