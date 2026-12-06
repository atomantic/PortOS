# Release v2.142.0 - Watchful Heron

Released: 2026-12-06

## Coming in v3.0.0

The next major release retires three integrations. **Updating to v3.0.0 deletes their data.**

- **Beeper is retired.** The Messages → Beeper tab, its realtime connection, Tribe identity links made from Beeper participants and the Beeper feature flag go away. Updating deletes the mirrored Beeper conversations, messages and attachments, the stored Beeper access token, unsent outbox drafts and Beeper settings.
- **Moltbook and Moltworld (Social Agents) are retired.** The Agents page, agent personalities, platform accounts, automation schedules, published-content history and the Moltworld exploration System Task go away. Moltworld's service has been unreachable since at least late October, and Moltbook is no longer used for the agents' social posting. Updating deletes the agent personalities, platform account credentials, schedules, drafts, activity and published-content history, and the Moltbook content-safety settings.
- To keep any of these features, don't update to v3.0.0. Fork PortOS, stay on v2.142.0, and use **Update from Fork As-Is**.

Automatic updates stop at v3.0.0, so nothing is deleted without you updating by hand from the Update tab after reading its notes.

## Highlights

- **Safer automatic updates.** Automatic updates now stop at a major release, or at any incoming change marked as breaking, and the Update tab explains why so you can read the notes and update by hand.
- **Eidoverse residents.** Connect a scoped Eidoverse resident from PortOS, get guidance on enrollment and world roles, and recover from a stalled save check directly on the update banner.
- **Managed app reliability.** Restarts wait for a successful health check, app configuration changes reach open pages right away, and invalid task overrides are refused.

## Added

- Automatic updates stand down at a new major version or a change marked as breaking, and the automatic-updates panel says a major release needs a manual update.
- Connect a scoped Eidoverse resident from PortOS, with a guide that explains when a world needs enrollment, a world role or an Owner grant, plus a retry action.
- Rehearse the selected legacy Eidoverse save on private copies during a managed update, including a check that the original models carry over, without changing the live world.

## Changed

- Eidoverse resident recovery stays scoped to the selected world, so a credential for one world never affects another.
- The Eidoverse update banner offers the same read-only Resolve with agent action as the Git tab when the save check stops an update.
- Three.js model generations in progress now appear in Live Activity and hold off maintenance until they finish.
- Dynamic project rows in the navigation drawer use smaller type and tighter spacing.
- Python, Swift, Blender and machine-learning helper processes no longer receive PortOS's server secrets.
- Persistent Mind process audits read archived agent records faster.

## Fixed

- Managed app restarts wait for a successful health check before reporting success.
- App configuration changes reach open pages immediately, and GitHub refreshes only update the apps they apply to.
- Document saves outside a git repository are refused, and task overrides with invalid provider pins or intervals are rejected.
- Self-update keeps the managed browser open and reliably detects when PortOS has restarted.
- Three.js generation stays within its detail limit and handles large reference images.
- Text-only models can no longer be chosen for image reconstruction.
- Scheduled issue batches start right away instead of sitting out the app review cooldown with no agents running.
- New managed apps keep every setting entered when they are created, including TLS port, processes and DataDog configuration.
- Persistent Mind memories are read-only in Chief of Staff memory views, with full content and version history still available.
- Restoring a backup keeps this machine's Runway and Suno sign-ins.

## Full Changelog

[Compare v2.141.0 and v2.142.0](https://github.com/atomantic/PortOS/compare/v2.141.0...v2.142.0)
