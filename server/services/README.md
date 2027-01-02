# Server Services

Domain services own multi-step workflows over models, settings, and shared
infrastructure. Import the narrow service module needed by a caller; the
image-generation paths below are useful entry points when tracing render jobs.

## Subdirectory map

A domain with five or more cohesive modules lives in its own named subdirectory (see `portos-add-module`). Import the specific module (no barrels).

| Directory | Owns |
| --- | --- |
| `codexAppServer/` | Codex app-server client internals behind the `codexAppServer.js` facade: stdio transport, account sign-in and readiness, model catalog and text bench, and text turns. |
| `appRuntime/` | Host-local lifecycle commands and status checks for independent managed apps. |
| `meatspace/` | MeatSpace health, alcohol/nicotine/substance logs, calendar, daily log and the POST cognitive-training services (`meatspace*.js`). |
| `eidoverse/` | Eidoverse hosting, runtime, world state and projection, guest travel, controllers, and foundation contributions. |
| `digitalTwin/` | Digital Twin and Soul context, documents, personas, analysis, testing, and federation. |
| `brain/` | Brain capture, entity storage (`storage/`), journals, graph, search, and peer reconciliation. |
| `peer/` | Peer administration, execution grants and receipts, realtime sync delivery, hosted media, and usage exchange. |
| `github/` | GitHub client and accounts, notifications, and notification-driven workflows. |
| `messageBridges/` | PortOS-owned chat bridges behind Messages accounts: pairing, encrypted sessions, live connections and per-network adapters (Telegram). |
| `optionalRuntimes/` | Locked, script-free runtime provisioning on first use in messaging and remote desktop. |
| `privacy/` | Privacy Center vault, subjects, brokers, erasure and opt-out workflows, and prompt scrubbing. |
| `memory/` | Memory backends, embedding and retrieval, classification and summarization, and federation and purge workflows. |
| `usage/` | Usage accounting, reconciliation, backfill, retention, and fleet billing. |
| `agent/`, `cos/` | CoS agent lifecycle, spawning state and the Chief-of-Staff task/tool services. |
| `music/` | Reference audio analysis for the music studio. |
| `stemSeparation/` | Shared Demucs stem jobs, locked runtime provisioning, and the content-addressed stem cache. |
| `footageArchive/` | Instance-local footage catalog, search, and mirrored file discovery. |
| `devArtifacts/` | Versioned development-file storage (staging, no-replace publish, path confinement) shared by Music Video projects and Film works. |
| `musicVideo/`, `videoGen/`, `imageGen/`, `audioGen/` | Media generation and music-video render pipelines. |
| `videoTimeline/` | Film's cut editor: projects, placements, suggested edits, music fit and export. |
| `exportReview/` | Director-invoked review of one rendered Film cut or Music Video final against its required actions, cues, holds and joins. |
| [`film/`](film/README.md) | Blender and code film rendering engine. |
| [`writersRoom/`](writersRoom/README.md) | Writers Room work and draft services, including the script-driven Film suite in `film*.js`. |
| `pipeline/`, `storyboards/`, `creativeDirector/`, `fableLoom/` | Story and creative production workflows. |
| `catalog/` | Creative catalog workflows: ingest, sheets, looks and media. |
| `catalogDB/` | Catalog PostgreSQL reads and writes behind the `catalog/catalogDB.js` re-export. |
| `catalogIdentity/` | Links and merges catalog identities between machines. |
| `universeBuilder/` | Universe records. |
| `voice/` | Voice pipeline (STT/TTS, tools, config). |
| `provider/`, `backup/`, `sharing/`, `identity/`, `worktree/`, `branchReconcile/` | Provider execution, backups, sharing, identity, worktree and branch maintenance. |
| `browser/` | PortOS Browser CDP client base layer, pinned (SSRF-checked) navigation and downloads directory operations, re-exported from `browserService.js`, and the live tab view. |
| `agentTuiSpawning/` | Agent PTY lifecycle, invocation configuration, output spooling, and completion sentinels. |
| `trackAudioIntel/` | Local per-render audio measurements, file freshness, manual tempo and section edits, and Synth reference evidence. |
| `lyricAlignment/` | File-level lyric forced alignment (MMS_FA CTC, Whisper fallback) shared by Music Video projects and Tracks. |
| `albums/`, `artists/`, `authors/`, `tracks/` | Record logic and persistence for music and author catalogs. |
| `dawSessions/` | Local DAW arrangements, storage backends, imports from the music library, and the DAW-to-Suno loop. |
| `autonomousJobs/` | Autonomous job handlers, state, and run notes. |
| `blenderModels/` | Blender model generation, baking, review views, and records. |
| `blenderWorkspace/` | Blender workspace workers, source trees, job containment, and readiness. |
| `worldBuilder/` | World Builder project records and their copied universe and mood board style. |
| `bootstrap/` | Storage, service and scheduler startup phases and graceful shutdown. |
| `catalogUserTypes/` | Custom catalog types and their persistence. |
| `codeAnimation/` | Code animation projects, assets, render acceptance, and events. |
| `conceptExplorer/` | Concept Explorer rounds, written variations, and the lineage tree kept on gallery images. |
| `continuityAudit/` | Media continuity audits, render inputs, and audit completion records. |
| `creative/` | Creative tool registry and run ledger. |
| `creativeCommissions/` | Commission style inputs, ability adapters, storage, and feedback. |
| `research/` | Web research questions: the prompt, the web-only agent run, the strict report reader, the store of reports and their versions, the source quote checks, refresh schedules with their notices, and the text Ask gets for an attached report. |
| `creativeSketches/` | The store for small creative drafts from Brain ideas, commissions and the Persistent Mind. |
| `dataSync/` | Federation data categories, snapshots, checksums, merges, peer sync executors, and orchestrator scheduling. |
| `federatedMedia/` | Peer media routing, remote submission, and execution. |
| `filmLook/` | Film Look development: reference and take frames, palette measurement and the optional vision read behind the look plan. |
| `games/` | Game records, generated artwork, music publishing, and feedback. |
| `tabletop/` | Board and card game studio records, rules spec storage, component art renders, deck imports, the print-ready PDF, and the AI component/rulebook/rules writer. |
| `generatedPreview/` | Generated preview sessions, code animation previews, and playback recording. |
| `git/` | Git fetch and sync, checkout mutations, PR operations, and cleanup. |
| `htmlComposition/` | HTML composition rendering, browser process ownership, and motion effects. |
| `htmlPages/` | HTML page files and persistent page records. |
| `humanActivity/` | Human activity timeline internals: event recording and alias repair, plus listing, paging, deletion and day summaries. |
| `humanoidAvatars/` | Humanoid avatar orchestration, MetaHuman FBX conversion, and MPFB2 runtime workers. |
| `imageTo3d/` | Image-to-3D backends, materials, installation state, and persistence. |
| `importer/` | Import analysis, comic splitting, session state, and commit. |
| `instances/` | Peer records, pairing, reachability checks, and reciprocal sync. |
| `lmStudio/` | LM Studio HTTP access, model storage, and local process control. |
| `localLlm/` | Checkpoint transfers, progress, cancellation, and removal for local language models. |
| `mediaAssetIndex/` | Media asset indexing, gallery queries, and persistence. |
| `mediaPublish/` | Ownership and release helpers for publishing media. |
| `mediaCollections/` | Media collection edits, storage, owner adapters, and sync merges. |
| `mediaJobQueue/` | Media job admission, execution, cancellation, and recovery. |
| `mediaJobRetry/` | Shared retry planning and target validation for preview and submission. |
| `mediaPlacement/` | Files an uploaded still or clip onto a Music Video or Film shot. |
| `mediaPrompt/` | Provider transport for manual prompt analysis of a full video clip. |
| `mergeQueue/` | Pull requests queued to merge on green, and bounded handoff follow-up polls. |
| `moodBoard/` | Mood board analysis, collages, composites, and image generation. |
| `mortalLoom/` | MortalLoom iCloud materialization and change watcher, domain record helpers, and status/PortOS importer. |
| `ollama/` | Ollama daemon, model discovery, pulls, imports, and cache management. |
| `persistent/` | Persistent Mind context and capability execution, attachments, and bundles. |
| `portosMetrics/` | The aggregate PortOS Metrics report and its optional Stitch Loop reporting. |
| `productionRules/` | House-rule storage, prompt injection, keep rates, suggestions, and take outcomes. |
| `projectReview/` | Request review on Film and Music Video projects: queues the reviewing or acting agent, takes its report, keeps the suggestions of a session outside any run, applies accepted edits. |
| `promptRunner/` | Prompt execution, fallback policy, local budgets, and schema repair. |
| `prReviewer/` | Security scan results, review output processing, approvals and handback. |
| `promptSections/` | Prompt sections for agent context, claims, and completion. |
| `rigging/` | Model skinning, rigging jobs, and animation clip library. |
| `runwayCreative/`, `sunoMcp/` | Runway and Suno integrations, authentication, and media operations. |
| `sunoBrowser/` | Suno Create-page steps in the signed-in PortOS Browser, shared by Music Video songs and DAW ingredient uploads. |
| `scheduledHandlers/` | Handlers registered for scheduled development and creative work. |
| `socket/` | Socket session authentication and bridges from domain events to clients. |
| `software/` | Unattended software maintenance scheduling and host software automation. |
| `spaceRecovery/` | Free-space monitoring, allowlisted host-cache cleanup, and simulator storage recovery. |
| `spotify/` | Spotify Web API reads and the local, read-only Liked Songs shelf. |
| `sprites/` | Sprite assets, animation tracks, and animation workflows. |
| `stitchBrowser/` | Stitch loop store, opt-in scheduled and manual browser Starts, official-UI selectors, pinned CLI verification and mode changes, and CoS evaluation tasks. |
| `storyBuilder/` | Story Builder session CRUD, cross-machine sync and hash reconciliation, and LLM step generation. |
| `storyBuilderStore/` | Story Builder record storage and persistence. |
| `taskLearning/` | Task outcome correlation, duration metrics, and learning insights. |
| `taskPromptDefaults/` | Shipped task prompt defaults and integrity data. |
| `threejsModels/` | Three.js model prompts, product sheets, and records. |
| `tribe/` | Tribe leaf modules that write paths import without loading a Tribe service, such as the unanswered-thread detection cache. |
| `tuiPromptRunner/` | TUI prompt invocation, session lifecycle, response capture, and provider recovery. |
| `videoInspection/` | Cached, timestamped listening samples for downloaded-video analysis. |
| `x/` | X draft media validation and hydration helpers for local gallery images and videos. |
| `xSaved/` | X saved-post inbox internals behind the `xSaved.js` barrel: storage and locks, watch polling, triage dispatch, and action settlement. |


## Common entry points

- [Image preparation](imageGen/prepareParams.js) resolves model selection and
  input policy. [Image submission](imageGen/submitJob.js) enqueues the prepared request.
- [Media queue](mediaJobQueue/index.js) owns admission, cancellation and recovery.
  Register completion hooks before resuming completion recovery.
- [Docker discovery](dockerEngine.js) selects a local engine. The contained
  [executor](dockerContainment.js) applies the install/test runtime policy. `dockerEngineStart.js` starts a
  stopped engine, [`dockerInstall.js`](dockerInstall.js) installs a missing one and removes only what it
  installed, and [app sandboxing](appSandbox.js) gets Docker ready for
  managed apps that run their installs and tests in it.
- [Server conventions](../AGENTS.md) cover service boundaries, write serialization
  and provider selection. Search the module catalog with
  `node scripts/lib-catalog.js <term>` from the repository root.
