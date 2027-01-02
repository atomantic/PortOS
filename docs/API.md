# API Reference

PortOS serves its REST API and Socket.IO-compatible realtime events on port 5555.

## Base URL

```
http://localhost:5555/api
```

When a TLS cert is provisioned (`npm run setup:cert`), `:5555` serves HTTPS instead and a loopback-only HTTP mirror runs on `http://127.0.0.1:5553` for local scripts. See [PORTS.md](./PORTS.md).

Open **Dev Tools → API Explorer** on your PortOS instance to browse the live route inventory. These links use the default local HTTP origin. Use your instance's origin if you configured HTTPS or a different address.

- [API Explorer](http://localhost:5555/api-reference/catalog)
- [Internal OpenAPI](http://localhost:5555/api/api-docs/internal/openapi.json) for every mounted HTTP operation. Narrow it with `?path=`, `?prefix=` or `?tag=` and an optional `method=`, or run `node scripts/portos-api.js describe <method> <path>` for one call
- [Exposed OpenAPI](http://localhost:5555/api/api-docs/openapi.json) for APIs enabled in Settings

See [API and MCP tools](./API_TOOL_CONTRACT.md) for semantic tool discovery,
context scope, calls and caller authority.

- `GET /api/api-docs/catalog.json` — searchable metadata for every mounted HTTP operation.
- `GET /api/api-docs/events.json` — searchable realtime event inventory.
- `GET /api/api-docs/asyncapi.json` — AsyncAPI 3 for the realtime transport.
- `GET /api/api-docs/tools.min.json` — the minimized semantic tool resource: only the operations annotated `x-portos-tool`, flattened to provider-neutral tool records with an HTTP binding. Sized for an agent to read whole, unlike the full internal document.

Inferred entries are marked `generated` until a runtime-backed payload contract exists; detailed entries are marked `modeled`. Both inventories reflect the routes and events in the running version.

See [adding an API endpoint](ARCHITECTURE.md#adding-an-api-endpoint) for contributor guidance.

Building a native companion client? See [COMPANION_APP_API.md](./COMPANION_APP_API.md) — the stable, pre-auth-discoverable contract (discovery/identity, HTTP Basic auth vs. operator sessions, instance management, palette actions, daily-log, POST progress, and the iCloud-sync precedent) that the PortDeck app consumes. Basic auth alone does not grant peer management or host control — those need an operator session obtained via `POST /api/auth/login`, same as this section's [Security Model](#security-model) describes for host control below.

## Security Model

PortOS can execute host commands and read private files. Keep administration, APIs, sockets and sidecars on the owner’s private network. Public tunnels, proxies and forwarding are unsupported, including with a password or TLS.

Instance password authentication is off by default. When enabled it normally gates `/api/*` and `/data/*`. Sign in with `POST /api/auth/login` for an operator session. PortOS-spawned agents use their delegated `PORTOS_API_TOKEN` as a Bearer credential. An HTTP Basic or scoped peer credential does not grant operator authority.

Host-control operations include API writes, commands, designated sensitive reads and corresponding realtime events. They require an operator session or, with authentication off, a genuine local connection. Other callers receive `403 HOST_CONTROL_FORBIDDEN`. Public auth and health routes, peer federation, the managed visitor broker and opt-in exposed APIs have their own admission rules. For remote operator work over the private network, set an instance password and sign in. See the [host-control security model](./SECURITY_RISK_ASSESSMENT.md#host-control-security-model).

## Local host diagnostics

`GET /api/system/health/file-descriptors` returns operator-only, machine-local bounded file-table pressure observations and the last count-only process census. Responses are not cached. Process attribution and history are never attached to the peer health summary.

## Federated peer-probe contract

PortOS peers running independently upgraded installs use the following existing
endpoints during periodic reachability probes. They are a **frozen compatibility contract**:
keep their paths, request semantics, and listed response fields compatible.
Additive response fields are allowed. A breaking change needs a new, explicitly
versioned endpoint and a staged migration of the probe. Synchronized record
versions are independent of these probe contracts.

All three requests authenticate with the peer credential described in
[PEER_PUSH_AUTH.md](./PEER_PUSH_AUTH.md#peer-credentials-are-not-operator-authority):
the paired peer token, plus the configured HTTP Basic credential until the
remote confirms the token. They are not a general
cross-install data channel: probe results are stored only as the local peer's
health, app, and sync snapshots. Do not add personal records, peer lists,
credentials, local paths, or build identity to these responses.

| Method | Endpoint | Stable request and response contract |
|--------|----------|--------------------------------------|
| GET | `/system/health/details` | Returns an object containing `instanceId` and `version` (each may be `null`) for peer identity and compatibility display. Newer installs add `peerAuth: { version, accepted }`; `accepted` is true only when this request authenticated with the prober's pair token. A missing field means the prober keeps sending Basic. The health summary remains an object so an older prober can retain it as its last-known health snapshot. |
| GET | `/apps?view=probe` | The periodic probe requests `view=probe`; returns either the legacy app array or `{ apps: [...] }`. Each app entry used by peers retains `id`, `name`, `icon`, `overallStatus`, `uiPort`, `apiPort`, and `type`; fields may be absent or `null` when unknown. Older peers may ignore the query and return the legacy enriched list, which remains compatible with the same field mapping. |
| GET | `/instances/sync-status?forPeer=<instance-id>` | `forPeer` is optional and remains lenient: an unknown or legacy identifier, blank value, or omitted value must degrade to the unscoped status response rather than fail the probe. A recognized peer receives its `cursorForYou` alongside the normal sync status — with this install's own `lastSyncError` / `lastSyncSucceeded` stripped, since those carry local diagnostics and the endpoint is reachable by any tailnet machine. |

The separate `/federation/media/v1` surface is already versioned and has its
own wire contract in [FEDERATED_MEDIA_PROVIDERS.md](./FEDERATED_MEDIA_PROVIDERS.md).

## List views

**A list of large records returns the card row by default, and `view=full` returns
the record.** This applies to `GET /api/tracks`, `/api/mood-boards`,
`/api/creative-director`, `/api/media/collections`, `/api/image-to-3d/models`,
`/api/threejs-models` and `/api/blender-models`. `view=summary` still names the
default. Three reads keep an older name and also accept `view`:

- `GET /api/creative-director/:id` returns the record; `view=summary` or `slim=1`
  slims it.
- `GET /api/messages/inbox` returns full messages; `view=summary` or
  `summary=true` returns rows.
- `GET /api/music-video` returns cards; `view=full` returns records, and
  `view=summary` or `summary=1|true` returns the cursor-paged cards.

`GET /api/music-video/:id?view=card` returns one project's card, the same object
the list returns. `GET /api/music-video/:id/media-pool` carries each take's whole
prompt; `?prompts=short` cuts each to 300 characters at a word.

`GET /api/creative-director?ids=` names its records, so it returns them in full
unless `view=summary` is sent. `GET /api/creative-director` also accepts
`sort=updated` and `statusFilter=in-progress` (with optional `limit`/`offset`)
to filter out `complete`/`archived` projects in storage before ordering and
pagination.

`GET /api/tabletop` returns projected summary cards (`id`, `name`, `format`,
`pitch`, `createdAt`, `updatedAt`, and `completion` counts), omitting
`components`, `rulebook`, `rules`, and `writerHistory`. Fetch a game by ID
(`GET /api/tabletop/:id`) when you need its components, rulebook, rules spec,
or writer history.

`GET /api/image-gen/gallery` and `GET /api/brain/memories` have no card row, so
they are always paged: without `limit` they return the first 50.

## Media gallery

`GET /api/image-gen/gallery` returns `{ items, total, limit, offset }`, with a
default `limit` of 50 and a maximum of 200. `total` counts matches even when the
requested page is empty. `GET /api/brain/memories` returns
`{ memories, total, limit, offset }` (default `limit` 50, maximum 500), or
`{ items, total, nextCursor }` when `cursor` or `search` is sent.
Use `media=true` for image and video records as `{ kind, data }`.
Use an exact filename to resolve a deep-linked preview or
`POST /api/image-gen/gallery/lookup` to resolve a list of up to 200 filenames.
The API Explorer supplies the live filter and action schemas.

## Opt-in list pagination

Pass `limit` or `offset` to `GET /api/tribe/people`, `GET /api/decks`,
`GET /api/tabletop`, `GET /api/rounds` or `GET /api/fableloom` for
`{ items, total, limit, offset }`. Paging uses a default limit of 50 and caps
it at 500. Filters apply before paging, and `total` counts all matching records.
Without paging parameters, decks, tabletop games and looms return arrays, and
Tribe and rounds return `{ people }` and `{ rounds }`.

## Light list views for pickers

`GET /api/tracks`
returns `{ id, title, artist, durationSec, audioFilename, createdAt }` per track in
the same order, selected in SQL so takes, lyrics and prompts stay out of the
response. `view=full` returns every full track record. `limit` and `offset` page
either view.

`GET /api/mood-boards`
returns one card per board with `id`, `name`, `description`, `posterImageRef`,
`createdAt`, `updatedAt`, `itemCounts` (`images`, `videos`, `texts`, `total`),
`analysis` (`analyzed`, `media`), `hasTaste`, `hasStyle` (a non-blank style
prompt), `visualCount` (items with a display image) and `previewItems`, the first
five of those items as `{ id, type, imageUrl, mediaKey, caption }`. It carries no
taste, style or item bodies; `view=full` returns full boards. `GET /api/mood-boards/pins?mediaKey=<key>` or
`?imageUrl=<url>` returns `{ id, name, pinnedItemId }` for every board, where
`pinnedItemId` is the item that asset is pinned as, or `null`. A `mediaKey` takes
precedence, so an asset pinned only by URL is found with `imageUrl`. `GET
/api/mood-boards/:id` returns one full board and adds `width` and `height` to each
item whose picture is on this machine. Sizes are read from the files, not stored.

## Operator workspace status

Use `POST /api/git/status` in the API Explorer with a JSON `path` field to
inspect the working tree of an allowed workspace by path.

## Error Responses

All errors return JSON with consistent structure:

```json
{
  "error": "Error message",
  "code": "ERROR_CODE",
  "timestamp": 1704067200000,
  "context": {}
}
```

When a route throws without naming a `code`, it is derived from the HTTP status
using the same table that the agent-tool resource advertises:

| Status | Code | Meaning |
|--------|------|---------|
| 400 | `BAD_REQUEST` | Malformed request |
| 401 | `UNAUTHORIZED` | Authentication missing/rejected |
| 403 | `FORBIDDEN` | Refused, including a shell command outside the allowlist |
| 404 | `NOT_FOUND` | Resource not found |
| 409 | `CONFLICT` | State conflict (duplicate, stale, or already running) |
| 412 | `PRECONDITION_FAILED` | A required setup step is missing |
| 416 | `RANGE_NOT_SATISFIABLE` | Requested byte range cannot be served |
| 422 | `VALIDATION_ERROR` | Understood but invalid |
| 429 | `RATE_LIMITED` | An action budget was reached |
| 500 | `INTERNAL_ERROR` | Server error (fallback for unlisted statuses) |
| 502 | `BAD_GATEWAY` | An upstream service failed |
| 503 | `SERVICE_UNAVAILABLE` | A dependency is not available |
| 504 | `GATEWAY_TIMEOUT` | A service PortOS called did not answer in time |

Request schema validation answers `400` with
`VALIDATION_ERROR` and the field errors in `context.details`. Domain routes may
also set their own code (for example `MERGE_METHOD_NOT_ALLOWED`) on top of the
status — branch on the status first, and treat an unfamiliar `code` as a
refinement of it. A refused upstream connection answers `502`
`UPSTREAM_UNREACHABLE`, and a git command that ran out of time answers `504`
`GIT_TIMEOUT`. The exception is `POST /api/git/push-all`: when a branch after
the first times out, it answers `200` with `success: false`, marking that branch
`timedOut` and the rest `notAttempted`, so earlier pushes stay reported.

## Local DAW sessions

DAW sessions live in PostgreSQL on the current machine. Use the same operator
session as other private PortOS routes. Audio clips refer to files in the Music
library by basename.

| Method and path under `/api/daw` | Response |
| --- | --- |
| `GET /sessions` | Array of live session summaries with lane counts |
| `GET /projects` | `{ sessions, library }`: live DAW project summaries, and Music Library tracks that have no project yet |
| `POST /projects/open-track` | The project for a library track, created from the track on first open. Send `{ trackId }` for the active take or `{ trackId, renderId }` for a specific take. A track whose project was deleted gets a fresh project at the same id and a higher revision, so this call is how a deleted project is opened again. An existing project is never changed for `renderId`: when no clip plays that take and no code lane holds its source, the reply adds `pendingTake: { trackId, renderId, title }`. |
| `POST /sessions` | `201` and the session. Supply a `title` and optionally a `trackId` to seed an audio lane from its active take. |
| `GET /sessions/:id` | Full session with arrangement and mixer settings, including its `revision` |
| `PATCH /sessions/:id` | Updated session. Send the top-level fields to replace. Optional `expectedRevision` (the `revision` you read) and `client` (the editor's name, shown to other open windows) apply as in [batched edits](#batched-edits). |
| `POST /sessions/:id/edits` | Updated session after applying a batch of [edit operations](#batched-edits) in order |
| `DELETE /sessions/:id` | `{ id }` after soft deletion |
| `POST /sessions/:id/import-track` | Updated session after adding aligned audio lanes at time zero |
| `POST /sessions/:id/trust-imported-source` | Updated session. Send an empty body. `409 DAW_SOURCE_NOT_INERT` when the session holds no inert imported source to trust. This is the only call that clears `importedCodeInert`, it is meant for after you have reviewed the imported code, and it is local to this install: trusting the source starts nothing. See [DAW bundles](features/daw-bundles.md). |
| `POST /sessions/:id/bounce` | `202 { jobId }` for the saved arrangement at submission time |
| `GET /bounces/:jobId/events` | Media queue SSE. The `complete` event carries the export in `result`. |
| `POST /bounces/:jobId/cancel` | Queue cancellation status |
| `POST /sessions/:id/ingredients/prepare` | `201` and the ingredient recorded on `session.ingredients` from `{ audioFilename, range, laneIds }`, where `audioFilename` is a finished bounce of that loop range (`daw-<uuid>.wav` or `.mp3`). `422 DAW_INGREDIENT_LENGTH` outside 6–120 s, `422 DAW_INGREDIENT_SILENT` for a silent bounce, `409 DAW_INGREDIENTS_FULL` past 64 ingredients. |
| `GET /sessions/:id/suno/sources` | `{ songs: [{ sunoSongId, laneId, laneName, title }] }`, the Suno songs the session's clips were imported from |
| `POST /sessions/:id/suno/submit` | `202 { songs: [{ id, songUrl }], style, ingredient }` after a private Suno request. See [DAW to Suno](features/suno-mcp.md#daw-to-suno). |

### Batched edits

`POST /sessions/:id/edits` is the way for agents to change an arrangement. The
body is `{ expectedRevision, client?, edits }`, with 1 to 64 operations applied
in order. The session is saved only if every operation is valid: an invalid
operation is rejected and nothing changes.

- `expectedRevision` is the `revision` from the session you read (an integer of
  at least 1). If the session has been saved since, the request fails with `409
  REVISION_CONFLICT`. Read the session again and resend.
- `client` names the editor, using letters, digits, `_`, `.` and `-` (up to 48
  characters, starting with a letter or digit). Other open windows show it in
  their conflict banner.

| `op` | Fields |
| --- | --- |
| `mix-lane` | `laneId`, plus any of `name`, `color`, `gainDb`, `pan`, `muted`, `solo`, `eq`, `groupId`, `sends`, `duckByLaneId`, `duckAmount`, `synthMix`, `automation` |
| `move-clip` | `laneId`, `clipId`, `startSec`, optional `toLaneId` |
| `trim-clip` | `laneId`, `clipId`, plus any of `label`, `startSec`, `durationSec`, `inSec`, `outSec`, `fadeInSec`, `fadeOutSec`, `gainDb`, `playbackRate`, `loop` |
| `split-clip` | `laneId`, `clipId`, `atSec`, optional `newClipId` |
| `duplicate-clip` | `laneId`, `clipId`, optional `startSec` and `newClipId` |
| `delete-clip` | `laneId`, `clipId` |
| `add-lane` | `lane` (a lane object, optional `id`), optional `index` |
| `remove-lane` | `laneId` |
| `reorder-lanes` | `laneIds`, listing every existing lane exactly once |
| `update-group` | `groupId`, plus any of `name`, `gainDb`, `pan`, `muted`, `solo`, `eq`, `automation`, `sends` |
| `update-master` | Any of `gainDb`, `limiterTruePeak`, `targetLufs`, `preserveDynamics`, `eq`, `automation` |

Each operation's fields are strict: an unknown field is rejected. Example, with
placeholder IDs. It lowers a vocal lane by 3 dB and splits one of its clips at
8 seconds, guarded by the revision read as 7:

```http
POST /api/daw/sessions/:id/edits
Content-Type: application/json

{
  "expectedRevision": 7,
  "client": "review-agent",
  "edits": [
    { "op": "mix-lane", "laneId": "lane-vocal", "gainDb": -3 },
    { "op": "split-clip", "laneId": "lane-vocal", "clipId": "clip-take", "atSec": 8 }
  ]
}
```

Import with `{ trackId }` for the active take, `{ trackId, renderId }` for
a specific take, or `{ trackId, stems: [{ audioFilename, stemRole, sourceRenderId? }] }`
for files already in the library. Add `laneId` (with a single take, not stems) to place
the take as the only clip of that existing lane instead of adding a lane. The
lane keeps its kind, code and strip. This is how a SuperCollider or AI lane
places a new take.

The optional `returns` array holds up to four stereo strips with a wet-only
`reverb` or `delay` effect. The `sends` map on a lane, mix group, or return
keys post-fader linear gains (0–1) by return ID. Omit an entry or set it to
zero to disconnect it. A delay's optional `beats` division follows session
tempo. Send targets must exist, and active return-to-return sends must be
acyclic. When removing a return, patch the affected strips in the same request.

Bounce options include `format` (`wav`, `flac`, or `mp3`), `range` with start
and end seconds, `laneIds`, and `scope` (`mix` or `stems`). The full mix runs
through the last selected audio clip and the routed effect tails. For an
excerpt with an exact end time, pass the range explicitly. Stems mode exports
active mix buses, ungrouped lanes and effect returns before the master, aligned
to the mix's start and length. Stem `kind` is `group`, `lane`, or `return`.
Synth lanes with source and no clips render offline from `synthScores`, the
score the browser compiled for each lane, keyed by lane ID. The server checks
each score against its lane's source as the browser does and never runs song
code. An API client without a browser omits a lane's score, and the server
compiles the lane itself when its source is declarative: named imports from
`portos-synth`, `const` parts and a final `export default song(...)`, using only
literals, arithmetic, signals and built-in calls and methods (no functions,
`each`, spread or loops). This works up to the session limit. `422
DAW_SYNTH_SCORE_MISSING` names a lane without a score whose source the server
cannot compile, with the line at fault. A supplied score is never replaced: `422
DAW_SYNTH_SCORE_INVALID` names a lane whose score is malformed, too large, longer
than the six-hour session limit or uses a sample stored only in the browser. Other
lane types contribute their pre-rendered audio clips.

Exports are stereo at 48 kHz. WAV and FLAC retain 24-bit audio. A configured
`master.targetLufs` masters the mix and measures the encoded file, with integrated
LUFS, true peak and pre-master measurements in `result.loudness`.
`master.preserveDynamics` uses gain-only mastering within the peak budget.
The result includes `audioFilename`, `durationSec`, and the requested `stems`.
Set `saveToTrackId` or `createTrackTitle` to make the mix an active take and
include `trackId` and `renderId` in the result.
