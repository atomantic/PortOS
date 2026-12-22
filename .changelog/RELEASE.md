# Release v8.3.0 - Picture and Sound

Released: 2026-12-22

## Highlights

- Record voiceovers, audition alternative audio takes and mix dialogue, sound effects and music in the Film and Music Video editors.
- Plan camera coverage, develop the look of a shot from a reference, test difficult actions before a batch and preserve continuity across revisions.
- Review the finished cut against the actions and sounds it needs to contain, inspect suspected stray frames and compare takes across adjoining shots.
- Manage larger Film productions with searchable development files, on-demand version history, reusable scene-study frames and configurable audio track limits.

## Added

### Film and shot planning

- Save named camera setups with framing, viewpoint, support and movement, assign them to shots or ranges, and see where the camera changes on the timeline.
- Edit the motion prompt for a clip made from a still separately from the prompt that creates the still.
- Preview and check frame-accurate coverage plans in Film and Music Video, refine timing and take selections, export plans and apply supported edits after confirmation.
- Use local transcription and timecoded contact sheets to mark observed cues for coverage planning.
- Open Scene Study from Shots or Development, preview its generation prompt or examine an existing video, and keep selected frames as a reusable reference sheet.
- Track Film continuity facts by draft version, carry accepted facts and references into generation, and check inherited states, exceptions and affected shots.
- Test a difficult action in one Film or Music Video shot before rendering a batch, and record what the test established.
- Pin a take as a repair baseline, compare the next generation request with the saved request and check that each protected detail survives a repair.
- Compare Film takes across adjacent cuts, including the frames on either side of a repair.
- Add side-lying poses and independent hand gestures when blocking Film shots.

### Look development and review

- Develop a lighting and color plan in Film Look from a Gallery image, video frame or Mood Board reference, then apply selected changes to a project or shot.
- Compare a take, target and optional candidate over the length of a trim in Film Look Studio.
- Refine a Film or Music Video clip with a lighting-only edit, including a preview of the exact prompt, source range, attachments and price before submission.
- Opt in to Look and Motion cues when generating video.
- Review exported Film and Music Video cuts against required actions, words and sound cues with looped playback, listening samples, contact sheets and correction handoffs.
- Scan export reviews for brief frame repeats and stray inserts.

### Audio and editing

- Record and audition voiceovers in the shared dockable Film and Music Video editor.
- Generate and audition audio cues across Film shot ranges, keep multiple takes for each cue and switch between recorded, imported, local voice and synthesis sources.
- Use supported ElevenLabs, Runway, Suno and music-model sources for Film cues, including separate sound-effects and instrumental music passes through Runway Creative.
- Reorder timeline tracks, open their controls from track labels and apply optional voice enhancement to individual Music Video audio layers.
- Configure the audio track limit for Film, Music Video and Video Timeline, with a default of 300 tracks per project.
- See the current shot number beside the playhead.

### AI and system

- Set the primary Splash runtime's persistent SSD cache quota for its next start or leave it on Automatic.
- Edit paired CLI and TUI providers in one form, including their mode-specific arguments.
- Configure the hosted Claude auto-compaction window from supported provider presets.
- Discover updated local model options including Mistral 5 Nano, Bonsai 2, Qwen3 Embedding and Muse Glimmer 1.5 GGUF.
- View updated model intelligence scores, including comparison evidence for Claude Opus 5.6 and Sonnet 5.6.

## Changed

- Search and page Film development files, load version history on demand and restore removed items without production-wide artifact or version count limits.
- Keep the picture visible across Film stage cuts while preparing the next take for playback.
- Keep timeline controls within reach as tracks scroll, present gain in dB and make the Music Video editor layout more compact.
- Follow a Film preflight walkthrough for continuity, stills and a pilot clip before committing to batch generation.
- Use the updated Gemma GGUF conversion runtime with Hub kernels disabled.
- Run managed Claude coding tasks through the shared completion workflow, with streamlined command discovery and pinned bundled slashdo delegation.
- Load scheduled Replan procedures when needed and update the bundled slashdo workflows to 4.9.0.

## Fixed

- Keep each shot's camera in Music Video sequence takes and honor the authored viewpoint and shot size when adding camera moves.
- Preserve Film framing and mirrored screen travel when saving finishing settings and generating batches.
- Flag Seedance image references that do not correspond to an attached image and retain Seed Audio when the model supports optional audio.
- Accept verified CloudFront MP4 completions for Runway reference media.
- Keep Film stills coverage and shot prompts aligned when handing work between generation tools.
- Mark shot tests stale when their starting still, motion text or continuity facts change, and judge each test against its own generation route.
- Avoid treating a hand resting on a prop as a prop handoff during continuity checks.
- Keep export motion scan results on the reviewed revision, within shot boundaries and linked to the appropriate take.
- Keep Film audio cue timing and references consistent and refuse generation after a failed save.
- Play nearby and overlapping timeline audio with the correct trim points, and stabilize Music Video preview sizing during timeline resizing.
- Stop or cancel voiceover recording from the timeline toolbar, and navigate Film shots independently of reordering them.
- Block incompatible unattended Grok video runs before submission and show the actual requested backend.
- Ignore saved speed preferences on unsupported provider dispatch routes while retaining validation for explicit requests.
- Include PortOS Actions issues in collaborator claims and align model scores and task costs with the configurations measured.

## Full Changelog

**Full Diff**: https://github.com/atomantic/PortOS/compare/v8.2.0...v8.3.0
