# PortOS documentation

Start with the [quick start](../README.md) and [product surface map](features/product-surfaces.md). See the [project ethos](../ETHOS.md) for design commitments.

## Use PortOS

- [Install and configure PortOS](SETUP.md) covers first launch, private Tailscale access, HTTPS, and AI providers.
- [AI providers](AI_PROVIDERS.md) explains how harnesses, services, models, and presets fit together. See [model access](AI_PROVIDERS.md#model-access) for scoping provider catalogs, [model tiers](AI_PROVIDERS.md#model-tiers) for tier routing, and [Prompt Manager](features/prompt-manager.md) for reusable templates.
- [Digital Twin](features/digital-twin.md), [Brain](features/brain-system.md), [Privacy Center](features/privacy-center.md), and [operational goals](GOALS_OPERATIONAL.md) cover personal context, capture, and privacy.
- [Voice Mode](features/voice.md) covers voice setup, the call console, realtime calls, and FaceTime Audio.
- [Messages security](features/messages-security.md) and [Stacker News](features/stacker-news.md) cover comms channels and community moderation.
- [Film implementation](internal/film-implementation.md) maps where a film's state, saves and cut handoff live.
- [Writers Room](features/writers-room.md), [Film](features/film.md), [Blender Models](features/blender-models.md), [World Builder](features/world-builder.md), and [HTML compositions](HTML_COMPOSITIONS.md) cover drafting and reusable assets.
- [HTML Pages and Code Animation benchmarks](features/html-pages.md) covers model comparisons, the task library, and creative provider policy.
- [Catalog primitives](features/catalog-primitives.md) and [catalog ingest](features/catalog-ingest.md) cover shared creative entities.
- [POST](features/post.md) covers cognitive practice and benchmarks. [Eidoverse Worlds](features/eidoverse.md) and [Eidoverse video](EIDOVERSE_VIDEO.md) cover private world setup, visits, and video capture. [Eidoverse world upgrades](features/eidoverse.md#updating-eidoverse-with-older-world-saves) covers updating with older saves.
- [PortOS Synth](features/portos-synth.md) covers arranging, editing, comparing variations and exporting stems.
- [What a project bundle carries and leaves out](features/daw-bundles.md#what-a-bundle-carries-and-leaves-out) covers Film, DAW and Music Video bundles, and [DAW bundle details](features/daw-bundles.md) covers audio projects.
- [Music DAW](features/music-daw.md) arranges track takes and generated parts on one timeline, with mixing, undo and autosave.
- [Suno in Music Designer](features/suno-mcp.md) covers music creation, covers, and extensions without consuming download credits.
- [Music Video](features/music-video.md) walks through a project from brief and song to production. See [project voice-over](features/project-voice-over.md) for placing local dialogue in Music Video and Creative Director, [video generation](features/video-generation.md), [music renderer benchmarks](features/music-renderer-benchmarks.md), [local cinema packages](MUSIC_VIDEO_DCP.md) for DCP export, and the [artist submission profile](features/artist-submission-profile.md) for reusable press and festival materials.
- [Model Comparison](MODEL-COMPARISON.md) explains the catalog methodology. [Runway model options](RUNWAY_MODELS.md) covers hosted video model selection, and [Vivix model options](VIVIX_MODELS.md) covers Vivix credits, W1.2 video and the A1 avatar.
- [Footage Archive](features/footage-archive.md) covers offline catalog search, local clips, and agent access.
- [Prompt From Media](features/prompt-from-media.md) covers the opt-in native video pilot and synthetic test clip.

### Optional features

Enable [Docker containment](CONTAINMENT.md) in **Settings → Features**. It starts disabled.

[JIRA](features/jira-sprint-manager.md) and DataDog are disabled on unconfigured installs. Their features can turn on automatically when an integration is configured, or you can set them explicitly in **Settings → Features**.

[YouTube comment notifications](features/youtube-comment-notifications.md) can watch a channel for new published comments and replies.
[Act on X likes and bookmarks](features/x-saved-posts.md) watches your own X likes and bookmarks and triages each post into downloads, mood boards, style studies or software research.

[Google Workspace access](features/google-workspace-access.md) covers connecting Google Workspace accounts.

## Product direction

- [Project goals](../GOALS.md) describe the mission and strategic priorities.

## Operate an install

- [Troubleshooting](TROUBLESHOOTING.md) covers startup and runtime failures. Run `npm run doctor` to check installation prerequisites. See [Windows console flashing](WINDOWS_CONSOLE.md) and the [iTerm2 Shell view](ITERM.md) for platform-specific guidance.
- [Little Snitch review](features/little-snitch-review.md) explains how to review local network rules.
- [Back up and restore](BACKUP.md) covers PostgreSQL and filesystem recovery.
- [Self-update](SELF_UPDATE.md) explains updates for upstream and forked installs.
- [Storage](STORAGE.md) and [port assignments](PORTS.md) describe the local deployment.
- [Local LLM runtimes](features/local-llm-runtimes.md) covers MTPLX, vLLM, SGLang and llama-server, including Slotstream, Splash, mkserve, oMLX, and Claude Ollama. See [dedicated host setup](features/fleet-llm-host.md) for private fleet inference.
- [Stitch loop browser automation](features/stitch-browser.md) covers opt-in managed-app recommendations, connection health, native autonomy guards, and local attempt history.
- [App Wizard](features/app-wizard.md) registers or creates a managed app and explains its [update lifecycle](features/app-wizard.md#update-a-managed-app). See [managed-app forge accounts](MANAGED_APP_FORGE_ACCOUNTS.md) to configure a separate GitHub identity or [managed-app visitors](features/managed-visitors.md) to set up scoped visitor access.
- [Agent Tools (MCP)](features/agent-context.md) covers context access.
- [Self-improvement audits](features/self-improvement-audits.md) explains scheduled checks and Deep mode. The [development watchdog](features/development-watchdog.md), [Autofixer](features/autofixer.md), and [autonomous job reliability](features/autonomous-job-reliability.md) cover maintainer scans, crash recovery, and durable jobs.
- [Chief of Staff](features/chief-of-staff.md), [Persistent Mind](features/persistent-mind-continuous-play.md) (see [CPU-only local mind](features/grok-box-local-mind.md) and [Persistent Mind admin workspace](PERSISTENT_MIND_ADMIN_WORKSPACE.md)), and [peer administration](features/peer-administration.md) cover agent work and federation. [Tailcat peers](features/tailcat-peers.md) explains the private alternative for owned installs that cannot join your tailnet, and [federated media providers](FEDERATED_MEDIA_PROVIDERS.md) covers media offloading.
- [Overlapping scheduled issue batches](features/scheduled-claim-batches.md) explains how to run parallel GitHub claim batches within CoS agent limits.
- [Agent API keys](AGENT_API_KEY.md) and [ACP stdio adapter](ACP.md) cover terminal and editor agent integration.
- [Instance features](INSTANCE_FEATURES.md) covers optional feature toggles. [Browser management](features/browser.md), [Remote Desktop](REMOTE_DESKTOP.md), [the `METRICS.md` convention](METRICS.md) for a managed app's success metrics, and [data maintenance](DATA_MAINTENANCE.md) covers removing retired LoRA training data. The browser and Remote Desktop guides cover managed Chrome and VNC setup.
- [PM2 process management](PM2.md) covers starting, stopping and inspecting PortOS processes.
- [Decision classifiers](JEV_SETUP.md) covers local decision scoring setup and recovery for **Local Classifier** (`jev`) and **Fast Local Model** (`laya-mlx`).
- [Prompt Guard setup and recovery](PROMPT_GUARD_SETUP.md) covers Abuse Guard runtime checks. [SuperCollider](SUPERCOLLIDER.md) covers the Music Designer render runtime.
- [Codex usage preview](CODEX_USAGE_PREVIEW.md) explains how to check subscription accounting without changing the usage ledger. [Harness backup usage preview](DATA_MAINTENANCE.md#preview-usage-in-a-harness-backup) compares extracted Claude Code or Codex backups with active logs and saved usage.
- [Media operation controls](features/media-operation-control.md) covers status and cancellation for active media jobs, and retries after a busy hosted provider.

## Contributor and agent specs

Engineering contracts for contributors and agents. They are not setup or operating guides.

- [Contributor guide](../CONTRIBUTING.md) covers development setup, conventions, and testing. See [testing and CI strategy](TESTING_STRATEGY.md) for deliberate PR vs. scheduled coverage trade-offs, [UX design guide](UX_DESIGN_GUIDE.md) for UI patterns, and [security risk assessment](SECURITY_RISK_ASSESSMENT.md) for boundary analysis.
- [Architecture](ARCHITECTURE.md), [API guide](API.md) and [API and MCP tools](API_TOOL_CONTRACT.md) explain the codebase and its interfaces. [Companion API](COMPANION_APP_API.md) covers native clients.
- [Product requirements](../PRD.md) are the runtime input for requirement evaluation, not a user guide.
- [Managed untrusted-content API](MANAGED_UNTRUSTED_API.md), [peer push auth](PEER_PUSH_AUTH.md) and [maintenance scripts](SCRIPTS.md) define screened analysis, pair-token authentication and operator commands.
- [Versioning and releases](VERSIONING.md), [retiring a feature](FEATURE_REMOVAL.md) and [dependencies](DEPS.md) cover release, removal and package policy.
- [Internal documentation](internal/README.md) indexes implementation contracts, engineering workflows and agent protocols.
- [Architecture decisions](decisions/README.md) and [configuration examples](examples/) provide targeted references.
