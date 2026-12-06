# Retiring a Feature

Removing a feature, integration, page, API route, feature flag, setting or
environment variable is a **breaking change**. Installs update on their own, and a
removal can delete data, so the removal has to reach users as a major release whose
notes they read before updating. See [versioning](VERSIONING.md).

## Decide before writing code

- **Is the external service alive?** Probe it, read its status/announcements and
  record the evidence (dates, HTTP results) in the PR.
- **What happens to the user's data?** Choose deliberately and say so in the
  commit: drop it with a migration (DB tables, credentials, attachments), or leave
  it on disk and label it as retired in Data Manager
  (`server/services/dataManagerCategories.js`). Never leave a credential or a
  copy of private messages behind silently.
- **Who still needs it?** A user who depends on the feature keeps it by forking
  PortOS and staying on the last release of the previous major. The release notes
  must say so.

## Remove everything the feature owns

- Server: routes and their mounts in `server/index.js`, services, integrations,
  `lib/*Validation.js` schemas, query schemas, socket bridges and subscriber
  namespaces, boot/init hooks, schedulers, backup restore owners
  (`server/services/backup/restore.js`) and the `PATHS` entry.
- Client: pages, routes in `App.jsx`, components, `services/api*.js` wrappers,
  hooks, `test/pageShellSnapshot.json` entries.
- Navigation: the `NAV_COMMANDS` entry (`server/lib/navManifest.js`),
  `NAV_SEARCH_METADATA`, `navPresentation.js` icon, sidebar test assertions.
- Feature flags: the `instanceFeatureRegistry.js` entry and every
  `featureAreas.js` / feature-priority reference.
- Built-in System Tasks: delete the default from
  `server/services/autonomousJobs/defaults.js` and add its id to the retired set
  in `mergeWithDefaults`, so a stored copy is dropped at boot rather than failing
  on every scheduler fire.
- Registries keyed by the feature: untrusted-content sources, creative-latitude
  stage names, AI-assignment sources, route caller allowlists, host-control and
  log-privacy guard tables.
- `.env.example` variables, docs (`docs/features/`, `docs/README.md`,
  `GOALS.md`, ADRs that describe the feature as current).

Search for every identifier the feature used (`git grep -i <name>`) until nothing
but the migration and its tests remains.

## Keep stored data valid

Removing an id from a closed enum or a `.strict()` schema breaks installs that
stored it: a strict settings slice that still carries the old key refuses every
later save, or fails the whole policy. Ship a migration in `scripts/migrations/`
that strips the retired key from each stored document (precedents: 482 for
feature flags, 486 for untrusted-content sources), with a test that runs the
schema against the migrated document. Drop DB tables with a migration in
`server/scripts/db-migrations/` (precedent: 039) and remove their DDL from
`server/lib/db/schema/` and `server/scripts/init-db.sql`.

## Ship it as breaking

- Mark the commit and the PR title with `!` (`feat!: retire …`) and add a
  `BREAKING CHANGE:` footer that says what is removed, what happens to existing
  data on upgrade, and how to keep the feature (fork and stay on the last
  release of the current major). `/do:release` reads these markers to choose a
  major version, and automatic updates stop at them.
- Close the feature's open tracker issues with a comment linking the removal PR.
- Announce the retirement in the release before the major one when possible, so
  users have a release cycle to fork.
