# Architecture Overview

PortOS pairs a React workspace with a Node.js HTTP/realtime server and host-local services.
PM2 manages the application processes. PostgreSQL with pgvector is the required
primary datastore. See [product surfaces](features/product-surfaces.md) for
where features appear in the workspace.

## System Diagram

```mermaid
flowchart LR
    Browser[React workspace] <-->|HTTP and Realtime| Server[PortOS server]
    Server --> DB[(PostgreSQL and pgvector)]
    Server --> Files[Local files and media]
    Server --> PM2[PM2]
    PM2 --> CoS[Chief of Staff runner]
    PM2 --> Chromium[Browser sidecar]
    PM2 --> Autofixer
```

## Directory Structure

| Directory | Responsibility |
| --- | --- |
| `client/src/` | Pages, navigation, components, hooks and domain API clients |
| `server/routes/` | HTTP entry points and request validation |
| `server/services/` | Domain behavior, persistence and integrations |
| `server/lib/` | Shared domain modules, contracts and DB schemas |
| [`lib/`](../lib/README.md) | Dependency-free infrastructure shared across workspaces |
| `browser/`, `autofixer/` | Browser automation and crash-repair sidecars |
| `scripts/`, `data.reference/` | Setup, migrations and shipped defaults |

## Data Flow

React uses the owned router (`client/src/lib/router/`) and icon set (`client/src/components/icons/`), and calls domain API clients in `client/src/services/`. HTTP routes (`server/lib/http/`) validate inputs with the owned schema validator (`server/lib/schema/`) and delegate to services. Those services read and write PostgreSQL or local files, or call host integrations such as PM2. Route errors flow through the centralized handler. See the [API guide](API.md) and [storage policy](STORAGE.md) for the request and persistence contracts.

The server pushes status, progress and data changes through the owned Socket.IO-compatible realtime layer (`server/lib/realtime/`). Clients apply their own mutation responses immediately and reconcile any missed events on reconnect. Long-running jobs may also stream updates over SSE. Those five owned in-repo modules (`server/lib/http/`, `server/lib/schema/`, `server/lib/realtime/`, `client/src/lib/router/`, `client/src/components/icons/`) are CI-enforced in place of removed upstream packages. See [realtime updates](UX_DESIGN_GUIDE.md#realtime-updates-not-polling).

### Chief of Staff

[Chief of Staff](features/chief-of-staff.md) evaluates queued and scheduled work,
selects the configured provider and model, and dispatches agents through the
runner. Progress and outcomes are recorded by the server and surfaced in the
workspace. [AI providers](AI_PROVIDERS.md) describes the available integrations.

### Backup consistency

The shared consistency boundary is implemented in
[backupSnapshotBoundary.js](../server/lib/backupSnapshotBoundary.js) and the
publisher inventory lives in
[backupAssetOwners.js](../server/lib/backupAssetOwners.js), with coverage in
[backupAssetOwners.test.js](../server/lib/backupAssetOwners.test.js).
These sources describe which changes are coordinated with snapshot cuts.

### Peer Sync

Installations can share enabled categories with paired peers on the user's own
network. Periodic snapshot pulls reconcile state, while live media events reduce
latency. Committed deletion tombstones travel with sync so an offline replica
can retire its stale copy when it reconnects. See the
[federation decision](decisions/2026-09-19-user-controlled-federation.md) and
[peer administration](features/peer-administration.md).

### Browser Automation and Autofixer

The [browser sidecar](features/browser.md) runs persistent Chromium. The server
proxies browser management and authorized agents use CDP for automation. The
[autofixer](features/autofixer.md) monitors PM2 crashes, asks a restricted CLI
provider to propose repairs in a disposable checkout, and stages or promotes
patches under the configured verification and promotion policy.

## Security Model

PortOS is a single-operator system on a private Tailscale network. Host control
runs with host privileges. Keep its UI, APIs, sockets and sidecars private.
Instance password authentication and HTTPS are opt-in. Sensitive operations need
operator authority, including when requested by a reachable peer. Use the
[repository security model](../AGENTS.md#security-model) and
[containment profiles](CONTAINMENT.md) when changing these boundaries.

## PM2 Process Map

| Process | Port | Purpose |
| --- | --- | --- |
| `portos-server` | 5555 | HTTP/realtime API and production UI |
| `portos-ui` | 5554 | Vite in development |
| `portos-browser` | 5556, 5557 | Chromium CDP and health |
| `portos-cos` | 5558 | Chief of Staff runner |
| `portos-autofixer` | 5560 | Crash monitoring and repair UI |

PostgreSQL runs outside PM2 as a system service or container. See
[port allocation](PORTS.md) and the [PM2 guide](PM2.md) for configuration.

## Extension Points

### Adding a New Page

A new page is a four-edit workflow: add the page and its route in `client/src/App.jsx`, add the command (without `aliases`/`keywords`) to `NAV_COMMANDS` in `server/lib/navManifest.js`, add matching `aliases`/`keywords` to `NAV_SEARCH_METADATA` in `server/lib/navSearchMetadata.js` (which also exports `resolveNavCommand()`), and add the icon to `NAV_PRESENTATION` in `client/src/lib/navPresentation.js`. Register and tag optional features through the [instance feature registry](INSTANCE_FEATURES.md). Follow the [workspace design guide](UX_DESIGN_GUIDE.md).

### Adding an API Endpoint

Mount the route in `server/index.js`. Use reusable `server/lib/schema/` schemas with
`validateRequest` and send errors through the centralized handler. Register
operation metadata and errors in `server/lib/apiOperationContracts.js`, adding
`x-portos-tool` if the operation is agent-callable. Declare emitted events in
`server/lib/socketContracts/`. Declare a new mount's read access as `'operator'`
or `'open'` in `READ_ACCESS_BY_MOUNT` (`server/lib/hostControlRoutes.js`), and
list a private read under an `'open'` mount in `HOST_CONTROL_GET_ROUTES`. See the
[API tool contract](API_TOOL_CONTRACT.md).

The route and the documentation register the same request schema object.
Describe actual domain error codes with `x-portos-error-codes` because the
error handler prefers an explicit `err.code` over the HTTP status map.
`x-portos-tool` publishes the binding to `tools.min.json`. The live HTTP and
realtime inventories discover routes and events directly from
`server/lib/apiRouteGraph.js` and `server/lib/socketEventInventory.js`;
the registries enrich those entries with modeled contracts.

### Adding setup recipes

Add recipes in `server/lib/setupRecipes.js` with a stable ID, presentation revision, group, requirements, settings route, actions and a read-only detector. Return `check_unavailable` for missing observations, and `unavailable` for unsupported hardware. A detector may return `{ state, detail }` to explain the state. Put its read-only reader in `server/services/setupRecipeObservations.js`. Set `proactive` only for a recipe that belongs in dashboard prompts, and `explore` for an integration that waits for an interest or search. Keep cheap core diagnostics and optional observations separate. Use existing installers for actions. Raise the revision for an actionable change worth presenting again. Machine-local settings retain only decisions, presented revisions and the external backup you record. A verified updater hint is advisory and never starts a setup action.

### Adding a Service or Shared Helper

Keep domain work in `server/services/`, pure helpers in the appropriate
`lib/` directory and React lifecycle behavior in `client/src/hooks/`.
Search `node scripts/lib-catalog.js <term>` before adding helpers. Cataloged
modules open with a one-sentence summary of at most 200 characters. Follow the
[module guide](../.agents/skills/portos-add-module/SKILL.md) for placement.

### Adding a Data Store

Choose the tier from the [storage policy](STORAGE.md). Core relational records
belong in PostgreSQL with schema migrations. File-backed collections use
`createCollectionStore` for schema-versioned layouts, atomic writes and queues.

### Adding CoS Task Types

Register a scheduled task and its default interval in
`server/lib/scheduledTaskTypes.js` and `server/services/taskScheduleRegistry.js`.
Add its default prompt and run `node scripts/regen-prompt-integrity-snapshot.js`
after changing prompt defaults. Register configurable audits in
`server/lib/auditCatalog.js`. For a filing-only task, add a preset in
`server/lib/workTracker.js` and use `{trackerInstructions}` in its prompt.
Add its workflow stage in `server/services/workflow.js`. See the
[Quota Burn guide](QUOTA-BURN.md) for how audit presets feed schedules.
