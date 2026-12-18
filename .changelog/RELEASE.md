# Release v7.1.0 - Dockside Studio

Released: 2026-12-18

## Highlights

- Make Film, the Music DAW, and Dashboard your own with dockable panels, saved layouts, compact controls, and workspace presets.
- Open a saved music project, library track, demo, or audio file directly in the DAW, then arrange multiple tracks and edit their code and takes in the same studio.
- Give Film and Music Video a photochemical finish with new film stocks, live preset previews, and a before-and-after comparison slider.
- Try native project bundle exports and imports for Film, Production, DAW, and supported Music Video projects. This is a portability preview with documented asset and project-mode limits.

## Added

- Audition soundtrack tracks against your screenplay timeline and apply per-shot film looks and start, middle, and end effects in the Film editor.
- Write or revise Synth and SuperCollider lane code with AI, inspect the proposal, and apply or undo it in the DAW; also edit and record Tone.js and Strudel lanes.
- Attach supporting reference images to image-to-video jobs, upload temporary references for a single generation, and upload multiple images directly to the gallery.
- Inspect starting frames, ending frames, guidance, and reference images associated with generated videos in the media lightbox.
- Access Seed Audio and the advertised Seedream models in Runway Creative, with the available model settings discovered from Runway.
- Choose the applicable YouTube AI disclosure when preparing a Music Video upload.
- Browse tabletop component art in a dedicated gallery with density controls, type filters, and a direct shortcut to editing each component.
- Select all current repositories for Persistent Mind access or grant permissions individually.
- See additional live telemetry instruments for agent activity, peer health, processing capacity, queues, and provider quotas in the selected theme.

## Changed

- Open Music directly into the DAW, with track management, take history, search, and the Code panel integrated into its project browser and workspace.
- Fit docked Dashboard widgets into the desktop viewport with grouped tabs and saved arrangements, retaining the Grid view option.
- Choose film looks by visual preview or compact preset selector, with new 35mm, 16mm, and Super 8 looks and more control over bloom, halation, film grain, color density, dust, scratches, and gate effects.
- Keep voice calls live when navigating between pages, with floating controls available away from the call console.
- Load more page code on demand and defer nonessential server startup work.
- Expand the API reference with validated responses and realtime message contracts.

## Fixed

- Preserve words from an interrupted spoken question when a hands-free turn splits before the assistant has answered.
- Import uploaded and Runway clips into the Video Timeline, distinguish clockwise and counterclockwise Film camera paths, and handle missing narration and invalid media durations.
- Resume Music Video preview playback reliably, preserve even export dimensions, refresh cleanup inventories as projects change, and stop production runs when an automatic advance fails.
- Keep finished generated images completed when verification stops, remove unfinished local image files, and make local GPU upscaling respect the heavy-job queue.
- Stop canceled fal.ai submissions promptly, restore controls when Topaz refuses cancellation, and clear stale download progress after local model download errors or reconnects.
- Honor the selected Splash model in local setup and runtime status, serialize overlapping Ollama context changes, and show the correct launch model and reasoning output.
- Protect local model checkpoints in use and retain progress when speculative-decoding operations fail.
- Keep review actions, task settings, autobiography drafts, app settings, and templates recoverable during edits, navigation, and asynchronous refreshes.
- Preserve the selected component in Tabletop editor links, show matching Spotify tracks when searching playlists, and retain completed Digital Twin results across selection changes.
- Keep focus on Actions queue changes, improve keyboard focus in dialogs, label audio and video playback controls, and restore take playback on phones.
- Show loading, error, and retry states for Dashboard backup and auto-fix widgets and the Persistent Mind setup card.
- Keep Brain Memory forms scoped to the selected tab, retain enrichment questions during submission, and refresh the Care Queue after identity repair.
- Protect private operator records, host probes, and instance details from callers without operator authority, and verify peer credentials before accepting peer pulls.
- Preserve restored data and invalidate stale caches during live restores, refuse corrupt record replacement, and re-verify downloaded agent archives before publishing them locally.
- Improve CoS admission, claim ownership, task duration learning, stopped-job recovery, and repository-specific forge reconciliation.

## Full Changelog

**Full Diff**: https://github.com/atomantic/PortOS/compare/v7.0.0...v7.1.0
