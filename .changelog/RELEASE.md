# Release v8.1.0 - Ready for the Take

Released: 2026-12-20

## Highlights

- Rehearse Film shots in a redesigned studio, review and choose image and clip takes, render missing stills in batches, and hear dialogue spoken by local voices in the draft cut.
- Direct Music Video shots with continuity checks, selective AI replanning, per-camera styles and take feedback, and review the whole song even while footage is incomplete.
- Develop ideas from Brain or Catalog into screenplays and Music Videos through conversations, and resume creative work from a new Studio dashboard layout.
- Track X draft themes, formats and hooks, link drafts to published posts, and find promising follow-up ideas using follower and post-performance history.
- Follow the system's light or dark appearance and control theme visual effects independently.

## Added

### Film and Music Video

- Browse the featured Film screenplay, shot coverage and stills in the project library, and edit direction, timing, script text and versions from the docked shot editor.
- File generated stills and clips back to their Film shot as takes, review each take and save the preferred frame or clip.
- Queue missing Film stills in one confirmed batch and see its progress from the shots panel.
- Carry the shot's visual prompt, cast, location, world style, frame format and duration into generation.
- Speak screenplay voice lines with local voices as the Film draft's Dialogue track and apply the Film Look and shot-specific looks to prepared cuts.
- Compare Music Video shots and check story continuity before animation, mirror a shot to correct screen direction, and choose cover and thumbnail frames precisely from any shot.
- Replan selected song sections with AI Plan Replace while retaining locked shots and allowing Undo.
- Give individual cameras a picture style, edit Cast & Sets direction words without rendering new images, and carry a take's review note into the next render with a per-render opt-out.
- Use the server-built clip prompt preview for every Music Video renderer, see short deliveries flagged on their takes, and switch back to the previous final video.
- Manage queued and failed work from the Board's Renders strip, filter media jobs by project and open the job for a failed shot.
- Render draft excerpts across the entire song with held-shot disclosures when clips are missing or too short.

### Creative studio and organization

- Resume open Brain threads from creative records and add new records to threads directly from their pages.
- Develop Brain and Catalog ideas into screenplays or Music Videos, and access tracks, Creative Director, Pipeline and Code Animation records from the command palette.
- Filter Writers Room works by status, preserve Film and Music Video library filters in the URL, and see active creative work in the new Studio dashboard layout.

### Apps, AI and communications

- Use optional Muse Glimmer 1.5 support for local coding.
- Schedule configurable quality audit batches, edit app descriptions, and set the pending-merge CI backlog threshold from an app's settings.
- Configure scaffold ports and GitHub repository options from Templates, and manage trust in shell sources for Layered Intelligence in Security settings.
- Try the private Umbrel development pilot with a guided Quick Start.
- Tag X drafts with pillar, format and hook, link them to published posts, track daily follower counts and review original-post performance in batches of 30.
- Identify unusually successful original X posts in Reach & health and start a follow-up draft.

## Changed

- Show GitHub quota waits, schedule managed reads against the available quota and reduce duplicate reads across applications.
- Load creative libraries and Music Video stages faster with smaller thumbnails, deferred media preloads and compact track summaries.
- Load Brain links, media collections, app and universe names, and media usage more efficiently.
- Load Image Gen's FLUX.2 availability and model selectors only when needed.
- Requeue eligible media jobs when a busy provider turns them away without rendering, and hold the affected provider's lane after repeated matching failures.
- Reduce MusicGen's optional runtime footprint by reading its supported checkpoint format without installing PyTorch.
- Update Blender directly from its Review Hub alert.
- Improve theme previews, popover opacity, chart and button contrast, mobile navigation, keyboard focus and touch targets.
- Speed up developer validation and improve test reuse and browser cleanup.

## Fixed

### Creative work

- Preserve chosen Film takes, local auditions and accepted Cast & Sets image edits when versions or images change.
- Keep preloaded pictures available at storyboard cuts and apply mirroring consistently to animatic transitions.
- Refresh Film and Music Video views when edits or render jobs arrive elsewhere, show saved failures on shot thumbnails and retry the correct frame.
- Preserve work created after a Music Video board edit when undoing it, maintain approval state across compatible track changes, and explain which approvals reset.
- Keep storyboard-controlled shots safe from AI Plan, honor enabled image tools and generated-video allowances, and show accurate Google and Higgsfield batch prices.
- Improve source selection, stills-first Autopilot, grading controls, render refusal links, and image uploads.
- Warn when deleting a track used by a Music Video and keep the deleted track identifiable.
- Preserve sibling Pipeline drafts on page deletion, retain loaded MeatSpace health records on failed refresh and keep saved X triage counts current.
- Protect unsaved edits in Brain, Wiki, Mood Board, Universe, Tabletop, Tribe, Goals, Messages, Apps, layouts and AI settings, and keep active filters when navigating back.
- Keep Tabletop rules, resource costs, match resets, external edits and duplicate submissions consistent.

### Operations and privacy

- Report deployment and update outcomes, keep detected PM2 processes and settings, improve local runtime setup guidance, and show actionable errors from providers and Git operations.
- Preserve autonomous job intervals, validate cron schedules and audit metadata, and protect built-in job settings.
- Reconcile unfinished branch deliveries, keep goal scorecards and Persistent Mind stores consistent during writes and restores, and preserve run-event archives until replacement succeeds.
- Tighten host-control boundaries around setup, model searches, capabilities, datasets and operator-only records, with local-runtime credentials scoped to their runtime.
- Restrict saved voice clone recordings to their owner and remove host-specific paths and private settings from peer-visible responses.
- Respect revoked broker and vault consent, clear affected private evidence, and recheck audit grants before starting work.
- Honor cancellation during media preparation and retries, refuse cancellation once publication starts, and stop restricted Grok images after a native save denial.
- Preserve complete structured AI inputs within their limits, visibly refuse or disclose oversized inputs, and handle large Codex replies.
- Restore reliable X profile and impressions reads, retain loaded views on failed reads, and surface errors that need operator action.

## Full Changelog

**Full Diff**: https://github.com/atomantic/PortOS/compare/v8.0.0...v8.1.0
