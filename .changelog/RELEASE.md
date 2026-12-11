# Release v5.0.0 - Switchboard Sessions

Released: 2026-12-11

## ⚠️ Before you update

- **Bundled HyperQwen provisioning is retired.** PortOS no longer clones, builds, or downloads the legacy HyperQwen stack. Existing Compose projects, images, model weights, and provider credentials stay in place. Set up new local models with llama.cpp or connect a prepared vLLM project.
- **Legacy credential and voice interfaces are retired.** Older integrations must use the current Settings credential writes for Hugging Face and Civitai and read the nested voice configuration. Stored credentials and voice settings stay in place. Reload browser tabs left open during the upgrade.
- To keep guided HyperQwen provisioning or the legacy interfaces, fork PortOS, stay on v4.0.0, and use **Update from Fork As-Is**.

## Highlights

- **Messages** brings Telegram, Slack, Signal, and WhatsApp accounts into one workspace and can send approved iMessage replies through Messages on macOS.
- **Creative Commissions** can render a Daily Synth Sketch locally and start your listening notes for review. In the Music Code studio, search for a track from the toolbar or start from a playable Synth template.
- **Feature Agents** can run to a calendar or cron schedule and deliver each run through the same repository workflow as manual tasks.

## Added

- Pair Telegram user accounts, connect Slack workspaces or Signal accounts, and receive WhatsApp messages as a linked device.
- Choose a preset when starting a commission and use local Splash for Daily Synth Sketch.
- Save reusable voice designs and use them to draft creative presets.
- Write and reuse your own benchmark briefs in HTML Pages and Code Animation, or try the new Last Resort brief that keeps one visual style throughout the film.
- Animate an image as an ASCII loop in Code Animation.
- Extend a Seedance take before or after the source clip, or mark the optional Previz step as skipped and undo that choice later.
- Make 20-, 25-, or 30-second Grok videos by continuing from each clip's last frame.
- Compare local image style presets, upscale a gallery still with Real-ESRGAN, and preview the local Video Gen canvas.
- Inspect downloaded video locally and sample short sections of its audio for listening.
- Browse the full Spotify Liked Songs library separately from playlists.
- Give each PortOS instance its own app icon, including in the header and sidebar, or try the Wizardry theme family.
- Open release notes and setup from the version in the sidebar.
- Set native lifecycle commands for managed apps that run independently of PortOS.
- Check and add Time Machine exclusions from the macOS Storage panel.
- Use Nodecode as an API provider and run its OpenCode wrappers.

## Changed

- Create and start a Feature Agent in one step, with the option to save a draft, and see its next-run countdown update live.
- Manage X settings within the selected account and see the original or quoted post alongside a saved reply.
- Let Persistent Mind triage saved X posts directly, inspect its queue under Wake inputs, and open completed style-study prompts and renders from the saved post.
- Focus X likes on source posts by default, choose whether to include replies to your own posts, and limit duplicate scans and automatic investigations.
- Choose which providers Persistent Mind can use for media drafts, opt in to saved subscription usage, and receive alerts when research renders finish.
- Use the PortOS Maintainer responsibility preset to bring scheduled failures into Persistent Mind, with notes kept by role.
- See Apple unified-memory GPUs in Live Activity and use a switch to control automatic software maintenance.
- Evaluate standalone external contributions through PR Reviewer and see when an inconclusive screen or changed evidence prevents a review from being posted.
- Run Grok image and video jobs with media-specific permissions.

## Fixed

- Refresh Saved X previews in place, identify partial previews, recognize YouTube cards, and show downloads as complete only after the video reaches the library.
- Improve Saved X research suggestions with model release and firsthand-use context, and preserve the rationale when opening an investigation.
- Keep image previews and cancellation tied to the submitted render, and pass reference images correctly to Codex on supported systems.
- Show effective local video dimensions, model loading, and progress across both passes of an LTX render.
- Keep an existing Synth draft reachable when its run history is unavailable, and preserve voice edits made during another save.
- Distinguish an expired Spotify sign-in link from the status of a saved connection.
- Reduce redundant image inventory and receipt transfers between peers, and sync complete image usage information when it changes.
- Preserve archived agent records, validated job settings, and PR completion policy while recovering existing worktree PRs.
- Pause repeated automatic PM2 restarts and keep routine Homebrew installs from upgrading unrelated dependents.

## Removed

- Retired bundled HyperQwen provisioning while preserving prepared runtimes and existing model files.
- Retired legacy Hugging Face and Civitai credential writes and legacy voice configuration fields. The current Settings controls and nested voice configuration remain available.

## Full Changelog

[Compare v4.0.0 to v5.0.0](https://github.com/atomantic/PortOS/compare/v4.0.0...v5.0.0)
