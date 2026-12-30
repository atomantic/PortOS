# Release v13.1.0 - Shot Caller

Released: 2026-12-30

## Highlights

- **Direct each film shot from one editor.** Choose references, start and end frames and a video provider, render or edit the take on screen, then approve it straight into the cut.
- **Let PortOS work through Stitch suggestions.** The new Stitch page and app tabs find your existing loops and can start recommended work on a schedule. Stitch is off by default, and each loop starts unscheduled in dry-run mode.
- **Build a commission from your catalog.** Pick a destination, mix saved and new subjects, choose the writer and renderer for each step, and get an editable project back.
- **Edit a music video from its first opening shot.** The timeline now covers the opening as well as the song, and a project can be copied into an independent Film.

## Added

### Film

- Stills and clips can use cast, environment and object pictures as references, picked from the film's cast library, the gallery or an upload.
- Shots can have separate start and end frames, take their end frame from the next shot, or trade the two.
- Clips can be extended, and clips and stills can be edited with a written change beside the render buttons.
- Make GIF loop turns saved pictures into a silent clip with overlaps and per-photo layouts, and Date stamp files a stamped copy of a still as a new take.
- Stills can be checked against their references, and each clip's first picture can be checked against its start still.
- Takes can carry notes or be rejected, and frames sort into Start, End and Unused.

### Publishing

- Substack Notes is a separate release destination with its own copy and a manual posting handoff.
- Posting reminders can be canceled, and collapsed destinations show the reminder date.

### Apps and Chief of Staff

- Chief of Staff can evaluate all of an app's Stitch suggestions together, choose between alternatives and report why each one was started, skipped or held.
- Daily PortOS Metrics reporting to Stitch is now a separate opt-in. Existing working reporting setups stay on.

### POST

- Daily sessions can include new Learn cards, up to five a day, with a preview before the first recall test.
- The one-minute practice offer also appears while Film shots, commissions and agents are running.

## Changed

- Approving a Film take puts it in the cut, and choices about takes, notes and shot length save themselves when no script changes are waiting.
- The Film shot editor keeps its controls clear of the preview and groups transitions and effects with their remaining capacity.
- Mood boards sync whole Pinterest boards, including private boards and sections, and hold 2,000 items instead of 500.
- Substack publishing prepares a native video draft by default, with the article and YouTube format still available.
- Managed apps, Models, Calendar, Messages and Settings group their long tab rows into sections.
- Scheduled tasks list each app on one row with only the settings it changes from the defaults.
- App Issues keeps claim settings collapsed so open issues appear first.
- POST sequence recall is untimed, shows credit for each line and explains how hints affect the score.
- Abuse Guard warns before replacing an app credential, explains problems in plain language and shows which provider and model settings are inherited.
- Runway Creative shows progress for each action, confirms before disconnecting and can dismiss stuck tasks.
- Codex providers whose model tiers still name retired models move to current ones.
- Gallery, Review Hub, Brain, Usage, run history and storyboard playback do less work on large histories.
- Films that use the new shot references, end frames or kept start checks sync only with machines on this release, so update your PortOS machines together.

## Fixed

- Animated GIFs added to the gallery, a collection or a mood board stay animated.
- Commissions no longer pause because a generated description or prompt exceeds a PortOS length limit.
- Commission galleries offer a retry when loading fails instead of listing live projects as unavailable.
- Film image requests say which attached picture is the start frame, and a cast member's only photographic guide sheet is sent with stills.
- Film keeps its filters and open panels when you move between shots.
- Claiming an issue by hand continues work left by an earlier run instead of stopping on its branch.
- A provider command that ignores a cancel or timeout is now stopped.
- Email previews open links in a new tab and offer remote images only when loading them will work.
- The notifications panel uses the available page height.
- Cloud video generation opens without local Python setup warnings.
- FableLoom exports and hosted sessions offer a retry when their readiness check fails.
- POST accuracy ignores skipped questions, early exits no longer distort N-Back and Schulte Table progress, and memory practice scores leave out hinted answers.
- Morse practice announces a new letter only when the level advances.
- Runway Creative shows price quotes with the current estimator.
- On installs without a password, other devices can no longer start several Film and Music Video media checks.
- PortOS Browser blocks more disguised private-network addresses, including requests from embedded frames and workers, and no longer receives server secrets.

## Full Changelog

[Compare v13.0.0 and v13.1.0](https://github.com/atomantic/PortOS/compare/v13.0.0...v13.1.0)
