# Release v6.2.0 - The Cutting Room

Released: 2026-12-16

## Highlights

- Arrange, record, mix, and export music on one timeline in the new **Music → DAW**.
- Break down a reference clip in **Music Video → Board**, or build a searchable library of footage you can use offline in **Media → Archive**.

## Added

- Build DAW sessions from library takes, recordings, uploads, Synth, SuperCollider, or generated audio, with clip editing, undo, and live Synth playback.
- Mix in the DAW with EQ, buses, and loudness-matched take comparisons, then export the mix with optional aligned lane and bus stems in WAV, FLAC, or MP3.
- Analyze a library take for tempo, key, chords, sections, and waveform detail, then sync the session or open a Music Video project with the analysis already available.
- Split a track into stems, sample them in Synth, or transcribe a take to MIDI and turn it into editable Synth parts.
- Align lyrics to a take in Tracks or the DAW, adjust line timing in the DAW, and export timed lyrics or subtitles as LRC, SRT, or VTT.
- Send a DAW loop to Suno as a private draft and bring the result back as a tempo-matched lane.
- Use audio from a library take or a YouTube reference to guide a Synth score, and import or export MIDI in Synth.
- Monitor synchronized SuperCollider parts, render individual parts, and group or filter library tracks by code engine.
- Analyze gallery videos locally for hard cuts, audio excerpts, and cut-to-beat clues, then add selected ranges to a storyboard panel’s notes.
- Browse and sync Public Footage in the local archive, save clips for offline playback, or copy them to the Media Gallery for reuse.
- Search and page through CoS agent and run history, and set quiet hours per feature agent.
- Set Audit feature priorities in Settings or find them through command search.
- Use trusted-contributor rules to triage external issues before they enter the work queue.

## Changed

- Open common media lightbox actions from a shared footer, with secondary actions in an overflow menu.
- Load media collections, render status, and local runtime readiness with fewer repeated checks.
- Keep SuperCollider monitoring duration independent of saved take length and display provider quota resets in your configured time zone.
- Limit access to private integration, Digital Twin, voice, and fleet data to authorized operators where required.

## Fixed

- Keep a track picker selection made as it opens, retain generated scores through reloads, and preserve unsubmitted Mind delegation drafts.
- Preserve Runway Creative prompts in image and video history, import matching media when the provider omits the status, and remove button text from Gemini render errors.
- Recover interrupted Music Video retimes and song revisions, preserve newer Board edits during refresh, and prevent duplicate renders and lost shot-sheet edits.
- Let finished video files wait for an active backup to finish before saving them.
- Let users retry a runtime install after an interrupted connection.
- Surface failed submissions and expired links, honor disabled features in dashboard and goal actions, and keep VideoGen actions from running twice.
- Improve keyboard focus in stacked dialogs, screen reader navigation across tabs and alerts, and touch targets for media, model, and command controls.
- Save MTPLX launch tuning and Slotstream model settings, preserve Local LLM deep links, and avoid reporting failed runtime setup as successful.
- Complete voice consent withdrawal and remove associated personal records when accounts or their parent records are erased.
- Keep saved X posts and their sync progress together so interrupted imports resume consistently.
- Verify CoS claim and conflict recovery before reporting success, and explain when a managed checkout stays held.

## Full Changelog

[Compare v6.1.0 and v6.2.0](https://github.com/atomantic/PortOS/compare/v6.1.0...v6.2.0)
