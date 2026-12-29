# Dependency Audit (DEPS.md)

Living reference of every third-party dependency in PortOS, why it's kept, and what the current verdict is. Updated by `/do:depfree` runs.

The documentation integrity check requires a row for every dependency under the workspace and dependency group that declares it. Remove the row when its declaration is removed. Run the check with `npm test --prefix server -- test/guards/repo.guard.test.js`.

## Audit Methodology

Each dependency is classified into one of three tiers:

- **Tier 1 (ACCEPTABLE)** — large, widely-audited, foundational libraries. Kept without question.
- **Tier 2 (SUSPECT)** — smaller libraries that may be replaceable. Audited for actual usage.
- **Tier 3 (REMOVABLE)** — clear candidates for owned-code replacement.

Before removing a Tier 3 candidate, run a transitive-dep check (`npm ls <pkg>`). If a kept package already pulls the same major version, the candidate is downgraded to **KEEP (transitive)** — direct removal saves no supply chain attack surface.

## Quick Reference Table

| Package | Tier | Verdict | Where Used | Notes |
|---------|------|---------|------------|-------|
| **Server dependencies** | | | | |
| `@babel/parser` | 1 | KEEP | JavaScript parsing for server features and developer tools | Parses source without executing it, including for the complexity report and prompt-stage call-site generator |
| `node-pty` | 1 | KEEP | shell/terminal services | Native PTY binding (N-API) |
| `pg` | 1 | KEEP | Postgres access | Official `pg` driver |
| `playwright-core` | 1 | KEEP | Under `server/services/`: `musicVideo/publish/browser.js` (its `connectPortosBrowser` serves `musicVideo/publish/index.js` and the platform adapters behind it: YouTube, Facebook, LinkedIn, X, TikTok, Reddit, Substack, DistroKid, Instagram, Stacker News, Suno and cross-link edits), `musicVideo/autonomous/autonomousSuno.js`, `musicVideo/festivalVariants.js`, `musicVideo/makingOfXDraft.js`, `videoGen/geminiWebDriver.js` and `fableLoom/falVideoAutomation.js` | Drives the PortOS-managed browser over CDP (`chromium.connectOverCDP`). `-core` rather than the full `playwright` package deliberately: the browser is provisioned separately by `npm run setup:browser`, so the bundled browser download would be dead weight |
| `pm2` | 1 | KEEP | app lifecycle and top-level scripts | Process manager. The server workspace owns the shared CLI and API installation |
| `sharp` | 1 | KEEP | image processing | Native, widely-audited |
| `three` | 1 | KEEP | code film rendering | Supplies the Three.js runtime for generated film pages |
| `ws` | 1 | KEEP | remote desktop + browser WebSockets | Foundational WebSocket transport; also the server and Node-client transport of the owned realtime module (`server/lib/realtime/`) |
| **Server devDependencies** | | | | |
| `vitest` | 1 | KEEP | test runner | |
| **Client dependencies** | | | | |
| `@xterm/xterm` | 1 | KEEP | browser terminal | |
| `react` | 1 | KEEP | UI | |
| `react-dom` | 1 | KEEP | UI | |
| `three` | 1 | KEEP | 3D | |
| **Client devDependencies** | | | | |
| `@biomejs/biome` | 1 | KEEP | linting across the repo | Client owns the single installation used for local and CI linting |
| `@tailwindcss/postcss` | 1 | KEEP | styling | |
| `tailwindcss` | 1 | KEEP | styling | |
| `vite` | 1 | KEEP | build | |
| `vitest` | 1 | KEEP | client test runner | happy-dom environment |
| `happy-dom` | 1 | KEEP | test DOM | Lightweight DOM environment for Vitest |
| `@testing-library/jest-dom` | 1 | KEEP | test matchers | |
| `@testing-library/react` | 1 | KEEP | component tests | |
| `@testing-library/user-event` | 1 | KEEP | interaction tests | |
| `playwright-core` | 1 | KEEP | browser test tooling | Drives the separately provisioned browser for client verification |
| **Browser dependencies** | | | | |
| _(none)_ | — | — | `browser/server.js` | Zero dependencies — Node built-ins only, plus in-repo imports from `server/lib/` and `scripts/lib/`. No Dependabot entry, and its lockfile is gitignored |

## Optional feature runtimes

PortOS installs and removes software itself. Never show a command for the user to copy
into a terminal: run it as a background job with streamed output, and say plainly what
blocks an install PortOS cannot finish unattended (such as a sudo password). Turning a
feature on installs its runtime; turning it off removes what PortOS installed for it, and
never anything it did not install. Character rigging is the reference: its toggle runs
`scripts/ml/setup-rigging.py` (installing Conda with Homebrew first on a Mac without it)
and removes the private prefix that script created.

Do not install a dependency with the base system when it serves only a feature that can be
disabled. Download it at the first enabled operation that needs it (or an explicit setup
action), not during base install, boot of a disabled feature, status checks, or updates on
installs that do not use the feature. Apply this to npm packages, operating-system tools,
container images, Python environments and models. A shared runtime used by core features
does not become optional just because one of its consumers has a toggle.

For npm runtimes, ship a feature-specific manifest and immutable lock in `server/runtimes/`.
Include the workspace in dependency-advisory coverage. Use the shared installer, which
accepts only integrity-pinned registry artifacts, blocks lifecycle scripts, and publishes
completed installs atomically into a private versioned cache excluded from backups.
Honor existing data, authorization and transport boundaries. Show a setup error when a
supported binary or runtime is unavailable rather than compiling or installing something
else silently. Test disabled/unauthorized activation as well as first use and repeat use.

Telegram and WhatsApp provision their SDK when pairing or reconnecting a saved enabled
account. Signal Desktop capture loads its published SQLCipher prebuild only when reading
a valid local snapshot; sync that is disabled or missing its database does not install it.
The PortDeck viewer loads noVNC after verifying a live session token; direct requests
for static viewer assets cannot install it. The Vivix live avatar player loads the TRTC
Web SDK only when a live avatar session has started. Existing sessions and snapshots are unchanged.

| Package | Tier | Verdict | Where Used | Notes |
|---------|------|---------|------------|-------|
| `@fuman/node` | 2 | KEEP | `server/services/messageBridges/telegramRuntime.js` — TCP connections for the Telegram bridge | MIT, by the mtcute author; supplies the socket type `@mtcute/core`'s transport layer reads. No install scripts |
| `@mtcute/core` | 2 | KEEP | `server/services/messageBridges/telegram.js` — the Telegram user login, sync and send behind Messages chat accounts (#22244) | MIT MTProto 2.0 client. Owning MTProto (auth-key exchange, TL schema, updates) would be a project of its own. `@mtcute/node` is skipped on purpose: it adds a native SQLite driver PortOS does not need, because the session is an exported string in PortOS's encrypted store. Crypto, transport and platform are owned in `telegramRuntime.js` (AES-IGE on `node:crypto`, so no WebAssembly). Pure JavaScript, no install scripts |
| `@whiskeysockets/baileys` | 2 | KEEP | `server/services/messageBridges/whatsapp.js` links and receives from WhatsApp devices (#22248) | Exact pin for the WhatsApp Web protocol and Signal key handling. PortOS owns the encrypted auth store. |
| `@google/stitch` | 2 | KEEP | `server/services/portosMetrics/stitchReporting.js`, `server/services/stitchBrowser/cli.js` — optional aggregate reporting and read-only verified browser loop metadata | Apache-2.0 CLI from Google Labs, run as a child process only when the off-by-default `stitch-loop` instance feature is authorized for reporting or browser loop checks. Its only dependency is `zod`; no install scripts |
| `@novnc/novnc` | 1 | KEEP | PortDeck remote desktop viewer | Mature RFB/VNC protocol implementation; replacing it would require owning multiple security types and framebuffer encodings |
| `trtc-sdk-v5` | 2 | KEEP | Vivix live avatar player (`server/runtimes/vivix-live`) | ISC. Vivix streams its live avatar over Tencent RTC; the player is a self-contained browser script served only to an authorized client that has an open session |
| `better-sqlite3-multiple-ciphers` | 2 | KEEP | `server/services/signalSnapshot.js` — read-only SQLCipher snapshot of the local Signal Desktop database | MIT build of better-sqlite3 with SQLCipher 4 compatibility. Ships prebuilds and sets `gypfile` false, so install does not compile it. `node:sqlite` cannot open SQLCipher, and a main-file copy misses committed WAL frames. A missing prebuild fails that sync closed |

## Runtime-loaded third-party code

No manifest lists the code in this section, so Dependabot never sees it and dependency reviews have to read it here.

### Strudel and Tone.js

These bundles are fetched from cdn.jsdelivr.net at runtime. Their constants live in [`strudelFrame.js`](../client/src/components/music/strudelFrame.js), which plays the generated code for the Music Designer's "Code" engine.

| Bundle | License | Version constant | Integrity constant |
|--------|---------|------------------|--------------------|
| `@strudel/web` | AGPL-3.0 | `STRUDEL_VERSION` = `1.3.0` | `STRUDEL_BUNDLE_INTEGRITY` (sha384) |
| `tone` | MIT | `TONE_VERSION` = `15.5.42` | `TONE_BUNDLE_INTEGRITY` (sha384) |

- **Boundary:** each bundle loads only inside an `<iframe sandbox="allow-scripts">` without `allow-same-origin`, so the frame has an opaque origin with no PortOS cookies, storage or DOM. The frame's CSP starts from `default-src 'none'`, sets `connect-src 'none'`, `form-action 'none'` and `base-uri 'none'`, and allows as its only remote script that language's pinned bundle URL, checked against its SRI hash. Inline script, `eval` and `data:` scripts are allowed because the generated code and Strudel's AudioWorklet modules need them.
- **Why fetched rather than vendored:** Strudel is AGPL-3.0, so it stays out of this repository. Tone.js uses the same path for one consistent, auditable route.
- **Upgrading:** change the version constant and its SRI hash together.

### Callable Tiny lip sync

A user's explicit install downloads these two archives from registry.npmjs.org. PortOS extracts only the allowlisted files and runs no npm lifecycle scripts.

| Package | License | Version | Archive pin | File pins |
|---------|---------|---------|-------------|-----------|
| `callable-lipsync` | Apache-2.0 | `0.9.0` | `ARCHIVES['callable-npm']` (size and SHA-256) | `CALLABLE_ASSETS` |
| `onnxruntime-web` | MIT | `1.31.1` | `ARCHIVES['ort-npm']` (size and SHA-256) | `CALLABLE_ASSETS` |

`ARCHIVES` is in [`callableRuntime.js`](../server/services/voice/callableRuntime.js) and `CALLABLE_ASSETS` in [`callableAssets.js`](../server/lib/voice/callableAssets.js).

- **Boundary:** the code runs only in a dedicated network-denied worker inside an opaque-origin sandboxed iframe. See [voice](./features/voice.md).
- **Upgrading:** change the archive and file pins together, along with the versions in the install directory name and `CALLABLE_VERSION`. A new model or runtime pin must repeat the browser isolation proof recorded in `callableAssets.js`.

The Signal bridge installs upstream [signal-cli](https://github.com/AsamK/signal-cli) (GPL-3.0) as an unmodified runtime. [Its installer](../server/services/messageBridges/signalDaemon.js) pins the release and SHA-256 together. Java-backed hosts use a user-private Unix socket; the Java-free option uses the native Linux build in a local Docker container with private subprocess pipes.

## Override Pins (`overrides`)

The [server](../server/package.json), [client](../client/package.json) and
optional runtime (`server/runtimes/*`) manifests declare current transitive pins. Check semver headroom before adding
an override. When an advisory raises a required minimum, update the manifest
and its `MINIMUM_SAFE` entry in `server/test/guards/repo/dependency-overrides.test.js`.
The guard checks version parity, advisory floors, lockfile resolution and
whether each override still has a consumer.

## Direct Dependency Pinning

Use exact versions for direct dependencies and devDependencies. Upgrades
arrive in reviewable Dependabot PRs, and the dependency overrides guard
checks the pinned versions.

## Install-Script Policy

Each workspace's own `.npmrc` sets `ignore-scripts=true`. Managed installs
rebuild the explicit allowlist in `scripts/trusted-rebuilds.js` after
installation. Its test checks each discovered workspace and requires an
explicit decision for dependencies with install hooks. CI checks the rebuild
stamp after restoring cached dependencies. When an install-time patch is
needed, apply it through `rebuildTrusted`.

## Inline Audit Policy

Each workspace's `.npmrc` sets `audit=false` to keep an advisory endpoint
stall from blocking setup or self-update. Run `npm audit` directly to
request the report.
