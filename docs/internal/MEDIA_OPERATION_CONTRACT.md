# Media operation status and cancellation contract

HTTP contract for [media operation controls](../features/media-operation-control.md). The complete operation list is the [API Explorer](../API.md). Cancellation requires [operator authority](../API.md#security-model).

| Endpoint | Behavior |
|---|---|
| `POST /api/media/collections/:id/primary/cancel` | Request cancellation after the current file settles. Pass `{ runId }` from `GET /api/media/collections/:id/primary` to target a specific run. Returns 202 with the run ID, or 404 when there is no matching active run. Completed transfers and releases are kept. |
| `POST /api/media/apple-photos/cancel` | Stop the running Apple Photos album import, including the export in progress. Pass `{ runId }` from `GET /api/media/apple-photos` to target a specific run. Returns 202 with the run ID, or 404 when there is no matching active run. Items already imported stay in the collection. |
| `GET /api/music-video/:id/research` | Lists active shot and cameo research in `{ runs }`, with a `runId`, target ID and status (`running`, `cancelling` or `saving`). |
| `POST /api/music-video/:id/research/cancel` | Pass `{ runId }` to cancel the matching project run, or omit it when exactly one run is active. Returns 202 when requested, 404 without a matching run, or 409 when a run must be selected or filing has started. The `music-video:research-seed` event reports `canceled` when research stops. Photos already imported remain in the gallery. |
| `GET /api/decks/:id/generate-prompts/status` | Returns `{ run }` with the active `runId` and status (`running` or `cancelling`), or `{ run: null }` when idle. |
| `POST /api/decks/:id/generate-prompts/cancel` | Returns 202 for a cancellation request. Pass `{ runId }` to target a specific run. Prompts already written remain on the deck. |

## GPU quiet hours

The operator API is `GET/PUT /api/system/gpu-quiet-hours` and `POST /api/system/gpu-quiet-hours/reserve` or `/resume`. Use `POST /api/media-jobs/:id/bypass-gpu-quiet-hours` for a queued render. Peers read availability and the expected eligible time from the federated media status endpoint.
