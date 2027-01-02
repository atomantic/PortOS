# server/lib/ — shared server helpers

Pure / side-effect-free helpers, validators, parsers, prompt builders, and shared constants.

**Before adding a new helper here, search the catalog first** — if a similar module exists,
extend it. Service-layer orchestration (multi-step business logic) lives in `server/services/`, not here.

## Discovery rule

```
node scripts/lib-catalog.js <term> --dir server/lib
```

The catalog is derived on demand from module headers: each module opens with a comment whose
first paragraph is a one-sentence summary, followed by any longer
rationale. `server/test/guards/modules/moduleSummaries.test.js` fails on a missing summary.
There is no barrel: import the module that declares what you need.

Modules are named camelCase with a domain prefix (`database*`, `fableLoom*`, `maintenance*`,
`musicVideo*`, …); search a prefix when a term finds a neighbour but not the exact helper.
The music-video helpers live in `musicVideo/` (#16561), its own catalog directory: the default
search covers it, and `--dir server/lib/musicVideo` narrows to it.

## Subdirectories and generated indexes

| Path | Purpose |
|---|---|
| `data/` | Structured static data used by shared server modules, including the local model catalog. |
| `acp/` | Agent Client Protocol message parsing and session-event helpers. |
| `agent/` | Agent request schemas, execution profiles, run-event helpers, and completion contracts. Orchestration lives in `server/services/agent/`. |
| `apps/` | Open vs. operator read-access projections for `GET /api/apps`, and the browser-safe rule for where an app's installs and tests run (`sandboxRules.js`). |
| `brain/` | Brain capture, daily-log, conversation-copy, idea-matching, and question helpers. |
| `browser/` | Pure SSRF hop and peer-address verification for PortOS Browser pinned navigation. Orchestration lives in `server/services/browser/`. |
| `catalog/` | Catalog ingredient types, validation, identity, and projections. Catalog services live in `server/services/catalog/`, `catalogDB/`, and `catalogIdentity/`. |
| `codeAnimation/` | Code Animation request schemas, presets, production projects, films, portable packages, deterministic sound, acceptance and worker containment contracts, benchmark task ids, creative-provider cost classes, and the policy a run must enforce. Orchestration lives in `server/services/codeAnimation/`. |
| `conceptExplorer/` | Concept Explorer vocabulary, lineage tags, tree indexing, and request schemas. Orchestration lives in `server/services/conceptExplorer/`. |
| `continuity/` | Shot continuity bindings shared by the editor and audit services. |
| `cos/` | Chief of Staff validation, issue context, persistence projections, federation policy, and tool contracts. Orchestration lives in `server/services/cos/`. |
| `daw/` | DAW session validation and offline audio filter planning. |
| `decisionClassifiers/` | Leaf path constants shared between navigation and the decision-classifier engine registry without pulling engine metadata into the client shell. |
| `devArtifacts/` | Pure transforms for versioned, reviewable development files shared by Music Video projects and Film works. Storage lives in `server/services/devArtifacts/`. |
| `digitalTwin/` | Digital Twin analysis input limit and the joins the analyzers send, shared by request schemas, services and the client counters. Schemas stay flat in `digitalTwin*Validation.js`. The module-summary guard enforces its headers. |
| `dockerContainment/` | Docker containment settings schema and browser-safe validation rules shared with the settings editor. |
| `egress/` | Confinement for fetches made by external programs: a per-job loopback proxy that only reaches vetted public hosts, and log-safe rendering of the URLs they were given. |
| `eidoverse/` | Eidoverse world, city, foundation, observation, and loopback helpers. Orchestration lives in `server/services/eidoverse/`. |
| `fableLoom/` | Fable Loom graph, playback, validation, and production helpers. Orchestration lives in `server/services/fableLoom/`. |
| `shotTest/` | Shared "Test this shot first" core: requirement cues, cheapest-route planning, evidence-based pass/fail/inconclusive evaluation and result reuse for Film and Music Video, with request schemas. Adapters: `server/services/writersRoom/film/shotTests.js` and `server/services/musicVideo/shots/shotTests.js`. |
| `film/` | Film look (SVG and WebGL2 finishing filter), film style grammars, previz, script, cut edits with what they carry along (for the page and the shot-edits API), and shared finishing and per-shot effect validation schemas reused across Film and Music Video projects. |
| `git/` | Guards around PortOS's own git operations. |
| `github/` | Pull-request actions shared by the GitHub inbox and notification automation. |
| `grok/` | Isolated Grok media invocation and scoped output handling. |
| `humanActivity/` | Pure normalizers and candidate builders for the human activity timeline. |
| `humanoidAvatars/` | Humanoid avatar specifications and validation, procedural and imported GLB construction, and MetaHuman asset parsing. |
| `huggingFace/` | Hugging Face catalog scoring, file variant selection, and measured-fit reconciliation. |
| `loops/` | Legacy iteration output cleanup shared by Loops and its data migration. |
| `harmony/` | Key estimation from pitch-class profiles and chord naming shared by audio and MIDI analysis. |
| `musicVideo/` | Pure Music Video helpers and request schemas (`musicVideo*.js`): shot timing and prompts, cast and conditioning, effects, previz, validation. Orchestration stays in `server/services/musicVideo/`; Music Studio helpers (`musicDuration.js`, `musicDesignerValidation.js`) stay flat. The module-summary guard enforces its headers. |
| `pipeline/` | Pipeline ids, issue and series config, stage definitions and execution, and manuscript and media validation. Orchestration lives in `server/services/pipeline/`. |
| `songSynth/` | PortOS Synth, the in-house code music engine: the song language compiler, score validation, the plain JavaScript synth engine, the demo song and the language reference. Import-free files are inlined by the client into a sandbox frame and an AudioWorklet (`client/src/components/music/synthFrame.js`, `synthPlayer.js`). |
| `story/` | Story arc, story bible (fields, merge, roles, reveal, sanitizers, identity pack, reference sheets) and story builder steps, integrity and validation. |
| `storyboard/` | Storyboard scenes, fit, shot sync, song brief, recipe, vocabulary, video and validation helpers. |
| `tabletop/` | Board and card game studio component kinds, formats, card backs, physical trims, render prompt composition, completion counts (`tabletopTemplates.js`), the print description (`tabletopPrint.js`), the machine-playable rules spec and checker (`tabletopRules.js`), the rules engine, bots and balance simulator (`tabletopEngine.js`, `tabletopBots.js`, `tabletopSimulate.js`) — all re-exported by `client/src/lib/tabletop.js` — and route schemas (`tabletopValidation.js`). Orchestration lives in `server/services/tabletop/`. |
| `periodicSync/` | Single-flight personal-data sync, machine-local cursors, and run status persistence. |
| `persistent/` | Persistent Mind capabilities, validation, policy, and runtime data projections. Orchestration lives in `server/services/persistent/`. |
| `provider/` | Provider models, execution options, harness and gateway registries, and configuration projections. Orchestration lives in `server/services/provider/`. |
| `ui/` | Browser-safe shared UI copy glossary (`copyGlossary.js`) used by navigation, headers, widgets, local model controls, and advice about `.env` settings. |
| `universe/` | Universe bible completeness and limits, canon, markdown, prompt renderers, starters, visual profile and style, and builder validation. |
| `uv/` | The pinned uv release: version and per-target archive digests shared by every uv bootstrap. |
| `print/` | Print layout shared by the board game studio and the deck designer: paper sizes, card trims, bleed, N-up imposition with duplex backs, board tiling, crop marks and print resolution (`printLayout.js`, re-exported by `client/src/lib/printLayout.js`), the print-ready PDF builder (`printSheetPdf.js`) and the print query schema (`printValidation.js`). |
| `rigging/` | Character rigging route schemas, their override bounds, and the skeleton bone mappings shared by the route and the rigging services in `server/services/rigging/`. |
| `primitives/` | One-line pure helpers shared by server and client code instead of per-file copies: `round3`, `nowIso` and `keptByLongestIncreasingRun`. |
| `threejs/` | Three.js model schemas, rigging, animation, and geometry audits. Orchestration lives in `server/services/threejsModels/`. |
| `editorial/` | Extensible editorial-check registry (#1284) — `EDITORIAL_CHECKS` + fail-fast guards + lookup/state helpers. See `editorial/README.md`. The runner that executes checks lives at `server/services/pipeline/editorial/checkRunner.js`. |
| `aiToolkit/` | In-tree toolkit (providers + runner + prompts + status). See `aiToolkit/index.js`. `aiToolkit/endpointGuard.js` is the public SSRF / key-exfiltration guard for provider `endpoint` URLs (`evaluateSecretEndpoint` / `assertSecretEndpoint`) — import it from there, not from `internal/`. `aiToolkit/internal/ollamaBacked.js` also declares `clampToRuntimeContextWindow(provider, planned)` — what an Ollama `num_ctx` means to a context window: an upper bound over every planning rung (a typed override included), and the answer when nothing else declared one. The budgeter (`services/stageRunner.js`), the pre-dispatch gate (`aiToolkit/providerStatus.js#knownContextWindow`), the untrusted-content abuse guard (`services/untrustedContent.js`, via `knownContextWindow` — a deep import kept off `stageRunner.js`'s heavier closure since it sits on a request path) and the browser's provider-card meter all import it from there rather than restating it (#7466, #7473). |
| `promptStageCallSites.generated.json` | Generated `stageKey -> [server source paths]` index of every prompt stage `server/` names by literal key (plus interpolated-prefix stages like `pipeline-panel-${id}`). Regenerate with `node scripts/generate-prompt-stage-call-sites.js`; `scripts/generate-prompt-stage-call-sites.test.js` fails on drift. Never hand-edit. |
| `agentGuard/` | `agentGuardEnv(baseEnv?)` + `AGENT_GUARD_BIN` — env patch that prepends a guarded `pm2` shim (`bin/pm2`) to a spawned AI agent's PATH so a confused `--dangerously-skip-permissions` agent can't `pm2 kill` / `pm2 delete all` the shared daemon (which would down every app, incl. PortOS). Blocked-subcommand list mirrors `validatePm2Command` in `commandSecurity.js`. POSIX-only (no-op on Windows). `sandbox.js` builds the env that keeps a sandboxed app's package scripts and git hooks off the host (`contained-shell.sh`). |
| `db/` | Boot DDL for the PostgreSQL schema, split per domain (#2832). `db/schema/index.js` re-exports each module's statement array and composes the two ordered lists `ensureSchemaImpl()` runs on every boot (`buildUpgradeDdl()` then `buildCatalogDdl()`). **Statement order is load-bearing** — append inside the domain module and leave the composer order alone. See `db/schema/README.md` for the module catalog. |
| `productionRules/` | Reusable house rules, take reasons, and production-rule validation schemas. |
| `projectReview/` | Director review records (findings, decisions, settling), request schemas and the shot settings a review can suggest, for Request review on Film and Music Video projects. Orchestration lives in `server/services/projectReview/`. |
| `projectBundles/` | Bounded project archive validation, staging, verified publication and portability reports. |
| `backup/` | Backup state, snapshot identity, and interrupted-run settlement. |
| `databaseMaintenance/` | Database maintenance request schemas and state transitions. |
| `messages/` | Shared Messages defaults imported by both the server and the Config tab, and the iMessage route schemas. |
| `footageArchive/` | Portable footage catalog schema, search filters, and an attributed starter record. |
| `ffmpeg/` | FFmpeg binary discovery, probe parsing, process handling, and media transforms. |
| `http/` | HTTP application, router, body parsers, and static-file handling. |
| `lifecycle/` | Process lifecycle registries such as graceful-shutdown hook registration. |
| `maintenance/` | Maintenance reservation state transitions. |
| `mediaModels/` | Shipped media-model catalog defaults, metadata, and upgrades. |
| `music/` | Shared music helpers, including Demucs stem modes, model plans, and output names. |
| `notes/` | Vault note rules shared with the client, such as wikilink resolution. |
| `pi/` | Pi provider endpoint extension. |
| `realtime/` | Realtime client and server transport, event emitters, and wire protocol. |
| `requestAdmission/` | In-memory request queues with bounded concurrency, priority aging, and caller-owned admission policy. |
| `schema/` | Shared schema primitives and JSON Schema conversion. |
| `schemaVersions/` | Versioned schema identifiers for creative media, music, platform, and story canon. |
| `settings/` | Open vs. operator read-access projections for `GET /api/settings`. |
| `setupScript/` | Shared media runtime setup-script launch, cancellation and streamed install progress, plus the offline Python runtime's environment, probe and virtualenv path helpers. |
| `sharing/` | Shared peer sync result codes and user-facing labels. |
| `socketContracts/` | Domain-owned Socket.IO payload contracts composed by `socketEventContracts.js`. |
| `apiContracts/` | Domain-owned OpenAPI operation contracts composed by `apiOperationContracts.js`, and the loader that publishes each route's own request schema (`routeInputs.js`). |
| `image/` | Pure Image Gen helpers and request schemas (`image*.js`): generation capabilities, limits and runtime remedies, cleaning and watermark removal, frame statistics, RGBA decoding, thumbnails, input provenance, quota signals, render-quality and review-provider criteria, the Image Verifier, and image-to-3D bounds. Orchestration stays in `server/services/imageGen/` and its sibling services. |
| `video/` | Pure Video Gen and Video Timeline helpers and request schemas (`video*.js`): model offer, mode, duration, speed, finish and streaming profiles, continuity and continuation provenance, reference modes, text encoders, tiling, resolution, failure summaries, scene cuts, prompt linting, timeline spans and fades. Orchestration stays in `server/services/videoGen/` and `server/services/videoTimeline/`. |
| `voice/` | Voice request schemas, transceiver channels, TTS engine metadata, client config projection, model asset and LLM catalogs, echo and clock-question detection, voice UI commands and theme aliases, source routes, source cards, and UI text bounds. |
| `creative/` | Creative Director and Creative Commission presets, limits, latitude rules, project summaries, video compiler/review helpers, and request schemas. Orchestration lives in `server/services/creative*`. |
| `worldBuilder/` | World Builder project request schemas, the stored World Project record schema, its eight jobs (`worldRoles.js`) and what makes its views and maps (`mapSource.js`) and how long a scene's film must be for its shots (`sceneLength.js`) and the words for a failed run's error (`runErrorWords.js`). Orchestration lives in `server/services/worldBuilder/`. |
| `greybox/` | Greybox scene, capture, layout revision, Blender script, prompt, sequence sampling, starter, and vocabulary helpers. |
| `peer/` | Federation peer URL, pairing, self-host, HTTP client, probe diagnostics, execution authority, sync event schema, and admin/sync validation helpers. Orchestration lives in `server/services/sharing/` and `server/services/instances*`. |
| `post/` | POST cognitive training config, drill types, adaptive scoring, progression, rotation, rhetoric, numeracy/powers/multiplication ladders, streaks, topics, LLM contracts, and request schemas. Orchestration lives in `server/services/meatspace/`. |
| `quota/` | Quota reset parsing and rolling window helpers. The provider quota adapters and the usage page read them. |
| `x/` | Pure X growth feedback-loop helpers (draft-to-post matching, breakout detection, follower deltas, and 30-post batch reviews). Orchestration lives in `server/services/x.js` and `server/services/x/`. |

## Notes

Reality starter updates: add a new frozen `realityStarterV<N>.js` text config and
point `universeStarters.js` at it. Do not change a version imported by an applied
migration. Universe Builder's **Restore latest starter** action uses that current
pointer; it replaces only starter idea, logline, premise, style notes and the
positive/negative influence lists. It preserves canon, media and local settings.
Automatic DB migration 041 (`server/scripts/db-migrations/041-reality-text-starter.js`)
fills only a blank, unlocked Reality; customized or deleted records remain untouched.
Future automatic upgrades need their own migration in `server/scripts/db-migrations/`
with explicit recognition of the outgoing shipped defaults.

