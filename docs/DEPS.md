# Dependency Audit (DEPS.md)

Living reference of every third-party dependency in PortOS, why it's kept, and what the current verdict is. Updated by `/do:depfree` runs.

The documentation integrity check requires a row for every dependency under the workspace and dependency group that declares it. Remove the row when its declaration is removed. Run the check with `npm test --prefix server -- test/guards/repo.guard.test.js`.

**Last audited:** 2026-12-01 (extreme removal bar).
**Verdict:** Current direct dependencies are listed below with their justification.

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
| `@fuman/node` | 2 | KEEP | `server/services/messageBridges/telegramRuntime.js` — TCP connections for the Telegram bridge | MIT, by the mtcute author; supplies the socket type `@mtcute/core`'s transport layer reads. No install scripts |
| `@mtcute/core` | 2 | KEEP | `server/services/messageBridges/telegram.js` — the Telegram user login, sync and send behind Messages chat accounts (#22244) | MIT MTProto 2.0 client. Owning MTProto (auth-key exchange, TL schema, updates) would be a project of its own. `@mtcute/node` is skipped on purpose: it adds a native SQLite driver PortOS does not need, because the session is an exported string in PortOS's encrypted store. Crypto, transport and platform are owned in `telegramRuntime.js` (AES-IGE on `node:crypto`, so no WebAssembly). Pure JavaScript, no install scripts |
| `@whiskeysockets/baileys` | 2 | KEEP | `server/services/messageBridges/whatsapp.js` links and receives from WhatsApp devices (#22248) | Exact pin for the WhatsApp Web protocol and Signal key handling. PortOS owns the encrypted auth store. |
| `@babel/parser` | 1 | KEEP | JavaScript parsing for server features and developer tools | Parses source without executing it, including for the complexity report and prompt-stage call-site generator |
| `@novnc/novnc` | 1 | KEEP | PortDeck remote desktop viewer | Mature RFB/VNC protocol implementation; replacing it would require owning multiple security types and framebuffer encodings |
| `better-sqlite3-multiple-ciphers` | 2 | KEEP | `server/services/signalSnapshot.js` — read-only SQLCipher snapshot of the local Signal Desktop database | MIT build of better-sqlite3 with SQLCipher 4 compatibility. Ships prebuilds and sets `gypfile` false, so install does not compile it. `node:sqlite` cannot open SQLCipher, and a main-file copy misses committed WAL frames. A missing prebuild fails that sync closed |
| `node-pty` | 1 | KEEP | shell/terminal services | Native PTY binding (N-API) |
| `pg` | 1 | KEEP | Postgres access | Official `pg` driver |
| `playwright-core` | 1 | KEEP | Under `server/services/`: `musicVideo/publish/browser.js` (its `connectPortosBrowser` serves `musicVideo/publish/index.js` and the platform adapters behind it: YouTube, Facebook, LinkedIn, X, TikTok, Reddit, Substack, DistroKid, Instagram, Stacker News, Suno and cross-link edits), `musicVideo/autonomousSuno.js`, `musicVideo/festivalVariants.js`, `musicVideo/makingOfXDraft.js`, `videoGen/geminiWebDriver.js` and `fableLoom/falVideoAutomation.js` | Drives the PortOS-managed browser over CDP (`chromium.connectOverCDP`). `-core` rather than the full `playwright` package deliberately: the browser is provisioned separately by `npm run setup:browser`, so the bundled browser download would be dead weight |
| `pm2` | 1 | KEEP | app lifecycle and top-level scripts | Process manager. The server workspace owns the shared CLI and API installation |
| `sharp` | 1 | KEEP | image processing | Native, widely-audited |
| `three` | 1 | KEEP | code film rendering | Supplies the Three.js runtime for generated film pages |
| `ws` | 1 | KEEP | remote desktop + browser WebSockets | Foundational WebSocket transport; also the server and Node-client transport of the owned realtime module (`server/lib/realtime/`) |
| **Server devDependencies** | | | | |
| `vitest` | 1 | KEEP | test runner | |
| **Client dependencies** | | | | |
| `@xterm/xterm` | 1 | KEEP | browser terminal | |
| `acorn` | 1 | KEEP | `client/src/components/music/strudelFrame.js` | Recovers source locations for Tone.js syntax errors inside the sandbox. Pure JavaScript with no transitive dependencies or install scripts. |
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

## Runtime-loaded third-party code

These bundles are fetched from cdn.jsdelivr.net at runtime. No manifest lists them, so Dependabot never sees them and dependency reviews have to read them here. Their constants live in [`strudelFrame.js`](../client/src/components/music/strudelFrame.js), which plays the generated code for the Music Designer's "Code" engine.

| Bundle | License | Version constant | Integrity constant |
|--------|---------|------------------|--------------------|
| `@strudel/web` | AGPL-3.0 | `STRUDEL_VERSION` = `1.3.0` | `STRUDEL_BUNDLE_INTEGRITY` (sha384) |
| `tone` | MIT | `TONE_VERSION` = `15.5.42` | `TONE_BUNDLE_INTEGRITY` (sha384) |

- **Boundary:** each bundle loads only inside an `<iframe sandbox="allow-scripts">` without `allow-same-origin`, so the frame has an opaque origin with no PortOS cookies, storage or DOM. The frame's CSP starts from `default-src 'none'`, sets `connect-src 'none'`, `form-action 'none'` and `base-uri 'none'`, and allows as its only remote script that language's pinned bundle URL, checked against its SRI hash. Inline script, `eval` and `data:` scripts are allowed because the generated code and Strudel's AudioWorklet modules need them.
- **Why fetched rather than vendored:** Strudel is AGPL-3.0, so it stays out of this repository. Tone.js uses the same path for one consistent, auditable route.
- **Upgrading:** change the version constant and its SRI hash together.

The Signal bridge installs upstream [signal-cli](https://github.com/AsamK/signal-cli) (GPL-3.0) as an unmodified standalone Java process. [Its installer](../server/services/messageBridges/signalDaemon.js) pins the release and SHA-256 together. PortOS communicates with it over a user-private Unix socket.

## Detailed Findings — Tier 2/3 Audits

### `@vitejs/plugin-react` — REMOVED (owned Vite React plugin)

- **What replaced it**: `client/vite.react.js`. It sets Vite's built-in oxc transform to the automatic JSX runtime, with React Fast Refresh while a dev server has HMR on. It also pre-bundles `react`, `react-dom` and both JSX runtimes, serves the refresh runtime at `/@react-refresh`, injects the page preamble and appends each component module's HMR boundary. `client/vite.reactRefreshRuntime.js` is the package's `dist/refresh-runtime.js`, unchanged. That file is a simplified copy of React's `ReactFreshRuntime.js`, and `client/LICENSE.vite-plugin-react` carries both MIT notices. The package appended the boundary through rolldown's native refresh wrapper, which Vite re-exports from `rolldown/experimental` as `vite/internal`. The owned plugin appends the same footer itself through the public plugin API.
- **Used surface**: every call site was `react()` with no options. They were `client/vite.config.js`, `client/vitest.config.js`, the bundler shims `client/src/test/clientBundler.js` and `greyboxVite.js` (which server browser suites load), and 36 client browser suites. Options, the React Compiler, the classic runtime, bundled dev mode and the virtual preamble module were never used and are not owned.
- **Parity evidence**: `client/src/test/viteReactPlugin.test.js` replays `client/src/test/fixtures/viteReactParity.json`. The fixture was recorded from 6.3.0 on Vite 8.4.0 in its own commit, before the owned module existed. It covers:
  - the JSX and refresh options under build, dev, HMR-off and `NODE_ENV=production` servers
  - the footer, or its absence, for 24 module kinds in the client environment (components, class components, hooks, JSX-runtime imports in `.js` and `.ts`, query strings, quotes and spaces in paths, `node_modules`, `.mjs`, uppercase extensions), plus SSR and HMR-off runs
  - the served runtime's SHA-256, and the preamble under two bases

  Each case stores its input code, so a change in oxc's output on a Vite upgrade leaves the fixture valid. It passed against the package, fails 7 of 8 cases against a no-op plugin and passes against the owned one. `client/src/test/viteReactRefresh.browser.test.js` drives Fast Refresh in Chrome, which no suite covered before (the shared browser fixture turns HMR off). An edited component keeps its state, and a changed non-component export reloads the page. It passed against the package and fails against a JSX-only stub. Before the switch, the production client build was byte-identical with either plugin (1,033 files, no warnings in either log). Every one of the 4,867 tracked client modules also transformed identically in a dev server with HMR on (2,204 got a boundary) and off.
- **Deliberate differences**: the missing-preamble error names `client/vite.react.js`. The build `onwarn` filter for `"use client"` directives and dependency source-map positions is not owned: neither warning occurs in the client build, and a future one should be visible.
- **Transitive cost**: `client/package-lock.json` drops `@vitejs/plugin-react`. Its only dependency, `@rolldown/pluginutils`, stays because rolldown uses it.
- **Generated apps**: `server/routes/scaffoldVite.js` still gives scaffolded Vite apps `@vitejs/plugin-react`, at `^6.3.0` pinned beside the template. `server/routes/scaffoldVite.test.js` fails when `client/package.json` moves to a Vite major that range does not support.
- **When to revisit**: a React release that changes the refresh runtime's renderer protocol, or a Vite release that changes oxc's `$RefreshReg$`/`$RefreshSig$` output, fails the browser suite first. Update the runtime copy or the footer, and the fixture, together.

### `@react-three/fiber` — REMOVED (owned scene host, #20678)

- **What replaced it**: `client/src/lib/three/`, an imperative scene host with no React reconciler. `ThreeCanvas` (`canvas.jsx`) creates the renderer once its container first has a real size and re-throws renderer and frame-loop failures to the nearest error boundary. `sceneRoot.js` keeps fiber 9.8.2's renderer and camera defaults (high-performance, antialiased, alpha-clear, sRGB output, ACES filmic tone mapping, a 75° camera at z=5), its `dpr` clamp, shadow types and `always`/`demand`/`never` frame loops. Scene objects are built during render and attached in layout effects (`sceneObject.js`), which also owns their disposal. `pointerEvents.js` reproduces fiber's raycast dispatch: bubbling, `stopPropagation`, hover over/out, pointer capture and missed clicks. The helpers previously written over fiber (controls, bounds, environment, the HTML label overlay, GLTF loading and animation, effects and primitives) moved onto it.
- **Parity evidence**: every converted view replays a scripted scenario and compares the scene graph, materials, lights, transforms, camera, controls, labels and pointer events with goldens in `client/src/test/sceneParity/`. Those goldens were recorded from fiber 9.8.2 while it was still installed, before each view switched. The covered views are the brain and memory graphs, the goals tree, the six CoS avatars, the greybox editor, the world map, the previz frames, the GLB viewer and the Three.js model preview. The click, hover, capture and missed-click semantics were checked against fiber with a differential run.
- **Deliberate differences**: `Edges` takes the geometry it outlines as an input, because owned children attach before their parents and could otherwise read the geometry being replaced. A greybox part switched from a plane to another shape drops the plane's floor rotation; fiber ignored the omitted prop and kept the rotation. The model preview gives each material state its complete prop set, matching fiber's reset of removed props. `soft` shadows select `PCFShadowMap` directly, which three 0.187 renders in place of the removed `PCFSoftShadowMap`.
- **Transitive cost**: `client/package-lock.json` drops `@react-three/fiber` and its 12 transitive packages: `zustand`, `use-sync-external-store`, `suspend-react`, `react-use-measure`, `its-fine`, `@types/react-reconciler`, `@types/react`, `csstype`, `buffer`, `ieee754`, `base64-js` and `@types/webxr`. `@babel/runtime` remains as a dev-only package. The React peer-version cap fiber imposed (#7370) is gone, and the `vendor-three` chunk now holds only `three`.

### `@cantoo/pdf-lib` — REMOVED (owned writer, #20675)

- **What replaced it**: `server/lib/pdfWriter.js`, a write-only PDF 1.7 serializer covering exactly what the volume, comic, prose and legacy-archive exports drew with: pages, the Helvetica / Times / Courier regular and bold standard fonts, PNG and JPEG images, and an Info dictionary. Objects go out in a fixed order behind one classic cross-reference table, with no object streams. `server/lib/pdfStandardFonts.js` holds WinAnsi encoding and text measurement, and `server/lib/pngDecode.js` decodes every PNG color type, bit depth, palette and tRNS case plus Adam7 with `node:zlib`. No form filling, encryption, incremental update or PDF parsing was ever used, and none is owned.
- **Font metrics**: advance widths and kerning pairs come from Adobe's Core14 AFM files, vendored as `server/lib/pdfStandardFontMetrics.json`. Adobe permits copying and modifying them provided its notice travels with them, its copyright lines are retained and modifications are noted, so the file carries the notice paragraph verbatim, each face's copyright and notice lines, the SHA-256 of each source AFM, and a description of the conversion. The AFMs were taken from the installed package and are byte-identical to the copies matplotlib redistributes.
- **Parity evidence**: the parity suite was recorded from `@cantoo/pdf-lib` 2.11.1 while it was still installed, in a separate commit, before any call site switched. It covers a width digest over every WinAnsi glyph and glyph pair in all six faces plus sample strings at three sizes (`server/lib/pdfStandardFonts.test.js`) and rendered-structure snapshots of each export: per page the MediaBox, every text run (face, size, position, color, decoded text) and every image draw (placement, size, color space, sample hash, soft mask). `server/test/pdfStructure.js` reads those snapshots through the xref table and fails on any offset, object-number or stream-length mismatch. The snapshots match the owned writer unchanged. The PNG decoder also agrees with libspng (via sharp) on 1,248 generated variants.
- **Deliberate differences**: U+0178 (Ÿ) is measured as the Ydieresis glyph that code 0x9F draws; the library measured lowercase ydieresis, the only width mismatch among 575,874 compared. Interlaced PNGs decode per the PNG specification, where the library's UPNG decoder misread 90 of the generated interlaced variants. An animated PNG embeds its default image instead of failing. JPEGs with lossless, hierarchical or arithmetic coding, or 12-bit samples, are refused instead of embedded unreadably. The library's default `Producer` / `Creator` strings are not written; every export now sets its own Creator. Text WinAnsi cannot encode still prints as "?", as `@cantoo/pdf-lib` 2.x did.
- **Transitive cost**: `server/package-lock.json` drops `@cantoo/pdf-lib`, `culori`, `fflate`, `html-entities` and `node-html-better-parser`. `tslib` stays only as an optional package: sharp's `@img/sharp-wasm32` → `@emnapi/runtime` fallback depends on it, and it is not installed where a native sharp binary exists.
- **Grep caveat for the next audit**: a plain `grep -r` may still skip `server/services/legacyExport.js`, because a byte sequence in it can make `file(1)` classify it as `data`. A repo-wide dependency sweep should use `grep -ra`.

### `js-yaml` (undeclared) — REMOVED from first-party code (owned `server/lib/yamlLoad.js`)

- **Finding**: `server/lib/skills/skillRegistry.js` (static) and `server/lib/workTracker.js` (dynamic) imported `js-yaml`, which no manifest declares. It resolved only because `pm2` installs `js-yaml@4.3.2`, so the version our code ran was whatever `pm2` pinned, while `js-yaml` 5.x is already published.
- **Used surface**: `load(text, { schema: CORE_SCHEMA })` for SKILL.md frontmatter (third-party skills included) and `load(text)` for the gh `hosts.yml` / glab `config.yml` host-key lookup, which only reads mapping keys.
- **Owned API**: `loadYaml(text)` — one YAML 1.2 document under the CORE schema: block mappings and sequences (including same-indent and compact entries), flow collections, plain/single/double-quoted scalars with folding and escapes, literal and folded block scalars with chomping and indentation indicators, comments, `---`/`...` markers, BOM and CRLF. Errors carry `reason` and `line:column`. It returns `undefined` for empty input and `null` for a comment-only document, like js-yaml.
- **Omitted, refused with an error**: tags, anchors, aliases, directives and explicit `?` keys. They are absent from every real SKILL.md frontmatter and CLI config checked, and refusing aliases also removes alias-expansion blow-up.
- **Parity evidence**: `server/lib/yamlLoad.test.js` encodes js-yaml's output for every case (verified by running the same suite against js-yaml, which fails only the deliberate refusals). Before the swap, a local differential run compared the owned loader with js-yaml on 1,279 real SKILL.md frontmatters, 2,419 real YAML files, 30,000 mutations and 120,000 grammar-generated documents, with zero divergences outside the refused constructs.
- **Transitive note**: `js-yaml` stays in `server/package-lock.json` until `pm2` drops it; the change removes PortOS's own dependence on it, not the installed copy.

### `saxes` and `svgpath` — REMOVED (owned SVG mark reader)

- **Usage before removal**: one module, `server/lib/musicVideo/vectorMarkSvg.js`. Its `compileVectorMark` turns an operator- or model-supplied static SVG mark into cubic contours. `saxes` read the XML and `svgpath` normalized path data and transforms. No other package depended on either, so the removal also drops `xmlchars` from the lockfile.
- **Why**: neither package had published since 2022 (`saxes@6.0.0` 2022-05, `svgpath@2.6.0` 2022-10), so a defect found in either would have had no upstream release to take. Both sat on an input path, and only one call site used a small, fixed surface of them.
- **Replacement** (issue #20674): `server/lib/musicVideo/vectorMarkXml.js` is a strict XML subset reader. It handles elements, quoted attributes, the five predefined entities, character references, comments and an XML declaration at the start, and it refuses processing instructions, DOCTYPE, CDATA and text. `server/lib/musicVideo/vectorMarkPath.js` covers the path-data grammar, absolute conversion, smooth-curve expansion, arc-to-cubic conversion in segments of at most 90° and affine placement. It repeats svgpath's arithmetic operation for operation.
- **Regression cover**: `server/lib/musicVideo/vectorMarkSvg.test.js` replays 351 marks recorded from the retired implementation (`fixtures/vectorMarkParity.json`). Compiled geometry must match within 1e-9 and every refusal must match. Deliberate differences have their own tests: the non-SVG `R` path command, line breaks inside transform arguments, unpaired surrogates, DOCTYPE internal subsets and XML 1.1 line ends.

### `create-vite` — no longer executed (owned app scaffold template, #20766)

- **Finding**: the `vite-react` and `vite-express` app templates ran `npm create --yes vite@latest`, which downloaded whatever `create-vite` release was newest and ran it with the user's privileges. No manifest, lockfile or audit row covered it.
- **What replaced it**: `server/routes/scaffoldVite.js` writes the template files itself. Generated apps get `^` ranges of the `react`, `react-dom` and `vite` versions pinned in `client/package.json`, read at scaffold time, so Dependabot updates to PortOS carry through. Their `@vitejs/plugin-react` range is pinned beside the template (see the `@vitejs/plugin-react` section), and the `vite-express` template keeps its own `express` range. `npm install` still runs in the new app.
- **Deliberate differences**: generated apps have no counter demo, demo assets, Oxlint config, `@types/*` or README.

### `zod` — REMOVED (owned schema validator, #20846)

`server/lib/schema/index.js` exposes the synchronous validator used by route
handlers, persisted and peer payloads, and tool arguments. The implementation
lives inside the AI Toolkit so its standalone validators can share the same
code. It preserves the request issue shapes and JSON Schema used in the API and
tool contracts. The per-schema Zod 4.6.7 baseline was retired after the migration.
The [schema fixtures](../server/lib/schema/fixtures/README.md) retain recorded
validator behavior and round trips. A regenerable JSON Schema snapshot covers
published contracts. The source import guard prevents the package from returning.

### `express` — REMOVED (owned HTTP framework, #20743)

- **Usage**: 731 server and script files imported it (about 400 of them tests), plus `autofixer/ui.js` through `createRequire`. The surface was routing with path-to-regexp 8 patterns, `Router({ mergeParams })` and `router.param`, `express.json`, `express.raw` and `express.static`, the request helpers (`params`, `query`, `get`, `path`, `ip`, `secure`, `fresh`, `range`, `baseUrl`/`originalUrl`/`route`) and the response helpers (`json`, `send`, `status`, `set`, `type`, `sendStatus`, `redirect`, `attachment`, `download`, `sendFile`, `locals`). PortOS also relied on promise rejections reaching `next(err)`, four-argument error middleware, body-parser error `status` values, and static-file Range and conditional GET for media seeking. Views, cookies, `res.format`, JSONP, the extended query parser and proxy trust lists were never used.
- **Why the swap**: 64 transitive packages, 60 used by nothing else at the time of the audit, ran on every request with host privileges. Three override pins (`qs`, `path-to-regexp` and `body-parser`) existed only for that subtree, and they kept changing.
- **The replacement**: `server/lib/http/` exports the same names as express: a callable default `createApp` with `.json`, `.raw`, `.static` and `.Router`. Call sites changed only their import specifier. Each module ports the upstream code it replaces, and `LICENSE.upstream` keeps their MIT notices:
  - router 2.2.0 and path-to-regexp 8.4.2
  - express 5.3.0's request, response and application
  - body-parser, raw-body and bytes
  - send and serve-static
  - finalhandler, etag, fresh and range-parser
  - content-type, type-is, negotiator and content-disposition
  - parseurl, encodeurl, on-finished and http-errors

  The code is about 3,000 lines with comments, in five modules: `index.js` (application, request and response), `router.js`, `bodyParsers.js`, `staticFiles.js` and `protocol.js` (the shared helpers). It stays at five because the server import-growth guard prices every module once per suite that reaches it, and about 480 suites do. `mimeTypes.json` is a mime-db 1.54.0 snapshot taken through mime-types 3.0.2. ETag formats are byte-identical, so validators cached before the swap still produce 304s. The aiToolkit route factories take the host's `Router` instead of importing a framework.
- **Parity evidence**: `server/lib/http/parity.test.js` sends 377 scenarios over real loopback sockets with raw `node:http` requests and compares status, headers and bytes with `fixtures/expressParity.json`. That fixture was recorded from express 5.3.0 in commit `efb6aab53d`, before any owned-module code existed. The scenarios cover:
  - routing: params, splats, optional groups, regexp routes, malformed escapes, `mergeParams`, `router.param`, `next('route'/'router')`, HEAD/OPTIONS, async rejection, error middleware, mounted routers and apps, absolute-form targets
  - finalhandler
  - response framing and ETags, `redirect` negotiation, Content-Type charsets and Content-Disposition names
  - body parsers: limits, strict mode, UTF-16 sniffing, gzip/deflate/br, bad charsets and encodings
  - static files: Range/If-Range, conditional GET, 412, dotfiles with and without a root, `..`, `%00`, directory redirects, `index`, `maxAge`, `setHeaders`, `fallthrough`, `sendFile` callback errors
  - registration errors and a MIME digest over every mime-db extension

  It passed unchanged against express and against the owned module, and fails 374 of 377 cases against a no-op stub. `server/lib/http/http.test.js` covers what a well-behaved client cannot reach: aborted uploads, clients leaving mid-file, chunked over-limit uploads, and `trust proxy` inheritance. After the switch, the existing route suites exercise the owned framework over HTTP, and `npm run smoke` boots the real server on it.
- **Deliberate differences**, each asserted separately:
  - No `X-Powered-By: Express` header.
  - UTF-32 and UTF-7 JSON bodies get 415 `charset.unsupported`, because text is decoded with `TextDecoder` instead of iconv-lite.
  - No urlencoded or text parser.
  - The `extended` query parser and string or array `trust proxy` values throw instead of being silently ignored.
  - An extension named after an `Object.prototype` member (`constructor`) is an unknown MIME type rather than a crash.
- **Transitive cost**: `server/package-lock.json` drops `express` and the 62 packages only it used (with `socket.io` gone, `accepts`, `negotiator`, `cookie` and `vary` are among them), including `router`, `path-to-regexp`, `body-parser`, `raw-body`, `iconv-lite`, `qs`, the side-channel/get-intrinsic/call-bind family, `send`, `serve-static`, `finalhandler`, `mime-types`, `mime-db` and `content-disposition`. The `path-to-regexp`, `body-parser` and `qs` override pins and the `body-parser` `MINIMUM_SAFE` floor are gone.
- **Regression guard**: `server/test/guards/repo/no-removed-dependency-import.test.js` fails if a server, script or autofixer source imports or requires `express` again. It reads module syntax rather than text, so the template strings in `server/routes/scaffold*.js` pass without an exemption. Those templates generate managed apps that keep their own Express dependency.

### `react-router` — REMOVED (owned client router, #20676)

- **Usage**: 1,082 files under `client/src` imported it (540 of them tests), but only a bounded subset: one `createBrowserRouter` splat route with an `errorElement` in `main.jsx`, `<Routes>`/`<Route>` (the App.jsx table), `<Outlet>`, `Link`, `NavLink`, `Navigate`, `useNavigate`, `useSearchParams`, `useParams`, `useLocation`, `useMatch`, `useNavigationType`, `useBlocker`, `useRouteError`, `isRouteErrorResponse`, and `createMemoryRouter`/`MemoryRouter`/`createRoutesFromElements` in tests. No loaders, actions, fetchers, forms, lazy route objects or server rendering.
- **Why the swap**: six version bumps in six months, a HIGH advisory that forced an emergency upgrade (#883), a major version that dropped the `react-router-dom` entry point, and two transitive packages (`@remix-run/route-pattern`, `cookie-es`) that exist for server features this SPA never used. Every upgrade was an unreviewed behavior change on every page.
- **The replacement**: `client/src/lib/router/` (about 1,100 lines, comments included) exports the same names, so call sites changed only their import specifiers; the two tests that drove failures and delays through data-router `loader`s now use a render error and a lazy page, the two mechanisms production has. Matching, ranking and relative resolution are adapted from React Router (MIT, `LICENSE.react-router` beside the code); history entries keep React Router's `{ usr, key, idx }` shape so tabs opened before the swap still restore state and Back deltas. Location updates still render in `startTransition`. Navigations commit synchronously because nothing loads between deciding to navigate and writing history.
- **Transitive cost**: `client/package-lock.json` drops `react-router`, `@remix-run/route-pattern` and `cookie-es` (3 packages, no replacements).
- **Regression cover**: `client/src/lib/router/parity.test.jsx` (relative links, search-param semantics, navigation type, link click handling, matching, blockers including a blocked browser Back, route error boundaries) and `client/src/App.routeRanking.test.jsx` (a URL synthesized from every App.jsx route pattern must reach that route, plus explicit static/dynamic/splat/optional-segment cases). Both were run against react-router 8.5.3 before it was removed and passed unchanged against the owned router.
- **Re-audit trigger**: none for a dependency; a router feature PortOS has never needed (loaders, data mutations, server rendering) is a design decision, not a reason to reinstall the package.

### `socket.io` and `socket.io-client` — REMOVED (owned realtime module, #20744)

- **What replaced them**: `server/lib/realtime/`, an owned implementation of Engine.IO v4 and Socket.IO v5 that is wire compatible with socket.io 4.8.4 and socket.io-client 4.8.4. Older PortOS peers still run those packages, so a private protocol was ruled out.
  - `protocol.js` holds the packet codecs.
  - `engineServer.js` and `server.js` are the server: polling and WebSocket transports with upgrade, heartbeat, admission, namespaces, middleware, rooms, acks, volatile, `fetchSockets` and `disconnectSockets`. The server also serves `/socket.io/socket.io.js` from `clientBundle.js`.
  - `client.js` is the browser client, over `fetch` polling and the global `WebSocket`. `nodeClient.js` is the Node client, over `ws` and `node:http(s)`.
  - The exported names match the libraries' (`Server`, `io`, `Manager`), so every call site changed only its import specifier.
  - The browser modules import only each other, so the client bundle never reaches `ws`.
  - Code ported from upstream keeps its MIT notice in `LICENSE.socket.io`.
- **Parity evidence**: `server/lib/realtime/parity.test.js` ran as a cross-implementation matrix while both packages were still installed (#20747). It covered {socket.io-client 4.8.4, owned Node client, owned browser bundle} × {socket.io 4.8.4, owned server} × {websocket, polling, polling → websocket upgrade}: 18 cells of 13 scenarios each, plus client-only and server-only HTTP checks, over real loopback sockets.
  - All 260 tests passed. With the owned modules replaced by no-op stubs, 211 failed; the 49 that still passed touched no owned code.
  - The expectations were recorded from the library × library cells. The library-paired cells are the compatibility proof for peers still on the packages.
  - The same file now runs the owned cells against those recorded expectations.
- **Previous-release federation**: `server/services/mediaPeerDelete.e2e.test.js` was run with `PORTOS_E2E_PEER_B_MACHINE` pointing machine B at the v2.134.0 release's `server/test/peerMachine.js`.
  - Machine B ran that release's socket.io 4.8.4 server and socket.io-client 4.8.4 relay. Machine A ran this change's owned server and client.
  - Each machine dialed the other, so both cross pairings carried realtime peer-sync frames.
  - All 15 cases passed, including the realtime delete path that runs without a snapshot.
  - Each machine used a disposable `PORTOS_DATA_ROOT`, the file backend under `NODE_ENV=test`, and loopback ports chosen by the OS.
- **Deliberate differences**:
  - CORS headers are added only to admitted requests: a known session, or a handshake or preflight that `allowRequest` accepted. engine.io's `cors` middleware ran before admission, so it also reflected CORS on refused handshakes and preflights.
  - A listener or middleware that throws or rejects is logged instead of crashing Node. A rejected `io.use` middleware refuses the connection.
  - Binary reconstruction requires integer placeholder indexes and never assigns through `__proto__`.
  - Not implemented, because PortOS never used them: EIO=3, JSONP, WebTransport, HTTP response compression, dynamic namespaces, connection state recovery, other adapters, custom parsers, `serverSideEmit` and client `retries`. Requesting one throws.
- **Transitive cost**:
  - `server/package-lock.json` drops 23 entries: `socket.io`, `socket.io-adapter`, `socket.io-parser`, `socket.io-client`, `engine.io`, `engine.io-client`, `engine.io-parser`, `@socket.io/component-emitter`, `xmlhttprequest-ssl`, `cors`, `object-assign`, `@types/cors`, `@types/ws`, `@types/node`, `undici-types`, and the nested `accepts`/`negotiator`/`mime-types`/`mime-db` copies under both `engine.io` and `socket.io`.
  - `client/package-lock.json` drops 8, all of which shipped in the browser bundle: `socket.io-client`, `engine.io-client`, `engine.io-parser`, `socket.io-parser`, `@socket.io/component-emitter`, `xmlhttprequest-ssl`, and `debug` with its `ms`.
  - The `engine.io` and `socket.io-parser` override pins are gone from both manifests.
  - `ws` stays: the owned server, the remote-desktop and Eidoverse brokers, `happy-dom` and `pm2` use it.
- **Regression cover**:
  - `server/lib/realtime/parity.test.js`, `protocol.test.js` and `server.test.js`.
  - `server/test/guards/repo/realtimeOwnedModule.test.js` fails if a `socket.io`/`socket.io-client` import returns outside the scaffold templates in `server/routes/scaffoldPortOS.js`, if either package or its override pins returns to a manifest or lockfile, or if the browser modules gain an import outside themselves.

### `lucide-react` — REMOVED (Extreme)

- **Usage at removal**: 1,355 files imported 454 names (438 distinct icons), all as static named imports rendered as `<Icon size className />` with `strokeWidth`, `color`, `aria-*`, `style` and event props. No `DynamicIcon`, Lucide context provider, `absoluteStrokeWidth`, `nonScalingStroke` or deep import.
- **Why**: 15 version bumps in six months, more than any other client dependency, each an unreviewed change rendered on almost every screen. The used surface was static SVG data plus a small component factory.
- **Replacement**: `client/src/components/icons/`. `iconNodes.js` holds the geometry vendored from lucide-react v1.83.0 for exactly the used icons, under lucide's ISC and Feather's MIT notices. `createIcon.js` reproduces lucide's svg attributes, class merging (including alias classes such as `lucide-alert-triangle`) and its `aria-hidden` rule. `index.js` holds the named exports. The `vendor-icons` chunk group now matches that directory.
- **Regression cover**: `icons.parity.test.js` compares every export's markup under nine prop cases against hashes recorded from lucide-react before removal. `client/src/test/guards/ui/iconImportConventions.test.js` fails when a file imports an icon the module does not export, when an export has no importer, or when `lucide-react` returns. Adding an icon is a reviewed data change: copy its entry from lucide's source and export it.

## Heavy-Mode Notes

If `/do:depfree --heavy` is run, the following Tier 1 entries would drop to Tier 2/3 and become replacement candidates regardless of popularity:

- Many of the `@xterm/*` deps would be re-evaluated.
- `pm2` would NOT be replaced (foundational process manager).

This is intentionally NOT done in default mode — current dependency footprint is reasonable for the project's deployment context (single-user, Tailscale-private).

## Extreme-Mode Notes

`/do:depfree --extreme` (and the `better-dependency-freedom` scheduled audit with its removal bar set to **Extreme**) aims at zero dependencies: it forces the strongest model tier at maximum reasoning effort, drops the line ceiling in favor of a parity-test gate, and keeps only what cannot be owned responsibly — the Node runtime and npm, security-sensitive protocol implementations (the `pg` wire protocol and its authentication, TLS), native bindings (`node-pty`, `better-sqlite3-multiple-ciphers`, `sharp`), and the CI-required test runner. Under that bar the following Tier 1 entries become candidates, each needing a written replacement design and a parity suite before any call site switches:

- `socket.io` — removed under this mode (#20744); see its section above.
- `react` / `react-dom` — a product-level rewrite rather than a dependency swap; expected to be recorded `SKIPPED_INFEASIBLE` with a design sketch and a filed issue, which is the mode's required output for a package it cannot remove.
- `@xterm/*`, `three` — re-evaluated by used surface, not size.

An extreme run re-tests every `SKIPPED_INFEASIBLE` row here rather than honoring it, so this section is a forecast, not a decision log; the decision log is the tables above, which record the mode each row was reached under.

### Extreme-bar decisions (2026-11-29, re-tested 2026-12-01)

Kept under rule 1 (not owned responsibly): `pg` (authenticated wire protocol), `node-pty`, `sharp` and `better-sqlite3-multiple-ciphers` (native bindings, the last also SQLCipher cryptography), `@novnc/novnc` (VNC authentication plus framebuffer codecs), and the CI lint, test and build toolchain (`@biomejs/biome`, `vitest`, `happy-dom`, the Testing Library packages, and the build compilers `vite`, `tailwindcss` and `@tailwindcss/postcss`).

Kept after audit, with what a future run needs:

| Package | Why it stays | What removal would need |
|---------|--------------|-------------------------|
| `ws` | Node has no built-in WebSocket server; the owned realtime server (`server/lib/realtime/`), the remote-desktop and Eidoverse brokers, `happy-dom` and `pm2` use it | An owned RFC 6455 implementation with a conformance suite, plus `happy-dom` and `pm2` dropping it |
| `pm2` | PRD FR-2 requires PM2-backed app lifecycle, and the daemon is shared with apps outside PortOS (`docs/PM2.md`). It is also the largest production subtree: 44 packages only it pulls in, several without a release in years (`amp`, `amp-message`, `tx2`, `cli-tableau`, `eventemitter2`, `@pm2/pm2-version-check`) and 2018-2019 majors (`commander` 2, `chalk` 3, `async` 2) | A product decision to drop PM2-backed lifecycle from the PRD, then an owned supervisor that outlives PortOS restarts, with a migration of running daemons and boot services |
| `@babel/parser` | Full ECMAScript and JSX grammar for parsing untrusted generated code without running it | A conformance-tested JavaScript parser |
| `playwright-core` | Zero transitive packages, and the client workspace keeps it for browser test tooling (exempt), so removal saves one server copy. Server production code attaches over CDP and relies on `locator` and `waitFor` auto-waiting, `getByRole` and `getByText`, `setInputFiles` and file-chooser events (`isLocal` allows uploads over 50 MB), keyboard and mouse input, `context.request` downloads, screenshots and `newCDPSession` | An owned browser-automation layer with Playwright's locator, auto-wait and actionability semantics, file inputs and input devices, parity-tested against live third-party sites, which CI cannot run |
| `three` | WebGL renderer and the runtime served to generated film pages; zero transitive packages | An owned WebGL renderer, which is a product of its own |
| `@xterm/xterm` | VT parser and renderer | A terminal emulator with VT conformance tests |
| `react`, `react-dom` | UI framework for the whole client | A product-level rewrite |

## Override Pins (`overrides`)

The authoritative current override pins are declared in the [server](../server/package.json) and [client](../client/package.json) manifests. Autofixer uses the server workspace’s lockfile and the server's owned HTTP framework.

These overrides force-bump transitive dependencies to address known upstream advisories. Check the manifests for the current package and workspace list and exact versions; revisit the overrides if `npm audit` flags new advisories.

`server/test/guards/repo/dependency-overrides.test.js` guards the pins themselves (cross-manifest version parity, a `MINIMUM_SAFE` floor per remediated advisory, that every workspace shipping a tracked lockfile is in the governed manifest list, that each tracked lockfile actually resolves the pinned version, and that every pin names a package its own workspace lockfile still contains — so a pin outliving its consumer fails rather than lingering as imaginary protection), but it does not read this document. When a floor moves because a *new* advisory covers the version already pinned — as `js-yaml@4.3.0` did under GHSA-5p4m-2wfm-xmqj — update the authoritative manifest pin and its `MINIMUM_SAFE` row; this document links readers to those sources.

**Check semver headroom before adding a pin.** A pin can only advance the installed version if it is below the top of its permitted range.

## Direct Dependency Pinning

**Every direct dependency and devDependency is an exact version — no `^`, `~`, `>=`, or `*`.** A caret range lets a fresh `npm install` (or any tree re-resolution: a Dependabot bump to a sibling package, `npm run setup`'s cwd-based `npm install --no-save` in `server/`, `scripts/ensure-deps.js`'s clean-reinstall path) float past a version nobody reviewed — the same argument that already makes an override pin exact, applied to the packages this repo depends on directly. Upgrades arrive as reviewable Dependabot PRs instead.

`server/test/guards/repo/dependency-overrides.test.js` enforces this across the server and client manifests, so a dependency added with a caret fails the suite rather than shipping.

## Install-Script Policy

`ignore-scripts=true` is pinned in **every** workspace's own `.npmrc` (root, `client/`, `server/`, `browser/`) — not just the repo root. The list is not maintained by hand: `discoverWorkspaces()` in `scripts/trusted-rebuilds.js` globs every top-level directory carrying a `package.json`, and the test asserts each discovered one has the setting — so a workspace added later is caught rather than silently unguarded. npm resolves the project `.npmrc` from the *local prefix* and never walks up the directory tree, so a root-only setting does not cover `cd client && npm install` or `npm ci --prefix server` (what CI runs). Deleting any workspace `.npmrc` silently re-grants every dependency in that workspace an install-time code-execution slot — the vector the Shai-Hulud worm used.

Packages that legitimately need an install script are named explicitly in the allowlist in `scripts/trusted-rebuilds.js`, the single source consumed by `scripts/setup.js` (behind `npm run setup`, `setup.sh` and `setup.ps1`), `scripts/ensure-deps.js`, `update.sh` / `update.ps1`, and CI. `scripts/trusted-rebuilds.test.js` fails if a workspace `.npmrc` loses the setting, or if a dependency appears with an install hook that nobody has explicitly decided about. Because CI caches `server/node_modules` between jobs, `scripts/trusted-rebuild-stamp.js` writes a mark into the tree in the same step that rebuilds it and checks that mark after a cache restore — a tree cached before the rebuild is otherwise indistinguishable from a good one, since the allowlisted packages all ship prebuilt bindings and import fine either way.

### Install-time dependency patches

None at present. If a patch is ever needed again, the hook point is `rebuildTrusted` in `scripts/trusted-rebuilds.js`, which every managed install path already calls after `npm install` because `ignore-scripts=true` rules out a postinstall hook.

## Inline Audit Policy

`audit=false` is pinned in the same four `.npmrc` files, enforced by the same discovered-workspace test. This turns off only the advisory lookup `npm install` performs *after* it has already resolved and written `node_modules` — it does not change what gets installed.

It is off because it is a hang risk on the path that matters least. The lookup only prints a summary, but npm **blocks** on it, and a request that stalls costs `fetch-timeout` (300s by default) times `fetch-retries` (2) before npm gives up. On 2026-09-03 the endpoint began completing the TLS handshake and then never sending a byte; a warm root install that takes 0.15s took **153.88s**, of which 0.22s was CPU and the rest was a socket wait. At the time, managed install paths ran three workspace installs in sequence (`update.sh`, `update.ps1`, `scripts/setup.js`, `scripts/ensure-deps.js`), so a self-update stalled for roughly ten minutes on a report written to `data/update.log`. PortOS is distributed software that self-updates on machines nobody is watching, so a third-party endpoint must not be able to wedge the update path for something advisory.

Nothing is lost. Dependency safety here is enforced statically rather than by a live network call: direct dependencies are pinned to exact versions and the `overrides` blocks are pinned too, both asserted by `server/test/guards/repo/dependency-overrides.test.js` — which deliberately replaced an `npm audit` shell-out because "audit needs the network and its output drifts". CI never ran `npm audit` either. Run `npm audit` directly when you want the report; the periodic dependency audits recorded in this document are where it belongs.
