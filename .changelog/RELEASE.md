# Release v6.0.0 - Studio in Motion

Released: 2026-12-14

## ⚠️ Before you update

- **Browser Auto-connect is retired.** Saved values are ignored. Shared-sidecar installs connect over loopback and get their CDP and health ports from the deployment configuration. They ignore saved connection fields and CDP host and port environment overrides. Saved connection fields stay on disk, and isolated installs still honor their connection settings and overrides.
- **Some legacy API endpoints are retired.** The removals include individual and collection reads, single-template updates in CoS, whole-blocklist replacements in iMessage, direct deletion of Review Hub items and tool records, and the usage-history reset. The removals preserve stored data, including usage history. See the [removed reads](https://github.com/atomantic/PortOS/commit/f08a48c248), [removed writes](https://github.com/atomantic/PortOS/commit/8ac4116e58), and [usage reset removal](https://github.com/atomantic/PortOS/commit/a3c0bc5e15).
- **Review custom integrations before updating.** Configure an HTTPS URL for remote Bearer-authenticated requests from the PortOS API CLI or PortOS ACP CLI. Newly restricted routes for private messages, calendar, contacts, Tribe, search, imported chat archives, health, identity, Insights, and selected app, host, and CoS records require operator authority. Listing, provisioning, or revoking managed credentials requires a signed-in owner session or a direct local connection on a passwordless install.
- To keep a retired setting or endpoint, keep your fork’s `main` branch at v5.2.0 and configure the installation to update from that fork before using **Update from Fork As-Is**. Major updates require a manual update.

## Highlights

- Compose in Synth with visual score controls, expressive note and vowel shaping, and AI guidance informed by measured take comparisons.
- Perform a Synth remix, record your moves, and automate the master mix. Three editable studies demonstrate the new instruments and effects.
- Restore individual files from Backup settings.

## Added

- Shape Synth tracks with vocoding, physical-model instruments, three-band drive, and room and hall reverb.
- Compare takes at matched levels, inspect loudness and dynamics, and export full-length scores and stems.
- Install, update, and uninstall oMLX on the local Apple Silicon host, and see Fleet Host status in Models → Runtimes.
- Edit Docker containment settings from the feature card and set the number of tool rounds per Voice turn.
- Rename or delete a game from its detail page, delete a saved story from the Continue list, and edit an installed LoRA’s name and recommended scale.
- Set your usual wake and sleep times for chronotype analysis, edit activity budgets in place, and switch weeks in the goal scorecard.
- Browse more GitHub notifications and iMessage history with paginated views, and clear the Contacts cache from Messages.

## Changed

- See the exact prompt sent for Rounds and Games, and see when Ask omits earlier turns to fit the selected model.
- Choose models for Insights generation, inspect the scorecard’s Brain log, and compare GPT-6.3 Astra on the matching benchmark edition in Models.
- See CoS Daily Briefings update after saves and inspect or revert job-specific prompt overrides.
- Refresh Music Video Assets, media collections, Games, and Apps process status as changes happen.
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
- Retired legacy individual and collection reads, single-template updates in CoS, whole-blocklist replacements in iMessage, direct deletion of Review Hub items and tools, and the usage-history reset.

## Full Changelog

[Compare v5.2.0 and v6.0.0](https://github.com/atomantic/PortOS/compare/v5.2.0...v6.0.0)
