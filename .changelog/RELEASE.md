# Release v13.4.0 - Cue the Preview

Released: 2027-01-02

## Highlights

- **See looks, wipes, glitches and titles live in the player.** Film and Video Timeline draw shot looks, transitions, wipes, glitches and text directly during playback, and you can preview a shot with its effects without rendering the whole film.
- **Edit faster on the timeline.** Trim clips, overlays and sounds by dragging their edges, zoom and pan across a shot, snap effects to beats, cut a teaser into its own timeline, duplicate a cut to try an alternate edit, apply one shot's settings across other shots, and undo effect changes alongside script edits.
- **Watch and steer live browser tabs.** View and control live browser sessions directly, jump straight to a tab waiting for your sign-in, ask follow-up questions on web research reports and refresh them on a schedule.
- **Set up and sandbox apps automatically.** Let an agent configure a project from Add App or App Overview, run managed app installs and tests inside Docker with automatic Docker setup when needed, and screen issues filed by other people before an agent works on them.
- **Organize and recover your Creative Catalog.** Sort and filter catalog pages by tag, tag multiple items at once, search 3D models by name, and bring back deleted items with Undo or the Recently deleted view.

## Added

### Film and Video Timeline

- Film and Video Timeline draw looks, transitions, wipes, glitches and text directly in the timeline player, and individual shots can be previewed with their effects before a full render.
- Video Timeline supports trimming clips, overlays and sounds by dragging their edges, editing a clip's speed, transitions, glitches, look and text, and duplicating a cut before trying another edit.
- Shots can be zoomed and panned across the frame, moved past scene headings from the Timeline, or cut into a standalone teaser timeline.
- Glitches can be positioned on screen with tuned tape damage and slit wipes, and effects can snap to beats.
- One shot's settings can be applied to other shots in a single step, and looks, crops, speed, transitions, effects and text now undo together with script edits.
- Agents can suggest a shot's speed, look, effects or clip removals for you to review and accept, and can list or edit a film version's shots in one step.
- Existing timelines can be adopted as edit-first Film projects, and Media History clips can be filed directly onto a shot with Clip from gallery.
- Film take galleries show pending clip renders, display generated clip prompts with edit-and-retry, and let you customize motion for a single clip render.
- Storyboard Make video can start each shot from its drawing.

### Media, Publishing and Catalog

- Image Gen and Video Gen keep your in-progress draft when you switch pages or reload.
- Media Publish lets you design and verify native portrait presentations for Film directly in publishing, reuse text and artwork from the previous release on a new render, and publish long-form X posts.
- Media Publish separates workflow views, shows release progress with archive management, displays responsive preview cards, and groups release artwork with publishing destinations.
- Creative Catalog pages can be sorted and filtered by tag, batch-tagged from a selection, searched by 3D model name, and browsed through one unified picker with thumbnails and a type filter.
- Deleted Creative Catalog items can be restored with Undo or from the Recently deleted view.

### Browser, Research and Music

- Live browser view lets you watch and control active browser tabs, and sign-in requests link straight to the tab waiting for you.
- Web research checks citations, lets you ask follow-up questions about a report, and refreshes reports on a schedule.
- Newsletter cleanup and blind model votes are available.
- Music can import Suno results from Generate directly as takes of your draft track.

### Apps, Agents and POST

- Add App and App Overview offer agent-driven project setup, detect Nuxt, sub-apps and tooling, and support PortOS-local process launches.
- Managed apps can run their installs and tests in Docker, and PortOS installs Docker automatically when a sandboxed app needs it.
- Apps can screen upstream repositories and issues filed by other people before an agent runs, and support collaborator contribution mode with PR limits, filing labels and opt-in standard issue labels.
- Quality scores treat 100 as meaning no verified finding is open, and run audits report why agent runs fail and where their time goes.
- POST surfaces unavailable drill reasons inline in the launcher, enables recent-run recovery on math and cognitive ladders, and exposes Morse material unlock gates with the 10 WPM speed threshold.

## Changed

- Media Publish fills default titles and X copy from notes, makes separate Substack Notes opt-in for new releases, leaves creator AI disclosure to the operator by default, and defaults Instagram Reel drafts to sharing with connected Facebook.
- Film export actions are streamlined and export review focuses on findings, while older superseded render derivatives and shot caches are retired automatically without removing source or release history.
- Timeline merge and move controls are more compact.
- Storyboard, mood board, commission, 3D and World Builder tiles load faster 512px thumbnails, and Film no longer re-downloads the whole film after each save.
- Catalog, timeline, media, game and sharing views load faster by batching reads and refreshing only the active view.

## Fixed

### Film, Video Timeline and Storyboards

- Dissolves and wipes blend accurately on the Stage, hold the cut frame when there is no spare footage, and re-render cleanly for older exports.
- Moving a cut keeps cues, captions, glitches and both pictures anchored to their film time, and merging shots keeps sound, cues, blocking, clip starts and mirrored framing intact.
- Timeline playback preloads the next clip, holds the clock until a frame is ready, and recovers cleanly when audio playback is refused.
- Shot settings, splits, renames, Film Look removals and Keep both versions stay synchronized across saves, retries and Undo, and each cut stores its own size and frame rate.
- Writers Room voice lines keep start times, voices and recordings when re-extracted, flag recordings made from old words or another voice, speak at 1x with Speak again, and leave outdated storyboards behind on promote.
- Film script parsing reads continued speaker lines as one speaker and treats end cards as action, and World Builder makes the film long enough for its camera shots.
- Video Gen sends and marks only the reference pictures the selected model supports, and retried renders deliver to the note, slot or panel waiting for them.
- Finished MP4s are kept when a film changes mid-render, Start from previous shot works after a still shot, and portrait imports keep their full length and cold open.

### Music, Music Videos and Commissions

- Music uploads accept finished songs up to 256 MB, album pages play and open songs directly while warning about unsaved changes, and deleting or merging tracks reports every dependent release.
- Re-aligning lyrics preserves hand-set line starts and corrected words, and Suno reports human-check prompts and whether a retry is safe.
- Music Video Film copies crop stills and clips to match zoomed framing, carry or warn about dropped settings and Making of references, and Clean up no longer stalls PortOS.
- Newly made music takes are offered in the song's existing DAW project, DAW exports succeed when tracks or takes were deleted, and bouncing defaults to the project's song with its lyrics.
- Commissions catch up missed runs, report empty sketch sets as failed, warn when an AI model cannot run a commission, and allow retrying a tune after the daily budget is used.

### Catalog, Publishing, Apps and Agents

- Creative Catalog substring search works across names, aliases and tags, picker selections persist across searches, and items referenced by storyboards, commissions and worlds are protected from accidental deletion.
- Published Blender models appear in Film's Add 3D model picker with thumbnails and a name filter, and the 3D model page uses the full desktop width.
- Substack video draft filling, X thread content selection, Shorts master framing and portrait MP4 verification are fixed.
- Apple Photos imports batch exports cleanly, and save-on-blur fields keep typed text when a save fails.
- Antigravity CLI is admitted as a read-only authoring one-shot provider, CLI runs waiting on GitHub are no longer shown or deleted as failed, broken worktree registrations recover with a backup first, and registry port edits work on repos without an ecosystem config.
- Autofixer status and Chief of Staff permission-request reads now require host control.
- POST Learn recommendation status follows live card queues, benchmark sessions no longer skew training stats, and Level 3 ratio questions accept small rounding differences.

## Full Changelog

**Full Diff**: https://github.com/atomantic/PortOS/compare/v13.3.0...v13.4.0
