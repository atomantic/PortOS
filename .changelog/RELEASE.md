# Release v3.0.0 - Worldbuilding Chameleon

Released: 2026-12-07

## ⚠️ Before you update

- **Beeper is retired.** The Messages → Beeper tab, Beeper sync, and live Tribe identity links from Beeper are gone. Updating removes Beeper settings and leaves mirrored conversations, messages, attachments, the stored access token, outbox drafts, and stored Tribe identity links on the install.
- **Social Agents, Moltbook, and Moltworld are retired.** The Social Agents page, social posting tools, and the Moltworld Exploration task are gone. Updating removes the retired Moltbook settings and leaves agent personalities, platform credentials, schedules, drafts, activity, and published history on the install.
- v2.142.0 announced these retirements and warned of automatic data deletion. v3.0.0 preserves the stored data listed above. You can remove it under **Data Manager → Retired feature data** by confirming a deletion.
- To keep using these integrations, fork PortOS, stay on v2.142.0, and use **Update from Fork As-Is**. To install v3.0.0, update manually from the **Update** tab.

## Highlights

- **Eidoverse worlds set themselves up.** PortOS enrolls its resident automatically, founds a fresh managed world when needed, and gives the resident and the configured human name Owner access.
- **Mood Boards turn references into a reusable look.** **Extract taste** measures pinned images and saves a palette and short visual rule sheet for later renders.

## Added

- Data Manager shows the stored data for retired integrations and offers a confirmed cleanup for each integration.
- Managed Eidoverse updates can convert an eligible legacy world with verified ownership, retain a private backup, and check that the owner can still access the converted world.

## Changed

- Eidoverse update checks support larger model libraries and name the model when a save check blocks the update.
- New Music Video title cards render over film effects by default, keeping the lettering steady.
- Enabled and disabled Media Models use distinct colors in the catalog.
- Scheduled Chief of Staff issue batches can overlap as full swarms when Swarm Mode is enabled and agent capacity is available.
- The managed Apple Silicon Splash runtime uses version 1.7.7.
- Cloud media uploads strip hidden source metadata, and temporary video inputs are cleaned up as jobs finish.

## Fixed

- Chief of Staff screens have clearer accessible controls and focus behavior.
- Memory previews preserve access history, zero confidence stays visible, and changes to available embedding models appear immediately.
- Managed apps pick up a changed launcher on start, restart, or update, and PortOS stays running when an unfinished Git operation blocks its own update.
- Git Status disables actions that have nothing to do when the checkout is clean and matches its remote.
- Backup and restore protect local credentials, preserve file permissions during migration, and handle read-only folders and standard macOS backup exclusions.
- Image generation uses the configured default mode and keeps reference-image refusals visible beside other errors.
- Music Video reports failed story track renders and clears outdated tracks when their source changes.
- Reference and walk workflows keep late submissions from spilling into a different record.
- Sprite forks clean up unfinished records when a render cannot start, and video frame extraction stops cleanly if it times out.
- Launch videos in generated GitHub README files appear as playable videos.

## Removed

- Beeper sync, the Messages tab for Beeper, and its Tribe identity links are retired. The stored data stays on the install until you remove it from Data Manager.
- Social Agents, including Moltbook and Moltworld posting, automation, and exploration, are retired. The stored data stays on the install until you remove it from Data Manager.

## Full Changelog

[Compare v2.142.0 and v3.0.0](https://github.com/atomantic/PortOS/compare/v2.142.0...v3.0.0)
