# Release v13.2.0 - Cut to the Beat

Released: 2026-12-31

## Highlights

- **Cut picture and sound together.** Mark source ranges and insert or overwrite them, adjust cuts frame by frame, and audition beat-aligned joins to fit a longer score to a locked cut.
- **Keep edits in context.** Attach overlays and sounds to clips so they move with the picture, search timed dialogue in the source monitor, and compare AI edit suggestions with the original cut before applying them.
- **Work upstream from a managed fork.** Track and contribute to a verified upstream repository in isolated worktrees, with separate views for upstream contributions and fork maintenance.

## Added

- Film can turn the selected source range into a new take, promote shots with one click, and find unassigned ingredients for the selected shot.
- Film and Video Timeline show source-aligned audio waveforms and support redo for script and timeline edits.
- Film can loop the timeline mix during shot preview and audition reversible cleanup and gain adjustments for quiet voiceovers.
- Media Publish can run an optional editorial preflight and plan separate X campaign drafts around the source cut.
- Saved X posts can retain creator references and compare engagement at similar post ages.
- Stitch can delete loops, collect inline feedback, and show more readable reports.

## Changed

- Managed forks can preview screened repairs for outside pull requests and apply them against the verified head.
- AI Providers offers clearer keyboard navigation, individual retries for credential panels, and effort and generation controls that match the selected route.
- ACE-Step v1 needs fewer dependencies on Apple Silicon and CUDA.
- Media handoffs strip location metadata and embedded cover images where supported, and image-treatment previews, timeline waveforms, and designated PDF exports require host control.

## Fixed

- Timeline exports keep retimed picture and audio cuts aligned to the frame grid, and shot previews stop showing the previous shot at the start of a reversed clip.
- Film projects in 4:3 report the correct aspect ratio in Media Publish.
- Database setup and status honor configured ports, and Docker administration uses the discovered CLI.
- A failed self-update restores the previous Node.js version pin, and the Update tab follows the server's live update state.
- Feature Agents retain the selected app and run options, recover unblocked runs, and keep transcripts tied to the right run.
- Review Hub recovers interrupted Abuse Guard scans without opening a new investigation on restart.

## Full Changelog

**Full Diff**: https://github.com/atomantic/PortOS/compare/v13.1.0...v13.2.0
