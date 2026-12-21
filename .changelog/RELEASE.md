# Release v8.2.0 - Cut to the Chase

Released: 2026-12-21

## Highlights

- Edit Film shots directly on the timeline, compare and correct takes, and turn rehearsals into persistent cuts with dialogue, effects, shot-anchored sound and editable timeline exports.
- Direct Film and Music Video motion with screen-travel checks, render multi-shot sequences with Grok, and preserve creative context when remixing or continuing a take.
- Keep creative projects connected from idea to release with searchable scripts and lyrics, Brain threads, Mood Boards, project links and next steps.
- Give the Persistent Mind feedback on wakes and research, and use new optional local coding configurations with managed Splash and Muse Glimmer.

## Added

### Film

- Add, reorder, split and retime shots from the timeline, step between shots with keys, and undo timeline edits and take actions.
- Seek and remove previsualization keys from a clickable keyframe strip, and focus shot effects from the timeline.
- Compare, remove, mirror and trim takes, detect clips that travel against the intended screen direction, and start a shot from the previous shot's last frame.
- Render stills and clips in batches without duplicating work already underway, retry or cancel failed jobs, and promote waiting renders with Run next.
- Pick Storyboard pictures as takes, include silent characters in the shot's cast prompt, and keep screenplay notes out of generation prompts.
- Hold a short clip's last frame through the shot, set per-shot clip sound and start time, and render fades, glitches, dissolves and individual shot looks into the cut.
- Anchor score and sound effects to shots, retain Dialogue mute, flag stale voice lines, lengthen shots for dialogue overruns and export subtitles.
- Save cuts with Open and Stale indicators, update a stale cut while keeping overlays and extra audio, and export an editable OTIO timeline for a film or chapter.
- Review outstanding production work and generation spending, choose a poster, copy chapter times, rename or remove chapters, and see runtime and shot coverage in the library.
- Link films to a Mood Board and universe, edit picture style from Film Look, and delete archived films from the Project menu.

### Music Video and media

- Choose the production medium and preview stepped animation holds, select restrained camera energy, and lock the people in frame for clip generation.
- Render a multi-shot Grok sequence and flag builds that refuse unattended Grok clip requests before queueing.
- Split, duplicate and isolate the voice of audio layers, and use Board Undo directly in the Editor.
- See cold opens and endings on the Editor timeline, in chapters and in exported timeline notes.
- Keep hand-set lyric word timing during alignment and song retimes, and retain uncertain lyric lines on the listen list after a sheet check.
- Preview cover art, release copy and promotion prompts with their additions before submitting them.
- Remix, Continue or Send to Video from a shot take to produce a candidate take, and remix Runway Creative results into Runway Creative.
- Compare two Media History generations with their settings differences and use Run next to promote a queued job.

### Creative studio

- Find films by screenplay text and Music Videos by lyrics, and search more creative libraries with ⌘K.
- Develop kept Idea Workbench drafts into screenplays or Music Videos, link to existing projects, and develop ideas into Story Builder or Storyboards.
- Keep tags, universe and Catalog links when developing ideas, and surface related Brain threads on project pages.
- Track creative next steps, pinned items, Pipeline issues, Code Animation films and Storyboards in Creative in progress, and see finished projects' release links on their cards.
- Compare two versions of a development file side by side, pick Gallery, Catalog and Mood Board images through the same picker, and launch interactive HTML pages without playback controls.

### AI and system

- Rate Mind wakes and research drafts so owner feedback reaches the next Mind turn, configure wake audit batch sizes, and let Mind use exact update and task evidence.
- Opt in to quiet-wake local image drafts and a managed Splash Glimmer companion, use Muse Glimmer on managed Splash, and choose named local coding presets.
- Remember ignored Homebrew upgrades per PortOS instance.
- Surface oversized images and large responses in live audits, and explore developer modules by feature area, socket and directory.

## Changed

- Load media libraries and project pages with smaller cover and thumbnail images, compact search results, deferred asset reads and review history loaded on demand.
- Reduce repeated requests for Catalog, Brain, navigation, system activity and peer integrity checks, and speed up song analysis.
- Show waiting and provider-held media jobs on Image Gen and the Music Video Board.
- Offer the newer Muse Glimmer in install suggestions while retaining migration mappings for the original model.
- Use Splash-native output allowances for coding presets and keep saved-video style studies code-first or local.
- Make developer audits and validation faster with better-balanced client and browser test shards, leaner test discovery and reusable guard runs.

## Fixed

### Film

- Preserve chosen takes and unsaved screenplay text when rendering, saving, peer syncing or creating a new draft version.
- Keep cut staleness accurate after version changes, flush pending shot and finishing edits before renders, and refresh cut lists when cuts change.
- Keep job origin and shot selection through media handoffs, warn before deleting media a shot still uses, and explain when render results cannot be filed.
- Use the correct film frame, cast references and shot prompts for batch stills, skip shots changed since queueing and retain terminal job events that arrive early.
- Keep take, fade and blocking settings across shot splits, avoid reusing deleted shot IDs, retain cast on unrelated shots and preserve the right default take.
- Fix detached soundtrack references, stale dialogue and audio-track errors, and report Blender shots with shadow-pool overflows as needing attention.

### Music Video

- Preserve the song clock in draft excerpts with missing images, use the final video's cold-open offset for publish-kit clips, captions and thumbnails, and exclude festival variants from previous master finals.
- Apply shot mirroring consistently to cover frames, thumbnails, contact sheets and take comparisons, and retain the previous picture when a new render fails.
- Keep new edits and approvals through Board Undo, refuse incompatible storyboard timing changes, and preserve newer revisions received during editing.
- Recheck shot identity, allowance and production run before retries or extensions, count billed failed and canceled renders, and allow production limits to be raised from the run panel.
- Carry the right shot and frame size through Image Gen and Video Gen handoffs, preserve candidate prompts as typed, and protect in-use assets from deletion.
- Mix audio layers and sound beds in Blender, code and Eidoverse renders, sync isolated audio originals to peers, and prevent invalid editable-timeline exports.
- Preserve pending publish-copy and storyboard edits, warn before repeating a YouTube upload after a failed fill, and find and select the correct Suno song, including Hook tracks and titles with leading articles.

### Other creative work and system

- Keep creative links and open project pages current when records change, protect unsaved IdeaLoom and Writers Room edits, and offer recovery for conflicting drafts.
- Retain library filters, improve record titles and shot labels, warn about look-alike cast sheets, and clear removed Mood Boards from open views.
- Preserve failed-read states in media and creative libraries, correctly handle seeded image batches, and reuse untouched code sketches.
- Clean up related image derivatives with their originals, keep generated previews out of backups, and reconcile already-delivered CoS claims more accurately.
- Keep the self-update page exclusive to PortOS and improve audit report retention and scheduled-job time handling.

## Full Changelog

**Full Diff**: https://github.com/atomantic/PortOS/compare/v8.1.0...v8.2.0
