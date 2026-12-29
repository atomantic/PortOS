# Optional instance features

How per-install optional features (`post`, `datadog`, `jira`, the `comms`
integrations, …) are declared, resolved, gated in navigation, grouped under one
toggle, and kept in sync with the background work they arm. The rules here
expand on the navigation gating and background-work toggle guidance in
[.agents/skills/portos-add-page/SKILL.md](../.agents/skills/portos-add-page/SKILL.md),
which covers the `NAV_COMMANDS` entry itself.

## Registry and resolution

`server/lib/instanceFeatureRegistry.js` declares every optional feature the user
toggles in **Settings > Features**. `server/services/instanceFeatures.js`
resolves each one as **stored override → auto-detection of the integration it
fronts → `defaultEnabled`**.

## Audit priority

**Dev Tools → System Resources → Overview** has an **Audit priority** section at
the bottom, closed by default. It shows each PortOS area's effective tier,
source, and recent activity. Find the page in ⌘K with **audit priority** or
**feature priorities**. Search by area name or ID and filter by effective
tier. Areas are ordered from P0 to P3, then by pinned status and days active in
the last 30 days within each tier.

P0 is audited first, P1 receives normal coverage, P2 is checked for real
defects, and P3 is skipped in routine quality audits. Select **P0**, **P1**,
**P2**, or **P3** to pin the area at that tier. Choose **Auto** to clear the
pin and use the automatic tier, which reflects feature state and learned usage.
Security, privacy and data-integrity audits cover every tier.

For managed apps, use **Edit App → Workflow → Audit priorities**. Each
`app.featurePriorities` entry assigns a tier to named repository paths.
Unlisted paths are P1, and managed-app usage does not change these entries.
See [Audit priorities](features/self-improvement-audits.md#audit-priorities)
for the learning rules and managed-app entry format.

## Navigation gating (client-side, on purpose)

A nav entry tagged `feature: '<id>'` (or living in a section listed in
navManifest's `SECTION_FEATURE` map) drops out of `⌘K` and the sidebar while
that feature is off. **The `<Route>` keeps working**, so bookmarks, direct
links, and voice `ui_navigate` still resolve.

The gate is applied CLIENT-side (`useInstanceFeatures` +
`client/src/lib/navFeatures.js`), not by filtering the manifest response: `⌘K`
and the voice widget each fetch `/api/palette/manifest` once per session and it
is HTTP-cached, so a server-side filter would both defeat that cache and still
show hidden pages until a reload.

Destination icons live in `NAV_PRESENTATION` in
`client/src/lib/navPresentation.js`. The same registry supplies icons for
section tabs and saved Pinned and Recent rows. Its projection
excludes local hub and studio views from the sidebar, while sidebar rows inherit `feature`, `section` and `label` from `NAV_COMMANDS`. Tests keep each icon keyed
to a live manifest path and check that feature tags and section gates refer to
registered features and sections.

## Feature groups (one toggle, additive)

`INSTANCE_FEATURE_GROUPS` in `server/lib/instanceFeatureRegistry.js` declares
the groups (today: `comms`, holding FaceTime Audio, iMessage, Signal, X and
Stacker News). A feature joins one by carrying `group: '<groupId>'`
on its descriptor — that is the whole edit.

`resolveOne` in `server/services/instanceFeatures.js` resolves a grouped
feature as **its own stored override → the group flag → the detector →
`defaultEnabled`**: an explicit per-feature override always wins, and only a
feature left on "inherit" answers to its group (group off hides it, group on
hands it straight back to its normal resolution). Setting an override back to
inherit deletes the stored key rather than writing a third sentinel, so it
reads exactly like a feature nobody ever touched.

**A group's own `enabled` defaults to `true` when no group state is stored.**
That default is the parity guarantee: an install with no
`instanceFeatureGroups` in settings resolves every member exactly as it did
before the group existed, so registering a group is never a silent hide and
needs no settings migration. Malformed group settings fail toward `false`,
matching the per-feature override's own posture. An ungrouped feature is
completely unaffected.

## Sidebar domains

`NAV_DOMAINS` in `server/lib/instanceFeatureRegistry.js` lists the optional
top-level sidebar sections: Create, Brain, Models, Dev Tools, Identity,
Calendar, Chief of Staff, Comms, Health, and Brain Training. Every domain
defaults to visible.

`SECTION_DOMAIN` in `server/lib/navManifest.js` maps a real section label to
one of those ids. `NAV_COMMANDS` copies that id onto each page in the section.
The sidebar and the command palette drop a section while its domain is off.
The route still opens from a bookmark, a direct link, or voice navigation.

Visibility is stored on `settings.navDomains` as `{ [domainId]: { enabled } }`.
No stored map shows every domain. A malformed map hides them. Settings >
Features and `PUT /api/settings/features/domains` write the flags, and can
store `hideFirstRunCard` in the same settings write.

A dashboard first-run mission (`client/src/lib/firstRunMissions.js`) scopes
the same map: it shows that mission's domains and hides the rest. The write
does not touch `settings.instanceFeatures`.

Sidebar domains are navigation-only. They are not `INSTANCE_FEATURES`. Hiding
Health or Brain Training from the sidebar does not turn off health tracking,
reminders, metrics, or sync.

## A toggle that arms background work reconciles at toggle time

A subsystem gated on "feature on AND credential present" and started once in
`services/bootstrap.js` is silently wrong the moment either half of that gate
moves at runtime. On a live install, storing a messaging-bridge credential left
its realtime transport down and no sweep registered for 48 minutes, until a
restart — and the mirror-image gap left a socket relaying on a token a
disconnect had just revoked.

Give the subsystem one idempotent `reconcile…()` that reads the gate and moves
everything to match it, and call it from every path that can move the gate
(each credential write, the feature toggle, the group toggle, disconnect).
Make repeat calls no-ops rather than re-registrations — re-`schedule()`ing an
existing event resets `nextRunAt` a full interval out, so an unrelated toggle
would keep pushing the next run away — serialize overlapping calls on one
tail, and log transitions only, so an install that has never enabled the
feature still narrates nothing. `reconcileDockerContainment` in
`server/services/dockerContainment.js` is the worked example.

## Stitch Loop

The optional Stitch Loop feature enables aggregate Insights reporting and
individually configured managed-app browser loops. Browser Starts remain opt-in
on each app and dry-run by default. See [Stitch browser automation](features/stitch-browser.md).
