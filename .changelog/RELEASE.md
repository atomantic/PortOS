# Release v2.136.0 - Sharp Chimera

Released: 2026-12-02

## Highlights

- **Video Continuity & Studio Editing**: Author shot continuity ledgers, audit rendered keyframes against shot continuity, preview cached final-look clips directly in the shot editor, edit shot Cast & Sets, and dismiss or act on shot reference advisories.
- **Persistent Mind & Local Inkling**: Run Persistent Mind on a continuous wake cadence with live wake activity and working notes, allow read-only provider tools, organize the Persistent Mind admin workspace, and prefer the local Splash Direct API with one canonical Inkling model.
- **Voice, Qwen3-TTS & Local Providers**: Manage a locked Qwen3-TTS MLX runtime, enable Ultrafast speed for Codex task execution, filter provider presets by enabled status, refresh local model suggestions with hardware fit, and run inline Grok Build and Node.js updates from Review.
- **Faster Media, Memory & Reliability**: Speed up Creative Director, Universe, Gallery, Memory graph, and Model Comparison views with cached projections and snapshots, explain macOS folder and vault access denials clearly, and protect concurrent edits across long-running studio and pipeline saves.

## Added

- Added shot continuity ledgers and automatic keyframe continuity audits for video shots, with accessible warning announcements and preserved audit evidence.
- Added cached final-look shot clip previews in the shot editor, editable Cast & Sets on shots, and dismissible shot reference advisories.
- Added a continuous wake cadence, live wake activity and working notes, read-only provider tool support, and an organized admin workspace with maintenance rehearsal for Persistent Mind.
- Added Splash Direct API preference for local Inkling setup and a unified canonical Inkling model view.
- Added managed locked Qwen3-TTS MLX runtime support for Voice, Ultrafast speed for Codex task execution, and enabled-status filtering on Provider Presets.
- Added inline Grok Build and Node.js updates in Review, PM2 privacy repair surfacing in Settings, and failed sharing watcher surfacing in the user action queue.
- Added managed app package reconciliation with lockfiles and refreshed bundled local model suggestions with hardware fit.

## Changed

- Improved responsiveness across Creative Director, Universe, Gallery, Memory graph similarity lookups, Model Comparison search, and Audit Lane health checks using cached snapshots and projected payloads.
- Unified voice turns and microphone actions, separated recommended local setup steps, and consolidated Image Gen input rules and encoding.
- Separated Eidoverse fork maintenance from downstream updates and let Persistent Mind finish unchanged wakes quietly.
- Updated bundled dependencies and replaced internal validation and audio processing helpers with leaner built-in implementations.

## Fixed

- Fixed Music Video frame rate preservation through crossfades, held wipe frame alignment with the cut clock, stepped frame-hold audio preservation, and empty effect lane handling.
- Fixed concurrent edit preservation across Music Video drafts, shot measurements, pipeline arcs, foundations, seasons, audio, comics, and universe canon scans.
- Fixed Voice Call screen vision reset on call end, pre-mount push-to-talk playback preparation, offline SGLang startup and weight verification, and pinned MLX MusicGen checkpoints.
- Fixed macOS folder and vault access denial explanations in Notes and Backup, local timezone handling for MeatSpace logs and render queue wait times, daylight saving event schedule shifts, and unavailable command palette search reporting.
- Fixed Chief of Staff activity local-day counts, Codex MCP startup detection, durable TUI startup on dumb terminals, Windows Codex paste Unicode preservation, and orphaned descendant cleanup.
- Fixed retryable failed client reads, toast hover bounds and body dismissal, mobile layout and keyboard focus visibility, and stale incident or PR warning cleanup.

## Full Changelog

**Full Diff**: https://github.com/atomantic/PortOS/compare/v2.135.0...v2.136.0
