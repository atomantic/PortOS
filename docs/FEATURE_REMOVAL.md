# Retiring a Feature

Removing a feature, integration, page, API route, feature flag, setting or
environment variable is a **breaking change**. Installs update on their own, and a
removal takes a feature away from users who rely on it, so the removal has to reach
users as a major release whose notes they read before updating. See [versioning](VERSIONING.md).

## Decide before writing code

- **Is the external service alive?** Probe it, read its status/announcements and
  record the evidence (dates, HTTP results) in the PR.
- **What happens to the user's data?** An upgrade never deletes it. The feature's
  directories and tables stay until the user deletes them under Data Manager →
  Retired feature data (see [Keep the user's data](#keep-the-users-data)). Only
  settings keys that would fail validation are stripped automatically.
- **Who still needs it?** A user who depends on the feature keeps it by forking
  PortOS and staying on the last release of the previous major. The release notes
  must say so.

## Remove everything the feature owns

- Server: routes and their mounts in `server/index.js`, services, integrations,
  `lib/*Validation.js` schemas, query schemas, socket bridges and subscriber
  namespaces, boot/init hooks, schedulers, backup restore owners
  (`server/services/backup/restoreOwners.js`) and the `PATHS` entry.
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
but the migrations, their tests and the retired-feature registry remains.

## Keep the user's data

- Register the feature in `RETIRED_FEATURES` (`server/lib/retiredFeatures.js`)
  with its `data/` directories and PostgreSQL tables (children first). That
  entry powers the Data Manager → Retired feature data section, where the user
  sees what is left and deletes it with one confirmation. Deleting drops the
  tables `RESTRICT` and purges their `record_audit` snapshots.
- Remove the tables' DDL from `server/lib/db/schema/` and
  `server/scripts/init-db.sql`, so fresh installs never create them, but do not
  ship a migration that drops them. The full-restore reset plan reads
  `RETIRED_TABLES`, so a lingering table never blocks a restore. A shipped
  migration that reads a retired table becomes a no-op (precedent: 034).
- Keep a `dataManagerCategories.js` entry for each directory with
  `retiredFeature: '<id>'` and `deletable: false`, so the category row points at
  the retired section instead of offering a second, file-only purge.
- Keep backup exclusions for credential files the feature stored, so leftover
  secrets never leave the machine in a backup.
- Keep any erasure or retention sweep that covers a retired table (Tribe's purge
  still expires `tribe_identities` snapshots) until the table is gone.

## Keep stored settings valid

Removing an id from a closed enum or a `.strict()` schema breaks installs that
stored it: a strict settings slice that still carries the old key refuses every
later save, or fails the whole policy. Ship a migration in `scripts/migrations/`
that strips the retired key from each stored document (precedents: 482 for
feature flags, 486 for untrusted-content sources), with a test that runs the
schema against the migrated document. Those migrations touch configuration
only: never the feature's own data directories or tables.

## Ship it as breaking

- Mark the commit and the PR title with `!` (`feat!: retire …`) and add a
  `BREAKING CHANGE:` footer that says what is removed, that its data stays until
  the user deletes it in Data Manager, and how to keep the feature (fork and stay on the last
  release of the current major). `/do:release` reads these markers to choose a
  major version, and automatic updates stop at them.
- Close the feature's open tracker issues with a comment linking the removal PR.
- Announce the retirement in the release before the major one when possible, so
  users have a release cycle to fork.
