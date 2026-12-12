# PortOS Product Surface Map

PortOS is a local-first operating system for a developer's machines, work, and personal data. It unifies managed application lifecycles, autonomous agent delegation, a multi-modal creative production suite, personal knowledge and identity modeling, daily cognitive training, and federated peer operations into a single private-network platform.

This document is the **canonical user-facing feature inventory** for PortOS. It serves three primary functions:
1. **User & Contributor Orientation**: An overview of major surfaces and their entry points.
2. **Autonomous Repo-Study Reference**: The canonical baseline consumed by the `repo-study` task (`server/services/repoIntake.js`) when studying external repositories (github.com / gitlab.com) to map new capabilities, enhancements, and UX patterns onto PortOS.
3. **Architecture & Guide Index**: Quick pointers to dedicated feature deep dives in `docs/features/` and root architectural guides in `docs/`.

---

## Operating Philosophy & Architecture Principles

- **Local-First & Private Network**: Every install runs locally behind a private network (Tailscale VPN) without public internet exposure. Mutual trust is scoped to authenticated tailnet peers.
- **PostgreSQL as Primary Datastore**: Mandatory local PostgreSQL with `pgvector` for relational records, creative catalogs, and semantic embeddings.
- **No Cold-Bootstrap LLM Calls**: PortOS never triggers unannounced AI provider calls on server boot or startup backfills. AI invocations require explicit user action, configured recurring schedules, or active CoS tasks.
- **Deterministic & Local Model Acceleration**: Heavy emphasis on local model execution (Ollama, LM Studio, vLLM, SGLang, llama.cpp) accelerated via speculative decoding (DSpark, DFlash 2, MTPLX) and local GPU/NPU utilization.
- **Strict Privacy Boundaries**: Sensitive identity records (PII Vault, Organizations, Data Brokers) remain strictly machine-local and never cross the federation layer or enter general LLM context prompts by default. Under an explicit double opt-in (`includePrivacyContext: true` plus fields flagged `share_with_twin`), permitted vault facts and organization/broker summaries are injected into the digital twin context for Chief of Staff tasks that opt into it with **Include Digital Twin** in the task form.

---

## 1. Run and Manage Software (App Management & Dev Tools)

Manage local applications, terminal environments, system resources, and developer integrations. See [optional features](../README.md#optional-features) for enablement and defaults.

| Surface / Page | Route(s) | Key Capabilities & Workflows | Related Guides |
|---|---|---|---|
| **Dashboard** | `/` | System overview, active agent count, PM2 process vitals, Quick Capture widget, fast jump to recent projects. | [ARCHITECTURE.md](../ARCHITECTURE.md) |
| **Instance App Icon** | `/settings/general` | Choose Classic, Amber Core, Jade Circuit, or Violet Orbit for this instance’s header, sidebar, browser tabs, and Home Screen shortcuts. On iPhone/iPad, remove and re-add an existing shortcut after saving to refresh its icon. | — |
| **Apps Manager** | `/apps`, `/apps/:id` | Managed app registry: launch, stop, restart processes, live process logs, environment variables, Git branch switcher, and per-app feature tabs. | [PM2.md](../PM2.md) |
| **App Templates & Scaffolding** | `/templates` | Pre-configured starter stacks (React, Vite, Node, Python) and interactive project scaffolding. | [App Wizard](./app-wizard.md) |
| **PortOS Submodules** | `/apps/portos-default/submodules` | Git submodule management for PortOS and managed repositories, submodule update checks, and recursive synchronization. | [CONTRIBUTING.md](../../CONTRIBUTING.md#development-setup) |
| **Web Shell** | `/shell` | Browser-based interactive terminal multiplexer for host command execution and active debugging. | — |
| **Process Manager** | `/devtools/processes` | Real-time PM2 process table, status inspection, memory/CPU usage, and manual process restarts. | [PM2.md](../PM2.md) |
| **Security Camera** | `/security` | Live webcam and microphone monitor with audio level meter, device selection, and a feed that can route host microphone audio to the speakers. | — |
| **System Resources & Health** | `/system-resources/overview`, `/system-resources` | Host-level operational signals, CPU/RAM utilization, disk thresholds, top processes, and running build/commit hash validation. | [METRICS.md](../METRICS.md) |
| **Storage Report & Disk Cleanup** | `/system-resources/storage` | Comprehensive disk usage breakdown, cache directory inspection, AI-assisted cleanup triage, and temporary artifact removal. | [STORAGE.md](../STORAGE.md) |
| **Active Queues** | `/system-resources/queues` | Live inspection of background job queues (media renders, agent tasks, batch jobs), queue prioritization, and cancellation. | — |
| **Uploads Staging** | `/uploads` | File upload manager and staging directory for media, documents, and datasets. | — |
| **Action History** | `/devtools/history` | Process History shows PM2 actions and commands. The read-only Operator Ledger tab shows operator and automated actions with filters and expandable recorded details. | — |
| **Loops** | `/loops` | Run an agent prompt at a configured interval. Choose a provider, inspect iteration output, and stop or resume the loop. | — |
| **Code & Script Runner** | `/devtools/runner` | Ad-hoc code execution environment and script runner for quick operational utilities. | — |
| **GitHub Integration** | `/devtools/github` | Pull request tracking, open issue triage, commit log browsing, branch switching, and upstream synchronization. | [GITHUB_ACTIONS.md](../GITHUB_ACTIONS.md) |
| **JIRA Sprint Manager & Reports** | `/devtools/jira`, `/devtools/jira/reports` | Optional. Disabled until configured or explicitly enabled in Settings → Features. JIRA sprint planning, active board triage, backlog management, velocity metrics, and sprint burndown reports. | [JIRA Sprint Manager](./jira-sprint-manager.md) |
| **DataDog Monitoring** | `/devtools/datadog` | Optional. Disabled until configured or explicitly enabled in Settings → Features. APM dashboard, service error tracking, latency metrics, and synthetic monitoring. | — |
| **GSD Project Planning** | `/cos/gsd`, app tab | Optional. Disabled by default. "Get Stuff Done" hierarchical milestone tracking, project breakdown, and execution roadmaps. | — |
| **Browser Control** | `/browser` | Persistent managed Chrome instance over Chrome DevTools Protocol (CDP) for automated web extraction, UI testing, and assisted browsing. | [Browser Management](./browser.md) |
| **Image Cleaner** | `/devtools/image-clean` | Strips metadata, C2PA, and Content Credentials from images; Sharp-based image optimization and denoising. | — |
| **Video Downloader** | `/devtools/video-download` | Video and audio capture from YouTube, X.com, and web links via `yt-dlp`. | — |
| **Quota Burn Automation** | `/devtools/quota-burn` | Autonomous batch worker designed to consume subscription-backed AI CLI quotas (Claude Code, Codex, Grok, Antigravity) before reset windows expire. | [QUOTA-BURN.md](../QUOTA-BURN.md) |
| **Workspace Contexts** | `/workspace-contexts` | Fast workspace switcher restoring working Git branches, active shell sessions, task queues, and editor state. | — |
| **API Explorer** | `/api-reference/catalog` | Native HTTP catalog, OpenAPI Internal/Exposed inventory, Socket.IO event catalog, and Agent Tools MCP semantic tool catalog. | [API.md](../API.md), [API Tool Contract](../API_TOOL_CONTRACT.md) |
| **Autofixer & Self-Healing** | `/settings/autofixer` | Background watchdog detecting PM2 process crash loops and executing self-healing diagnostic repair loops. | [Autofixer](./autofixer.md) |

---

## 2. Delegate Work to Agents (Chief of Staff & AI Delegation)

Submit tasks, manage durable autonomous agents, schedule recurring automations, and govern AI capabilities.

| Surface / Page | Route(s) | Key Capabilities & Workflows | Related Guides |
|---|---|---|---|
| **Chief of Staff Tasks** | `/cos/tasks` | Task dispatch queue, priority scheduling (HIGH, MEDIUM, LOW), auto-execution vs user approval gates, task context preparation, and learning ETAs. | [Chief of Staff](./chief-of-staff.md) |
| **Agent Runs & Feedback** | `/cos/agents` | Live streaming agent output, token counts, transcript inspection, and durable rating/feedback collection for continuous learning. | [Chief of Staff](./chief-of-staff.md) |
| **Schedule Timeline & Workflows** | `/cos/schedule/timeline`, `/cos/schedule` | Visual Gantt-style schedule editor showing launch order, task dependencies, concurrency limits, and cron schedules. | [Chief of Staff](./chief-of-staff.md) |
| **Operational Briefings & Digest** | `/cos/briefing`, `/cos/briefing/digest` | Morning briefings of operational signals, system alerts, pending approvals, and end-of-day accomplishment rollups. | [GOALS_OPERATIONAL.md](../GOALS_OPERATIONAL.md) |
| **CoS Health & Diagnostics** | `/system-resources/overview`, `/cos/jobs` | Process-supervisor checks (Run check), PM2 worker telemetry, background maintenance jobs, and queue diagnostics. | [Chief of Staff](./chief-of-staff.md) |
| **Learning** | `/cos/learning` | Task duration models, success rate metrics, and category learning curves. | — |
| **Persistent Mind** | `/cos/mind` | Resident long-term conversational AI agent with persistent context memory, annotation support, and continuous system oversight. | [Agent Tools (MCP)](./agent-context.md), [Persistent Mind](./persistent-mind-continuous-play.md) |
| **Mind Tools Governance** | `/cos/mind?panel=tools` | Fine-grained tool permission controls, MCP context disclosure settings (metadata-only vs redacted summaries), and semantic action grants. | [Agent Tools (MCP)](./agent-context.md), [Agent Skills](./agent-skills.md) |
| **Feature Agents** | `/feature-agents` | Persistent objectives with calendar-scheduled runs using the shared day/time and advanced cron picker. Existing interval and continuous schedules stay intact. Each run uses its own worktree and the managed app’s task delivery defaults. | — |
| **Review Hub** | `/review` | Centralized triage inbox for agent-generated diffs, pull request reviews, approval requests, and code quality findings. | — |
| **AI Providers & Model Runner** | `/ai/presets` | Multi-provider configuration supporting CLI agents (Claude Code, Codex, Antigravity, OpenCode), cloud APIs (OpenAI, Anthropic, Gemini, Grok), and local endpoints (Ollama, LM Studio, vLLM, SGLang). | [Claude on Ollama](./claude-ollama.md) |
| **Fleet LLM Setup** | `/ai/fleet` | Connect this install to a dedicated model server on a PortOS peer. Configure providers to send requests directly to that host. | [Dedicated LLM Host](./fleet-llm-host.md) |
| **Prompt Manager** | `/prompts` | Reusable prompt template library, variable substitution engine, prompt versioning, and auto-upgrade migrations. | [Prompt Manager](./prompt-manager.md) |
| **Runs & Run Events Ledger** | `/cos/runs`, `/cos/runs/events` | Comprehensive ledger of past and in-flight AI runs, lifecycle event replay, and orphaned process recovery. | — |
| **Code Reviewers** | `/models/code-reviewers` | Configure reviewer chains, model settings, and when a review stops. Enable goal-fidelity review to add a note to each eligible successful agent run saying whether its diff meets the original task; the note never changes the run's outcome, and an optional follow-up can file an issue or queue an investigation for a finding. | [Chief of Staff](./chief-of-staff.md) |

---

## 3. Create Stories, Media, Music, and Games (Create Suite)

An end-to-end creative production suite for authors, worldbuilders, filmmakers, musicians, and game developers.

| Surface / Page | Route(s) | Key Capabilities & Workflows | Related Guides |
|---|---|---|---|
| **Start a Story** | `/start-story` | Creative onboarding on-ramp: choose between guided story building, Writers Room prose, FableLoom branching narrative, or manuscript import. | — |
| **Story Builder** | `/story-builder` | Step-by-step guided story wizard: concept ideation, universe attachment, character arc design, reader emotional mapping, and episode outlines. | — |
| **Writers Room** | `/writers-room` | Focused Markdown prose studio: version history, structural analysis, emotional roadmaps, and timed sprint exercises ("write for 10"). | [Writers Room](./writers-room.md) |
| **Writers Room Guide** | `/writers-room/guide` | Craft reference guide: word count standards (flash fiction to epic novel), length targets, and narrative pacing rules. | [Writers Room](./writers-room.md) |
| **Authors Management** | `/authors` | Author personas, bylines, pen names, distinct literary writing styles, and cover metadata. | — |
| **FableLoom** | `/fableloom` | Interactive branching fiction engine: visual story graph editor, choice tree logic, intent routing, and node-based reader. | — |
| **Manuscript Importer** | `/importer` | Ingests external manuscripts, screenplays, novels, and comic scripts to extract characters, locations, lore, and structural scenes. | — |
| **Series Pipeline** | `/pipeline` | Multi-issue/episode production tracking, comic script staging, storyboard generation, and visual prompt conditioning. | — |
| **Editorial Checks** | `/pipeline/editorial-checks` | Deterministic and LLM-assisted linting for exposition dumps, character naming collisions, pacing flaws, and continuity drift. | — |
| **Series Continuity Bible** | `/pipeline` | Canon facts ledger, timeline verification, prop and wardrobe tracking, and character knowledge-leak prevention. | — |
| **Voice Fingerprint** | `/pipeline` | Prose style analytics: sentence rhythm, syntactic complexity, register consistency, and vocabulary outlier detection across chapters. | — |
| **Prose Series Export** | `/pipeline` | Compile engine outputting formatted ePub, trade paperback interior PDF (custom trim sizes, front matter, TOC), and print-ready bundles. | — |
| **Universes & Canon** | `/universes`, `/universes/:id` | Worldbuilding bibles: sci-fi/fantasy lore, style templates, canon entries, characters, settings, and visual consistency anchors. | — |
| **Creative Catalog** | `/catalog`, `/catalog?settings=1` | Searchable relational entity database (characters, places, objects, lore, scenes) with vector search and taxonomy management. | [STORAGE.md](../STORAGE.md) |
| **Casting** | `/catalog/casting` | Manage reusable characters and their forms, visual references, and relationships to universe canon. | [Catalog Creative Primitives](./catalog-primitives.md) |
| **Environments** | `/catalog/environments` | Manage reusable locations and set references for creative projects. | [Catalog Creative Primitives](./catalog-primitives.md) |
| **Objects** | `/catalog/objects` | Manage reusable props and objects with visual references and links to canon. | [Catalog Creative Primitives](./catalog-primitives.md) |
| **Catalog Ingest** | `/catalog/ingest` | Paste unstructured scraps, scenes, or notes to automatically extract structured catalog ingredients. | — |
| **Mood Boards** | `/mood-boards` | Collect visual references, generate more images from saved descriptions, and retry failed generations. Combine the board’s visual direction into a prompt or render a poster from it. Extract taste measures the pinned images and builds a reference kit: the components, textures, type, and motion that look is made of, plus the palette and one full composition, as a reference for HTML animations and other work in the look. Refine demo sends that demo, the pins you pick, an optional reference image, and your instructions to any enabled provider, including CLI and TUI agents, and rebuilds the demo from the answer. | — |
| **Media Gen (Image & Video)** | `/media`, `/media/image`, `/media/video` | Local and federated text-to-image (Stable Diffusion, FLUX, MFLUX) and text-to-video (LTX-Video, MiniMax H3) generation. | [Local image model setup](#local-image-model-setup), [Video generation](./video-generation.md) |
| **Media History & Timeline** | `/media/history`, `/media/timeline` | Asset gallery, multi-track video timeline editor, clip trimming, audio overlay, and video stitching. | — |
| **Image Annotation** | `/media/annotate` | Canvas drawing, sketch-over, visual markup, and region labeling for image conditioning. | — |
| **Media Collections** | `/media/collections` | Visual asset organization, project stacks, and media albums. | — |
| **Code Animation** | `/code-animation`, `/code-animation/gallery`, `/code-animation/production` | Generate and preview code-driven animation, then render it to video. Production supports building films across multiple shots. | [Code Animation Packages](../CODE_ANIMATION_PACKAGES.md) |
| **HTML Pages** | `/html-pages`, `/html-pages/runs`, `/html-pages/gallery` | Generate standalone web pages from the same briefs across models and compare the rendered previews side by side. | — |
| **Decks** | `/decks` | Design playing or tarot cards from a shared style guide. Write or generate each card’s prompt and render cards individually or as a deck. | — |
| **3D Meshes & Three.js** | `/3d`, `/3d/threejs` | Neural image-to-3D mesh generation (TRELLIS, Pixal3D), Blender models built from Python with checked GLB builds (`/3d/blender/:id`), and procedural Three.js 3D model generation with interactive WebGL preview. | [Procedural Three.js](#procedural-threejs), [Blender Models](./blender-models.md) |
| **Game Studio & Sprites** | `/game`, `/sprites` | 2D game asset creation: 8-directional sprite sheets, animation tracks (walk cycles, idle, actions), atlas compilation, and game asset bundles. | [Sprite Export Contract](./sprite-export-contract.md) |
| **Music Studio & Designer** | `/music`, `/music/generate` | Local and federated AI music synthesis (Ace-Step, AudioLDM, MusicGen, MiniMax Music 3), plus Gemini's Create music through the signed-in PortOS Browser (engine **Gemini app (web, Google account)**: Standard or Short length, each track counts against that Google account), prompt enrichment, lyric generation, and reference-track style matching. | [Music Renderer Benchmarks](./music-renderer-benchmarks.md), [Federated Media Providers](../FEDERATED_MEDIA_PROVIDERS.md) |
| **Music Catalog** | `/music/artists`, `/music/albums`, `/music/tracks` | Virtual artist personas with press & submission profiles for festival forms, discographies, album cover art, tracklists, and audio streaming player. | — |
| **Rounds & Rounds Guide** | `/rounds`, `/rounds/guide` | Composition and learning tool for a cappella musical rounds, multi-part vocal harmonies, lead sheets, and solfège notation. | — |
| **SongBook** | `/songbook` | Interactive chord charts, guitar tablature, lyric repertoire, and auto-scrolling practice sheet music. | — |
| **Creative Director** | `/creative-director` | Multi-scene episodic video production orchestrator: turn briefs into treatments, storyboards, render plans, and completed episodes. | — |
| **Creative Commissions** | `/creative-commission` | Standing briefs and scheduled/nightly autonomous media generation aligning with personal taste profiles and feedback. Select **New Commission** to choose **Daily Synth Sketch** (starts paused) or start from scratch. Remove failed or skipped run records with no output from the commission’s history. A universe and/or mood board can be picked as the style source: each run loads its style tags and reference images as the Creative Director's art-direction base, attaches those images to vision scene evaluation, and conditions local image renders on them. | — |
| **Music Video Studio** | `/music-video` | Develop a music video from song and storyboard through shots and final render. Work step by step or start with one prompt in Autonomous, then prepare a release kit from the approved render. | [Music Video](./music-video.md) |
| **Sharing & Conflict Resolution** | `/sharing`, `/sharing/duplicates`, `/sharing/conflicts` | Collaborative asset exchange via cloud storage buckets (Google Drive, Dropbox, iCloud, Syncthing) with duplicate reconciliation and conflict recovery journals. | — |

In **HTML Pages → Create → Challenge**, **The Last Resort: fixed benchmark** sends the same locked *The Last Resort* prompt to each selected model, with no planning request. **The Last Resort: variations** asks each model to write a production brief from the same editable Last Resort seed, then sends that brief in a fresh request to the same model. **Animated story: model directs** does the same from a free-form seed. A failed Director request is recorded without substituting a render. Open **Prompt and plan** on a result to inspect or copy the exact messages. Runs saved under the previous fixed benchmark, *Last Light at Relay Nine*, still show that challenge’s label.

**Code Animation → Benchmark task** starts the Last Resort tasks without retyping the brief. **Length** picks 30 (default), 60, 90 or 150 seconds; each length has its own timed brief, so every model in a comparison gets the same film. `GET /api/code-animation/tasks` lists them. `POST /api/code-animation/tasks` with `taskId` `story-baseline-v5` or `story-last-resort-variations-v4`, optional `durationSec` (30, 60, 90 or 150; default 30), plus `models` and/or `routes`, queues the HTML Pages story run. Agents call `code_animation_list_tasks` and `code_animation_start_task`. The schedule card **Last Resort benchmark** (`code-animation-benchmark`) queues the fixed brief for the provider and model on that card; set `taskMetadata.codeAnimationBenchmark.taskId` to `story-last-resort-variations-v4` for the variation seed. Schedules saved with the 150-second ids (`story-baseline-v3`, `story-last-resort-variations-v2`) run the 150-second cut of the current story, and schedules saved with the v4 ids (`story-baseline-v4`, `story-last-resort-variations-v3`) run the current story at their saved length. The model chooses the music (`web-audio`, `supercollider`, or `portos-music`) and declares it as `window.__MUSIC_CHOICE__`. Walzer is listed as a placeholder and is not a tool yet. Picture stays procedural code. Music tools are allowed under the provider policy. Catalog, image, and video tools are refused. `renderAudio()` still returns the whole stereo WAV, embedded in the document, so the sandboxed preview plays offline. The fixed cut (`story-baseline-v7-<n>s`) echoes the shelter of a ruined arch in a blue bowl held over two children. The final fifth follows one flower from release to catch to gift. Variations (`story-last-resort-variations-v6-<n>s`) invent their own protective gesture and show how it changes. Previous cuts remain readable in history. No person appears before the village. The whole film keeps one look: the drone's view is a steep look straight down in the same drawing style and grade, with no filter, miniature effect, lock boxes, labels or confidence numbers. Stored v4 runs (`story-baseline-v4-<n>s`, `story-last-resort-variations-v3-<n>s`), whose drone view was a separate tilt-shift miniature, keep their brief and are labeled v4. Stored `story-baseline-v3` and `story-last-resort-variations-v2` runs stay the 150-second cuts, and `story-baseline-v2` and `story-last-resort-variations` runs stay the 50-second cuts; each is labeled that way. Relay Nine (`story-baseline-v1`) stays 50 seconds too.

**Creative mode** is Generate animation and any agent call to `code_animation_use_tool` with asset mode `creative`. It may use the music studio (`music_create`, `music_analyze`, `music_import_suno`), Cast & Sets catalog items (`catalog_search`, `catalog_create`, `catalog_load`, `catalog_sheet`), and image or video generation. Those calls go through the existing music, catalog, and media-queue services. The Last Resort benchmark uses asset mode `music`: the same music tools, and a refusal (`ASSET_MODE_FORBIDDEN`) for catalog, image, and video. A pure-code run refuses every creative tool. `GET /api/code-animation/tasks` lists the tools beside the tasks. The results list on HTML Pages shows the music choice parsed from the document.

**Creative provider policy** defaults to **local and free**: Codex, LTX (`local` video), Grok Build and Grok Imagine, Gemini on the signed-in account, local models, and local music engines. Suno, fal, Higgsfield, Runway, the xAI API, and other metered APIs are paid. Classification lives in `server/lib/codeAnimation/providerPolicy.js`. The install setting is `settings.creativeProviders.policy` (`local-free` or `allow-paid`). A run may override it with `providerPolicy` on the benchmark, Generate, the soundtrack, a production stage run, or a creative tool. Code Animation authoring and any media job that carries the policy are refused on the server when a paid provider is not allowed.

The Last Resort fixed benchmark and its variations ask for a 30, 60, 90 or 150-second film. The **Task library** on HTML Pages and on Code Animation's benchmark panel shows every built-in brief and lets you save your own tasks: a title, a length from 5 to 300 seconds, and either a locked brief every model gets as written or a seed each model directs from. Your tasks are kept in `data/html-story-tasks.json`, and a run keeps a copy of the task it ran. The model chooses the music and the picture stays procedural. Animated story: model directs, and stored 50-second Last Resort and Relay Nine runs, stay at 50 seconds; stored 150-second Last Resort runs keep their length. Open the preview full size and press **Play** on the cassette: the player plays the film's own soundtrack and draws its frames, and hides any controls an older film drew for itself. The mechanical HTML checks are not a film score: compare story clarity, visual quality, the music choice, and whether the sound and picture land together. PortOS does not capture or export an MP4 from these runs.

HTML Pages offers OpenCode MTPLX when the configured binary advertises the restricted `run --pure` recipe. OpenCode 2.4.2 requires choosing MTPLX from **Installed on this machine** or using another compatible provider. Saved runs using an incompatible CLI show the compatibility error when resumed.

To finish a Creative Director Video draft with motion graphics, enable **Finish with authored graphics and transitions** in the draft and choose a soundtrack or silent audio. After accepting the shots, open **Composition**, choose a code authoring provider and model, then generate a preview. With beat snapping enabled, soundtrack analysis sets the interior cut frames. Set a project film look and optional shot overrides before generating or regenerating. Preview with audio before accepting. The accepted render moves through the saved cut review checkpoints and appears in Media History, without a Music Video project.

---

### Procedural Three.js

Select a primary gallery image in **Create → Three.js Models**, then choose
an image-capable provider and model. Add up to five optional reference views
with roles. The primary image determines identity and color. Review
single-view limitations, inspect the assembly with orbit, explode and
part picking, then refine if needed. Clear the reference list explicitly
to remove it on refinement. A missing source image or insufficient provider
attachment capacity stops the request.

PortOS validates declarative scene data before rendering it. Download or
copy the generated `THREE.Group` factory to reuse the assembly. The exported
animation player runs from the host's render loop using `update(deltaSeconds)`.
Scrubbing is silent and playback can deliver cue IDs to an optional host
callback. For neural mesh installation, use the separate
[3D runtime profiles](../RUNTIME_LOCKS.md#native-3d-profiles).

### Local image model setup

Select a model in **Create → Media Gen** (**Image**, **Local** mode at `/media/image`) and follow its runtime status actions.

| Model | Setup | Supported inputs |
| --- | --- | --- |
| FLUX.3 Klein | Install or repair its dedicated runtime. Requires Apple Silicon, macOS 14+, `uv`, and 32 GB unified memory. Q4, Q6, and Q8 checkpoints download separately. Review the [weight license](https://huggingface.co/black-forest-labs/flux-3-image-klein/blob/main/LICENSE.md). | Text and up to ten edit references. Federated edits allow up to eight. |
| MOSS Image SFT Preview | Install the Swift runtime, then download or repair the 27.2 GB weights. Requires arm64 macOS 26+, Swift 6.3+, Apple's Metal compiler, and 48 GiB unified memory. Allow 10 GiB of build space in addition to the weights. | Text with optional negative prompts, up to 4,096 prompt tokens including the template. |
| Qwen-Image 2.1 | Install or repair the shared FLUX.2 image runtime. Weights load on demand. Review the [model terms](https://huggingface.co/Qwen/Qwen-Image-2.1). | Text, an optional Init Image, and up to ten image inputs total. Prompt for an alpha channel when you want transparent PNG output. |

## 4. Personal Knowledge, Life Modeling, Identity, & Health

Capture thoughts, build personal memory graphs, model your identity and taste, protect private data, and monitor physical vitality.

| Surface / Page | Route(s) | Key Capabilities & Workflows | Related Guides |
|---|---|---|---|
| **Brain Inbox & Notes** | `/brain/inbox`, `/brain/notes` | Universal thought capture, AI classification (People, Projects, Ideas, Admin), confidence scoring, note editor, and GTD reviews. | [Brain System](./brain-system.md) |
| **Brain Links & Repo Ingest** | `/brain/links` | Link vault with automated malware scanning, web clipping, and repo study triggers. | [Brain System](./brain-system.md) |
| **YouTube Transcripts & Ingest** | `/brain/config`, `/brain/youtube` | Captures YouTube video transcripts (collapsing auto-caption repetition), downloads audio/video, mirrors markdown to Obsidian, and syncs watch history. | [Brain System](./brain-system.md) |
| **Feeds & RSS** | `/brain/feeds` | RSS/Atom feed reader, article capture, and knowledge extraction. | — |
| **Knowledge Graph** | `/brain/graph`, `/wiki/graph` | Interactive visual graph of entities, tags, and cross-document semantic links. | — |
| **Daily Log & Digest** | `/brain/daily-log`, `/brain/digest` | Daily markdown journaling, automated daily summaries, and weekly GTD-style reviews. | [Brain System](./brain-system.md) |
| **Rapid Reader** | `/rapid-reader` | RSVP (Rapid Serial Visual Presentation) speed-reading engine with adjustable WPM and focal point markers. | — |
| **Trust & Verification** | `/brain/trust` | Audit trail of AI classification decisions and source credibility records. | [Brain System](./brain-system.md) |
| **Third-Party Import** | `/brain/import` | Ingests ChatGPT and OpenAI export archives into structured Brain memory. | — |
| **Activity Timeline** | `/timeline` | Explore machine-local activity by date, source, and hour. Load earlier events, inspect event details and linked contacts, or search across days. | — |
| **Tribe Relationship Manager** | `/tribe` | Dunbar-number social network management, relationship health scores, care cadence reminders, and contact resolution. | — |
| **Multi-Scale Calendar** | `/calendar/*` | Time management across Agenda, Day, Week, Month, and Lifetime perspectives, periodic reflection reviews, external sync (iCal/CalDAV/Google), and a one-click **Join meeting** action on event details for Google Calendar events that carry a conference link. | [Google Workspace access](./google-workspace-access.md) |
| **Digital Twin Profile & Identity** | `/digital-twin/overview`, `/digital-twin/identity`, `/digital-twin/autobiography`, `/digital-twin/personas`, `/digital-twin/taste`, `/digital-twin/goals` | Core identity attributes, autobiography, dynamic personas (professional, casual, creative), quantified aesthetic taste, and personal goals. | [Digital Twin](./digital-twin.md) |
| **Twin Presence & Avatars** | `/digital-twin/appearance`, `/digital-twin/avatar-bio`, `/digital-twin/voice` | Visual appearance reference photos, live avatar bios (HeyGen, Tavus, Simli, ElevenLabs), and comparative spoken-vs-written voice fingerprinting. | [Digital Twin](./digital-twin.md) |
| **Personality & Assessment** | `/digital-twin/personality`, `/digital-twin/test` | Big Five (OCEAN) quantitative trait scoring, values hierarchy, model sycophancy comparison radar, and automated behavioral test suites. | [Digital Twin](./digital-twin.md) |
| **Knowledge Sources & Interviews** | `/digital-twin/documents`, `/digital-twin/interview`, `/digital-twin/enrich`, `/digital-twin/import`, `/digital-twin/accounts` | Soul document manager (`SOUL.md`, `VALUES.md`), interactive AI-driven life interviews, enrichment questionnaires, and external data imports (Goodreads, Spotify, Letterboxd, iCal). | [Digital Twin](./digital-twin.md) |
| **Ask Yourself & Character Chat** | `/ask`, `/character` | Conversational reflection interface allowing you to chat directly with your modeled digital twin or authored characters. | [Digital Twin](./digital-twin.md) |
| **Legacy Bundle & Time Capsule** | `/digital-twin/legacy`, `/digital-twin/time-capsule`, `/digital-twin/export` | Portable, self-contained legacy archive bundle, time capsule snapshots, and PDF summaries. | [Digital Twin](./digital-twin.md) |
| **Privacy Center Overview** | `/privacy/overview` | PII exposure summary, personal data inventory, and strict machine-local isolation gates. | [Privacy Center](./privacy-center.md), [Privacy ADR](../decisions/2026-08-08-privacy-records-machine-local.md) |
| **PII Encrypted Vault** | `/privacy/vault` | Encrypted-at-rest vault for sensitive identity numbers (passports, SSNs, financial IDs, private addresses). | [Privacy Center](./privacy-center.md) |
| **Organizations Registry** | `/privacy/organizations` | Catalog of third-party institutions holding personal data, tracking data retention policies and account numbers. | [Privacy Center](./privacy-center.md) |
| **Changes Workflow** | `/privacy/changes` | Change-of-address and contact update tracking matrix across all registered organizations. | [Privacy Center](./privacy-center.md) |
| **Data Brokers Registry** | `/privacy/brokers` | Removal tracking and opt-out status for people-search sites and data aggregators (CCPA/GDPR). | [Privacy Center](./privacy-center.md) |
| **Cross-Domain Insights & Goals** | `/insights/*`, `/goals/list`, `/goals/tree` | Correlation engine linking genetics, chronotype, lifestyle, aesthetic taste, and hierarchical goal trees with alignment scorecards. | [Digital Twin](./digital-twin.md) |
| **Health & Biomarkers (MeatSpace)** | `/meatspace/*` | Personal vitals, blood biomarker panels, lifestyle tracking, biological age computation, substance logging (alcohol, nicotine), and 23andMe genomic marker analysis (117 curated SNPs across 32 categories). | [POST](./post.md) |
| **Clinician Health Export** | `/meatspace/export` | Generation of doctor-ready clinical PDF health summaries. | — |
| **MortalLoom Sync** | `/settings/mortalloom` | Longevity modeling and iCloud HealthKit synchronization. | — |

---

## 5. Cognitive Training (POST — Power On Self Test)

A daily cognitive training and self-test system designed to build and measure cognitive endurance, verbal fluency, and executive control.

| Surface / Drill Domain | Route(s) | Key Capabilities & Workflows | Related Guides |
|---|---|---|---|
| **POST Launcher & Library** | `/post/launcher`, `/post/explore`, `/post/plan` | 5-minute daily training sessions, custom study curriculum, and exploratory drill catalog. | [POST System](./post.md) |
| **Mental Math** | `/post/launcher` | Timed mental arithmetic: doubling chains, serial subtraction, multiplication, powers, and numerical estimation. | [POST System](./post.md) |
| **Memory Builder & "The Elements"** | `/post/memory`, `/post/memory/elements/*` | Progressive recall training for structured texts and poetry; dedicated module for Tom Lehrer's "The Elements" (flash cards, lyric recall, and learn modes). | [POST System](./post.md) |
| **Morse Code (CW) Trainer** | `/post/morse/*` | Koch method audio decoding, audio-only head copy, straight-key keyboard transmission, and visual reference charts (binary tree, symbol length, alphabet table). | [POST System](./post.md) |
| **Rhetoric & Prose Meter** | `/post/rhetoric/*` | Iambic pentameter rhythm calibration, rhetorical figure generation (diacope, chiasmus, progressia), and divergent angle brainstorming. | [POST System](./post.md) |
| **Wordplay & Verbal Agility** | `/post/wordplay/*` | Compound word chains, linking bridge words, pun & double-meaning generation, and idiom domain-twisting. | [POST System](./post.md) |
| **Cognitive & Executive Control** | `/post/launcher` | Deterministically scored drills: N-back, digit span, Stroop effect, Schulte tables, mental rotation, reaction time, Task Switching, Go/No-Go inhibition, and Flanker control. | [POST System](./post.md) |
| **Progress & Session History** | `/post/progress`, `/post/progress/sessions` | Accuracy trends, response speed analytics, streak tracking, and session attempt logs. | [POST System](./post.md) |

---

## 6. Communications, Voice, Social, & Spatial UI

Unified communication channels, local voice assistant, community stewardship, and 3D spatial navigation.

| Surface / Page | Route(s) | Key Capabilities & Workflows | Related Guides |
|---|---|---|---|
| **Comms Inbox & Drafts** | `/messages/inbox`, `/messages/drafts`, `/messages/sync` | Inbox for Gmail, Outlook, Teams, Telegram, Slack, Signal, WhatsApp and iMessage accounts. AI triage currently covers Outlook and Teams; email and supported bridge replies remain drafts until reviewed. WhatsApp is receive-only. | [Messages Security](./messages-security.md), [Google Workspace access](./google-workspace-access.md) |
| **iMessage Sync & Contacts** | `/messages/imessage`, `/messages/imessage?settings=1`, `/messages/contacts` | Local macOS `chat.db` SQLite ingestion, sender identity resolution, spam filtering, and address book contact merging. | [Messages Security](./messages-security.md) |
| **Messages Setup** | `/messages/config` | Connect email and chat accounts, pair supported chat bridges, complete Gmail authorization, and configure how messages sync. | [Messages Security](./messages-security.md) |
| **Signal Integration** | `/messages/signal` | Read-only SQLCipher snapshot of the local Signal Desktop database, including committed WAL messages, into Tribe and the activity timeline. Fails setup instead of ingesting a partial copy when the bundled driver cannot capture a consistent view. | [Messages Security](./messages-security.md) |
| **Telegram notifications** | `/settings/telegram` | Configure the Telegram notification bot and forwarded notifications. | — |
| **X (Twitter)** | `/x` | Social channel monitoring, outreach staging, engagement diagnostics, and shadowban checks. | — |
| **Stacker News Stewardship** | `/stacker-news` | Community territory moderation, Bitcoin Lightning tipping, post review, and encrypted credential storage. | [Stacker News](./stacker-news.md) |
| **OpenClaw Operator Chat** | `/openclaw` | Optional. Disabled by default. Real-time interactive operator agent runtime with streaming sessions and persistent execution. | [OpenClaw Operator Chat](./openclaw-operator-chat.md) |
| **Evergreen Personal Wiki** | `/wiki/*` | Curated personal knowledge base with markdown editing, link graphs, and full-text search. | — |
| **Voice Mode & Voice Call** | `/settings/voice`, `/voice/call` | Hands-free voice assistant with continuous VAD (AudioWorklet), speech-to-text (Whisper local or Web Speech), local LLM orchestration, text-to-speech (Piper or Qwen3-TTS), full-duplex realtime speech-to-speech calls, barge-in support, and `ui_navigate` tool execution. | [Voice Mode](./voice.md) |
| **Ambient Display Mode** | `/ambient` | Fullscreen idle dashboard, ambient animations, system status ticker, and display screensaver. | — |
| **Eidoverse Worlds** | `/eidoverse` | Private, install-local 3D world for the human and Persistent Mind/CoS agents, with durable name-based identity, world history, deterministic PortOS resource projection, and governed world augmentation. | [Eidoverse Worlds](./eidoverse.md) |
| **OpenWorld (retired compatibility surface)** | `/openworld`, `/city` | Historical Three.js / React Three Fiber world; legacy routes redirect to Eidoverse so existing bookmarks remain usable. | [Eidoverse Worlds](./eidoverse.md) |

---

## 7. System Infrastructure, Local Models, & Federation

Local AI model acceleration, multi-machine peer federation, storage classification, backup, and security.

| Surface / Area | Route(s) | Key Capabilities & Workflows | Related Guides |
|---|---|---|---|
| **Local LLM Runtimes** | `/models/llms-runtimes` | Manage Ollama, LM Studio, llama-server, MTPLX, Slotstream, Splash, and mkserve. Find vLLM and SGLang setup in AI Providers. | [MTPLX](./local-llm-runtimes.md#mtplx-on-apple-silicon), [Slotstream](./slotstream.md), [Splash](./splash.md), [mkserve](./mkserve.md) |
| **Model Library** | `/models/llms` | The Ollama / LM Studio weights catalog — find, install, compare, and remove models — plus the Abuse Guard classifier at `/models/llms/abuse`. | [Claude on Ollama](./claude-ollama.md) |
| **Decision Classifiers** | `/models/decision-classifiers` | Answer closed-set questions locally in place of a chat call. One switch turns automated integrations on or off. It is on by default and does nothing until an engine is installed and ready: a classifier answers only when the switch is on, an engine that may answer is installed, and that engine is ready. The page states which of the three is missing. The page names the engine recommended for this machine: Jev for accuracy and Laya-MLX for speed on Apple Silicon. Installing an engine and scoring by hand work with the switch off. Settings › Software lists both engines and Prompt Guard with their install state. | [Decision classifier setup](../JEV_SETUP.md) |
| **Speculative Decoding** | `/models/llms-runtimes` | Accelerated token generation using DSpark, DFlash 2, and MTPLX speculative drafting pairs. | [DFlash2 & DSpark](./local-llm-runtimes.md#speculative-decoding-in-llama-server), [MTPLX](./local-llm-runtimes.md#mtplx-on-apple-silicon), [RTX 3090 vLLM](./local-llm-runtimes.md#vllm-on-rtx-3090), [SGLang Qwen](./local-llm-runtimes.md#sglang-on-hopper-or-blackwell) |
| **Embeddings Management** | `/models/embeddings` | Local text embedding models (Nomic, Ollama) and pgvector semantic index configuration. | [STORAGE.md](../STORAGE.md) |
| **LoRAs** | `/models/loras` (`/models/training` redirects here) | Supported LoRA adapter discovery and inference management, Civitai downloads, and removal of retired LoRA training datasets and runs. LoRA training is retired. | [Data Maintenance](../DATA_MAINTENANCE.md) |
| **Media Models Storage** | `/models/media` | Hugging Face cache management and storage inspection for image/video diffusion models. | — |
| **Model Status & VRAM** | `/models/status` | Live resident VRAM/RAM inspection, model unloading, and memory optimization. | — |
| **Performance Benchmarks** | `/models/performance` | Automated throughput measurement (tokens/sec, chars/sec, TTFT) across models and engines. | — |
| **Subscription & AI Usage** | `/devtools/usage` | Check subscription usage and review AI sessions, tokens, and trends by provider or model. | [Federated Usage Metrics](../decisions/2026-09-01-federated-usage-metrics.md) |
| **LLM Playground** | `/local-llm/playground` | Side-by-side prompt testing, latency benchmarking, and model evaluation. | — |
| **3D Neural Runtimes** | `/models/3d` | TRELLIS and Pixal3D image-to-3D on-device installation and diagnostics. | [3D runtime setup](../RUNTIME_LOCKS.md#native-3d-profiles) |
| **Instances & Peer Federation** | `/instances`, `/settings/sharing` | Multi-install peer federation across Tailscale VPN, capability discovery, and federated media generation offloading. | [FEDERATED_MEDIA_PROVIDERS.md](../FEDERATED_MEDIA_PROVIDERS.md) |
| **Setup** | `/capabilities` | Check install readiness and see what still needs configuration before using PortOS features. | [Setup Guide](../SETUP.md) |
| **Docker containment** | `/settings/features` | Optional. Disabled by default. Enable Docker verification and configure profiles for untrusted install and test runs. | [Containment](../CONTAINMENT.md) |
| **PostgreSQL Datastore** | `/settings/database` | Mandatory local PostgreSQL datastore with pgvector extension, migrations, and storage classification contract. | [STORAGE.md](../STORAGE.md), [Postgres ADR](../decisions/2026-06-07-postgres-as-primary-datastore.md) |
| **Data Manager** | `/data` | Inspect installed data, open source records, manage backup archives, and clean up deleted records. | [Data Maintenance](../DATA_MAINTENANCE.md), [Backup & Restore](../BACKUP.md) |
| **Backup & Restore** | `/settings/backup` | Automated filesystem rsync snapshots and database dumps with point-in-time restore. | [BACKUP.md](../BACKUP.md) |
| **Security & Trust Model** | `/settings/security` | Opt-in instance password authentication, TLS certificates (`setup:cert`), Tailscale trust boundary, port allocation, and audit logs. | [SETUP.md](../SETUP.md), [PORTS.md](../PORTS.md), [REMOTE_DESKTOP.md](../REMOTE_DESKTOP.md) |

---

## 8. Repo-Study Mapping Guide (for Agents & Contributors)

Mapping external repositories to PortOS surfaces, and the evaluation principles for repo-study tasks, lives in [product-surfaces-repo-study.md](./product-surfaces-repo-study.md).
