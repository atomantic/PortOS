# Release v6.0.0 - Studio in Motion

Released: 2026-12-14

## ⚠️ Before you update

- **Browser Auto-connect is retired.** Saved values are ignored. Shared-sidecar installs take their CDP host, CDP port, and health port from the deployment configuration and show them as read-only in Browser settings.
- **Some legacy API endpoints are retired.** The removed endpoints include individual record reads, bulk replacements for CoS templates and the iMessage blocklist, direct deletion of Review Hub items and tool records, and the usage-history reset. The removals preserve stored data, including usage history. If you use a custom integration, check the [removed reads](https://github.com/atomantic/PortOS/commit/f08a48c248), [removed writes](https://github.com/atomantic/PortOS/commit/8ac4116e58), and [usage reset removal](https://github.com/atomantic/PortOS/commit/a3c0bc5e15).
- To keep a retired setting or endpoint, fork PortOS at v5.2.0 and use **Update from Fork As-Is**. Major updates require a manual update.

## Highlights

- Compose in Synth with visual score controls, expressive note and vowel shaping, and AI guidance informed by measured take comparisons.
- Perform a Synth remix, record your moves, and automate the master mix. Three editable studies demonstrate the new instruments and effects.
- Restore individual files from Backup settings and manage oMLX installs, upgrades, and runtime status across your fleet.

## Added

- Shape Synth tracks with vocoding, physical-model instruments, three-band drive, and room and hall reverb.
- Compare takes at matched levels, inspect loudness and dynamics, and export full-length scores and stems.
- Edit Docker containment settings from the feature card and set the number of tool rounds per Voice turn.
- Rename or delete a game from its detail page, delete a saved story from the Continue list, and edit an installed LoRA’s name and recommended scale.
- Set your usual wake and sleep times for chronotype analysis, edit activity budgets in place, and switch weeks in the goal scorecard.
- Browse more GitHub notifications and iMessage history with paginated views, and clear the Contacts cache from Messages.

## Changed

- See the exact prompt sent for Rounds and Games, and see when Ask omits earlier turns to fit the selected model.
- Choose models for Insights generation, inspect the scorecard’s Brain log, and compare GPT-6.3 Astra on the matching benchmark edition in Models.
- See CoS Daily Briefings update after saves and inspect or revert job-specific prompt overrides.
- Refresh Music Video Assets, media collections, Games, and Apps process status as changes happen.
- Require operator or owner authority for additional private reads, and require HTTPS when the CLI sends Bearer credentials to a remote host.
- Load the app and individual Music Video editing views with smaller initial bundles.

## Fixed

- Save editable Synth takes as WAV when Vorbis is unavailable, and render complete scores and stems without the previous duration limits.
- Preserve locked soundtrack audio during Music Video edits, align video erase masks with the visible frame, and prevent duplicate render submissions.
- Keep Music Video shot controls usable on smaller screens, restore Making-Of video links, and show queued erase jobs.
- Preserve unsaved edits across live updates in the sidebar and production pipeline, and keep Dashboard activity actions stable during refreshes.
- Recover interrupted CoS runs without marking an unpublished local commit as delivered, and support **BTW** and **Finish** for Claude TUI agents running through the durable runner.
- Recover Persistent Mind after interrupted turns, retry failed journal ranges, and show why a provider is unavailable.
- Surface retryable read failures in Story Builder, Voice Studio, Fleet, and Developer Tools, and keep **Stop** available when a runner stop fails.
- Improve keyboard and screen-reader behavior in dialogs, the command palette, Media, and Mind.
- Keep loaded Stacker News lists visible after sync, show saved moderator feedback, and report partial outreach scans without clearing the current Timeline.

## Removed

- Retired Browser Auto-connect and made shared-sidecar connection fields read-only.
- Retired legacy API reads and writes for individual records, bulk CoS template and iMessage blocklist replacements, direct deletion of Review Hub items and tools, and the usage-history reset.

## Full Changelog

[Compare v5.2.0 and v6.0.0](https://github.com/atomantic/PortOS/compare/v5.2.0...v6.0.0)
