# Release v6.2.0 - The Cutting Room

Released: 2026-12-16

## Highlights

- Arrange, record, mix, and export music on one timeline in the new **Music → DAW**.
- Break down a reference clip in **Music Video → Board**, or build a searchable library of footage you can use offline in **Media → Archive**.

## Added

- Build DAW sessions from library takes, recordings, uploads, Synth, SuperCollider, or generated audio, with clip editing, undo, and live Synth playback.
- Mix in the DAW with EQ, buses, and loudness-matched take comparisons, then export the mix with optional aligned lane and bus stems in WAV, FLAC, or MP3.
- Analyze a library take for tempo, key, chords, sections, and waveform detail, then sync the session or open a Music Video project with the analysis already available.
- Split a track into stems and sample them in Synth.
- Transcribe a take to MIDI and turn it into editable Synth parts.
- Align lyrics to a take in Tracks or the DAW, adjust line timing in the DAW, and export timed lyrics or subtitles as LRC, SRT, or VTT.
- Send a DAW loop to Suno as a private draft and bring the result back as a tempo-matched lane.
- Use audio from a library take or a YouTube reference to guide a Synth score.
- Import and export standard MIDI files in Synth.
- Monitor synchronized SuperCollider parts and render individual parts.
- Group or filter library tracks by code engine.
- Analyze gallery videos locally for hard cuts, audio excerpts, and cut-to-beat clues, then add selected ranges to a storyboard panel’s notes.
- Browse and sync Public Footage in the local archive, save clips for offline playback, or copy them to the Media Gallery for reuse.
- Search and page through CoS agent and run history.
- Set quiet hours per feature agent.
- Set Audit feature priorities in Settings or find them through command search.
- Use trusted-contributor rules to triage external issues before they enter the work queue.

## Changed

- Open common media lightbox actions from a shared footer, with secondary actions in an overflow menu.
- Load media collections and render status with fewer repeated checks.
- Reuse local runtime readiness checks between requests.
- Keep SuperCollider monitoring duration independent of saved take length.
- Display provider quota resets in your configured time zone.
- Sensitive features such as Spotify playlists and fleet usage now require operator access. On password-free installs, open them directly on the PortOS host. To use them remotely over your private network, set an instance password and sign in.

## Fixed

- Keep a track picker selection made as it opens.
- Retain generated scores through reloads.
- Preserve unsubmitted Mind delegation drafts.
- Preserve Runway Creative prompts in image and video history.
- Import matching Runway Creative media when Runway omits the status.
- Remove button text from Gemini render errors.
- Recover interrupted Music Video retimes and song revisions.
- Preserve newer Music Video Board edits during refresh.
- Prevent duplicate Music Video renders.
- Keep overlapping shot-sheet saves from losing edits.
- Let finished video files wait for an active backup to finish before saving them.
- Let users retry a runtime install after an interrupted connection.
- Surface failed submissions and expired links.
- Honor disabled features in dashboard and goal actions.
- Keep VideoGen actions from running twice.
- Keep keyboard focus in the active dialog when popovers stack.
- Improve screen reader navigation across tabs and alerts.
- Enlarge touch targets for media, model, and command controls.
- Save MTPLX launch tuning.
- Preserve the selected Slotstream model.
- Preserve Local LLM deep links.
- Show runtime setup failures accurately.
- Complete voice consent withdrawal.
- Remove associated personal records when accounts or their parent records are erased.
- Keep saved X posts and their sync progress together so interrupted imports resume consistently.
- Verify managed CoS claims and explain when a checkout stays held.
- Verify CoS checkout recovery after a merge conflict before reporting success.

## Full Changelog

[Compare v6.1.0 and v6.2.0](https://github.com/atomantic/PortOS/compare/v6.1.0...v6.2.0)
