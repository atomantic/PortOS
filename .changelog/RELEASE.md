# Release v2.140.0 - Decisive Falcon

Released: 2026-12-05

## Highlights

- Decision Classifiers unify local classification across Jev, Laya-MLX, and per-decision embedding heads, adding an interactive Try form, collected example counts, and opt-in scoring for Brain captures, Importer content detection, GitHub notification sorting, memory extraction, and POST drills.
- App and developer workflows gain cross-app Issues and Pull Requests pages, a Dev Tools dashboard landing page, complete Chief of Staff sub-navigation, and a single Google Workspace OAuth setup for Calendar and Gmail.
- Media creation adds official Suno song generation in Music Designer, a metadata-free Gallery view inside Media History, and PDF export for Music Video Cast & Sets sheets.

## Added

- Decision Classifiers now combine Jev, Laya-MLX, and per-decision embedding-head engines under one feature, with machine-aware engine recommendations on Settings > Software, an engine pin, an interactive Try form, margin-bin agreement stats, and collected example management.
- Added opt-in decision-classifier integrations for Brain capture destination checks, Importer content-type detection, GitHub notification thread sorting, agent memory extraction gating, POST drill word validity, and unrecognized agent failure classification.
- Added cross-app Issues and Pull Requests pages under Apps, plus warnings before removing apps with unfinished worktrees.
- Added a Dev Tools dashboard landing page and exposed all Chief of Staff pages in the sub-navigation.
- Added official Suno song generation to Music Designer and PDF export for Music Video Cast & Sets sheets.
- Added a metadata-free Gallery view served from Media History, preserving pending peer-delete status and cancel actions on tiles.
- Added a Copy button to error toasts, evidence-backed summaries for quiet Mind maintenance wakes, and an automation schedule optimizer with full timeline reporting.
- Added reader-instruction injection blocking and an optional shadow second injection guard beside Prompt Guard.

## Changed

- Chief of Staff approval gates now hold only public actions as the user by default, and spoken confirmation gates in Voice have been removed.
- Google Workspace OAuth now uses a single setup for Calendar and Gmail, separated from first-party AI access.
- PortOS Maintainer now requires explicit opt-in, and external PR review authors can be configured per repository.
- Digital Twin goals now render as a linked read-only list backed by the single Goals editor.
- Settings tabs for Autofixer, Backup, Code Reviewers, Embeddings, General, Image Gen, MortalLoom, Sharing, Telegram, Voice, and API Access now share a unified settings lifecycle that patches only changed fields.
- Managed Splash updates and oMLX bundle pinning are now managed cleanly under Runtimes.

## Fixed

- Fixed FaceTime call turn history, cancellation on call end, and error-boundary handling, plus Voice recognizer restarts and fast-path retirement on hands-free submits.
- Fixed Music Video composed excerpt alignment, autonomous lyric anchor rules, fal and Higgsfield prompt counters, and provider audio retention across model switches.
- Fixed upload rejection draining on macOS so early size-limit errors return cleanly, and prevented managed virtual environments from using pre-release Python interpreters.
- Fixed Apps maintenance loading state, removed-app reconciliation pruning on upgrade, and automatic cleanup of merged worktrees that only track the default branch.
- Fixed Spotify playlist sync and reconnect error messaging, and ensured host file-change notification loss parks affected tasks without wasting retries.

## Full Changelog

[Compare v2.139.0 and v2.140.0](https://github.com/atomantic/PortOS/compare/v2.139.0...v2.140.0)
