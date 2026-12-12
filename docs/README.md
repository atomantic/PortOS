# PortOS documentation

Start with the [project overview and quick start](../README.md) or read the [project ethos](../ETHOS.md) for PortOS's design commitments.

## Use PortOS

- [Install and configure PortOS](SETUP.md) covers first launch, private Tailscale access, HTTPS, and AI providers.
- [Product surface map](features/product-surfaces.md) shows where to find features in the app; [repo-study mapping](features/product-surfaces-repo-study.md) maps external repos onto those surfaces.
- [AI providers](AI_PROVIDERS.md) explains how harnesses, services, models, and presets fit together. See [model access](MODEL_ACCESS.md) for scoping provider catalogs, [model tiers](MODEL_TIERS.md) for tier routing, and [Prompt Manager](features/prompt-manager.md) for reusable templates.
- [Quota Burn](QUOTA-BURN.md) explains automated consumption of expiring subscription CLI quotas.
- [Digital Twin](features/digital-twin.md), [Brain](features/brain-system.md), [Privacy Center](features/privacy-center.md), and [operational goals](GOALS_OPERATIONAL.md) cover personal context, capture, privacy, and briefings.
- [Voice Mode](features/voice.md) covers voice setup, the call console, realtime calls, and FaceTime Audio.
- [Messages security](features/messages-security.md) and [Stacker News](features/stacker-news.md) cover comms channels and community moderation.
- [Writers Room](features/writers-room.md), [Blender Models](features/blender-models.md), [Code Animation packages](CODE_ANIMATION_PACKAGES.md), [HTML compositions](HTML_COMPOSITIONS.md), and [sprite exports](features/sprite-export-contract.md) cover drafting and reusable assets.
- [HTML Pages and Code Animation benchmarks](features/html-pages.md) covers model comparisons, the task library, and creative provider policy.
- [Catalog primitives](features/catalog-primitives.md), [catalog ingest](features/catalog-ingest.md), and [catalog local merge](CATALOG_LOCAL_MERGE.md) cover shared creative entities.
- [POST](features/post.md) covers cognitive practice and benchmarks. [Eidoverse Worlds](features/eidoverse.md) and [Eidoverse video](EIDOVERSE_VIDEO.md) cover private world setup, visits, and video capture. [Eidoverse world upgrades](EIDOVERSE_WORLD_UPGRADE.md) covers updating with older saves.
- [PortOS Synth](features/portos-synth.md) covers arranging, editing, comparing variations and exporting stems.
- [Suno in Music Designer](features/suno-mcp.md) covers music creation, covers, and extensions without consuming download credits.
- [Music Video](features/music-video.md) walks through a project from brief and song to production. See [project voice-over](features/project-voice-over.md) for placing local dialogue in Music Video and Creative Director, [video generation](features/video-generation.md), [music renderer benchmarks](features/music-renderer-benchmarks.md), [local cinema packages](MUSIC_VIDEO_DCP.md) for DCP export, and the [artist submission profile](features/artist-submission-profile.md) for reusable press and festival materials.
- [Pipeline voice-over QC shadow study](features/voice-over-qc-shadow.md) compares blind script matching with local native audio on synthetic voice-over WAVs.
- [Model Comparison](MODEL-COMPARISON.md) explains the catalog methodology. [Runway model options](RUNWAY_MODELS.md) covers hosted video model selection.
- [Prompt From Media](features/prompt-from-media.md) covers the opt-in native video pilot and synthetic test clip.

### Optional features

Enable GSD project planning, [OpenClaw Operator Chat](features/openclaw-operator-chat.md), and [Docker containment](CONTAINMENT.md) in **Settings → Features**. These features start disabled.

[JIRA](features/jira-sprint-manager.md) and DataDog are disabled on unconfigured installs. Their features can turn on automatically when an integration is configured, or you can set them explicitly in **Settings → Features**.

[YouTube comment notifications](features/youtube-comment-notifications.md) can watch a channel for new published comments and replies.
[Act on X likes and bookmarks](features/x-saved-posts.md) watches your own X likes and bookmarks and triages each post into downloads, mood boards, style studies or software research.

[Google Workspace access](features/google-workspace-access.md) covers connecting Google Workspace accounts.

## Operate an install

- [Troubleshooting](TROUBLESHOOTING.md) covers startup and runtime failures. Run `npm run doctor` to check installation prerequisites. See [Windows console flashing](WINDOWS_CONSOLE.md) and the [iTerm2 Shell view](ITERM.md) for platform-specific guidance.
- [Little Snitch review](features/little-snitch-review.md) explains how to review local network rules.
- [Back up and restore](BACKUP.md) covers PostgreSQL and filesystem recovery.
- [Self-update](SELF_UPDATE.md) explains updates for upstream and forked installs.
- [Storage](STORAGE.md) and [port assignments](PORTS.md) describe the local deployment.
- [Local LLM runtimes](features/local-llm-runtimes.md) covers MTPLX, vLLM, SGLang and llama-server, alongside [Slotstream](features/slotstream.md), [Splash](features/splash.md), [mkserve](features/mkserve.md), [oMLX](features/omlx.md), and [Claude on Ollama](features/claude-ollama.md). See [dedicated host setup](features/fleet-llm-host.md) for private fleet inference.
- [App Wizard](features/app-wizard.md) registers or creates a managed app and explains its [update lifecycle](features/app-wizard.md#update-a-managed-app). See [managed-app forge accounts](MANAGED_APP_FORGE_ACCOUNTS.md) to configure a separate GitHub identity or [managed-app visitors](features/managed-visitors.md) to set up scoped visitor access. A managed app that reads untrusted social content uses the [managed untrusted-content API](MANAGED_UNTRUSTED_API.md) for screened analysis, actor presets, reply classification and repository scans.
- [Agent skills](features/agent-skills.md) and [Agent Tools (MCP)](features/agent-context.md) cover discovery, editing, curation, and context access.
- [Self-improvement audits](features/self-improvement-audits.md) explains scheduled checks and Deep mode. The [development watchdog](features/development-watchdog.md), [Autofixer](features/autofixer.md), and [autonomous job reliability](features/autonomous-job-reliability.md) cover maintainer scans, crash recovery, and durable jobs.
- [Chief of Staff](features/chief-of-staff.md), [Persistent Mind](features/persistent-mind-continuous-play.md) (see [CPU-only local mind](features/grok-box-local-mind.md) and [Persistent Mind admin workspace](PERSISTENT_MIND_ADMIN_WORKSPACE.md)), [CoS GitHub CI wait](COS_GITHUB_CI_WAIT.md), and [peer administration](features/peer-administration.md) cover agent work, CI waits, and federation. [Tailcat peers](features/tailcat-peers.md) explains the private alternative for owned installs that cannot join your tailnet, [peer push auth](PEER_PUSH_AUTH.md) documents pair-token authentication, and [federated media providers](FEDERATED_MEDIA_PROVIDERS.md) covers media offloading.
- [Overlapping scheduled issue batches](features/scheduled-claim-batches.md) explains how to run parallel GitHub claim batches within CoS agent limits.
- [Agent API keys](AGENT_API_KEY.md) and [ACP stdio adapter](ACP.md) cover terminal and editor agent integration.
- [Instance features](INSTANCE_FEATURES.md) covers optional feature toggles. [Browser management](features/browser.md), [Remote Desktop](REMOTE_DESKTOP.md), [the `METRICS.md` convention](METRICS.md) for a managed app's success metrics, and [data maintenance](DATA_MAINTENANCE.md) covers dataset/LoRA maintenance. The browser and Remote Desktop guides cover managed Chrome and VNC setup.
- [PM2 process management](PM2.md) covers starting, stopping and inspecting PortOS processes.
- [Runtime locks](RUNTIME_LOCKS.md) covers dependency refresh and runtime readiness. [Decision classifiers](JEV_SETUP.md) covers local decision scoring setup and recovery for Jev and Laya-MLX.
- [Prompt Guard setup and recovery](PROMPT_GUARD_SETUP.md) covers Abuse Guard runtime checks. [SuperCollider](SUPERCOLLIDER.md) covers the Music Designer render runtime.
- [Codex usage preview](CODEX_USAGE_PREVIEW.md) explains how to check subscription accounting without changing the usage ledger.
- [Maintenance scripts](SCRIPTS.md) lists operator commands and when to use them.
- [Media operation controls](features/media-operation-control.md) covers status and cancellation for active media jobs.

## Contribute

- [Contributor guide](../CONTRIBUTING.md) covers development setup, conventions, and testing. See [UX design guide](UX_DESIGN_GUIDE.md) for UI patterns and [security risk assessment](SECURITY_RISK_ASSESSMENT.md) for boundary analysis.
- [Architecture](ARCHITECTURE.md) and [API guide](API.md) explain the codebase and its interfaces.
- [Hosted CI](GITHUB_ACTIONS.md), [local pregate](PREGATE.md) and [test memo](TEST_MEMO.md) explain test selection and pre-push verification.
- [Dependencies](DEPS.md) lists the packages PortOS uses.
- [Local review lifecycle](LOCAL_REVIEW_LIFECYCLE.md) describes review continuity across PR delivery. [CLI review outcomes](CLI_REVIEW_OUTCOMES.md) documents how orchestrators record results.
- [Companion API](COMPANION_APP_API.md) covers native clients. [API and MCP tools](API_TOOL_CONTRACT.md) covers tool discovery and authority.
- [Versioning and releases](VERSIONING.md) describes the release workflow.
- [Retiring a feature](FEATURE_REMOVAL.md) lists what a removal must clean up and how it ships as a breaking change.
- [Architecture decisions](decisions/README.md) and [configuration examples](examples/) provide targeted references.

## Auditing the repo

- [Audit ledger](AUDIT_LEDGER.md) records structural proposals that were measured and declined, with what would re-open each.
- `npm run audit:health` checks repository structure, including large files, module sprawl, boot paths, hygiene, bundles, and docs.
- `npm run audit:fixes -- --days 10` uses the current checkout’s Git history to rank fix-heavy areas and files and find recurring file pairs. It folds tests with a matching source file into that file and counts feature commits that changed a Registry, Manifest, or Catalog file.
- `npm run audit:runs -- --days 7` summarizes completed CoS runs in `data/cos/agents` by task type and outcome. Prompt sizes are in UTF-8 bytes. The repetition share measures bytes on nonblank lines whose trimmed text occurs at least three times in the largest prompt of each type.
- `npm run audit:logs -- --days 3` summarizes timestamped stderr entries in `$PM2_HOME/logs` (default `~/.pm2/logs`). The attributed table shows the longest matching static source head and its candidate `file:line` locations from this checkout. The unattributed table uses redacted diagnostic shapes. Both show entry counts, first and last seen in UTC, and how many entries included a stack. Stack frames and untimestamped continuations fold into the preceding timestamped entry in the same file. The PM2 process table groups active and rotated files by process stem and shows entries in the window and untimestamped lines skipped before a timestamped entry. Process names outside the checked-in ecosystem use numbered placeholders.

All four accept `--json` and run locally without model or network calls.
