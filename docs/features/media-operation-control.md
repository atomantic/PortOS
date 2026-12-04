# Media operation status and cancellation

Use the active run ID when canceling a run you already inspected. Cancellation requires [operator authority](../API.md#security-model).

| Endpoint | Behavior |
|---|---|
| `POST /api/media/collections/:id/primary/cancel` | Request cancellation after the current file settles. Pass `{ runId }` from `GET /api/media/collections/:id/primary` to target a specific run. Returns 202 with the run ID, or 404 when there is no matching active run. Completed transfers and releases are kept. |
| `GET /api/music-video/:id/research` | Lists active shot and cameo research in `{ runs }`, with a `runId`, target ID and status (`running`, `cancelling` or `saving`). |
| `POST /api/music-video/:id/research/cancel` | Pass `{ runId }` to cancel the matching project run, or omit it when exactly one run is active. Returns 202 when requested, 404 without a matching run, or 409 when a run must be selected or filing has started. The `music-video:research-seed` event reports `canceled` when research stops. Photos already imported remain in the gallery. |
| `GET /api/decks/:id/generate-prompts/status` | Returns `{ run }` with the active `runId` and status (`running` or `cancelling`), or `{ run: null }` when idle. |
| `POST /api/decks/:id/generate-prompts/cancel` | Returns 202 for a cancellation request. Pass `{ runId }` to target a specific run. Prompts already written remain on the deck. |

## GPU quiet hours

In **System Resources → Overview → Media capacity**, reserve the local GPU through a chosen time or set a repeating window. Recurring windows use the rendering machine's timezone. Select the days on which a window starts. An overnight window keeps its start day's selection after midnight.

New local GPU jobs, including jobs already accepted from peers, wait in the media queue. Running jobs finish normally. **Resume now** ends the manual reservation and skips the recurring window currently in effect. **Allow this job** in the Render Queue grants a single queued render an exception while keeping GPU jobs serialized. The reservation governs PortOS media queue renders. Local LLM daemons and benchmarks are outside that queue.

The operator API is `GET/PUT /api/system/gpu-quiet-hours` and `POST /api/system/gpu-quiet-hours/reserve` or `/resume`. Use `POST /api/media-jobs/:id/bypass-gpu-quiet-hours` for a queued render. Peers see current availability and the expected eligible time through the federated media status endpoint. The scheduling settings stay on the host.

## Waiting for the local accelerator

Image-to-3D, local-model assessments, the agent benchmark, coding trials and HTML Pages benches take the machine-wide accelerator claim outside the media queue. While one of them holds it, queued local GPU jobs stay queued. The Render Queue shows the reason, for example "Waiting for image-to-3D generation to finish". Cloud and peer jobs keep running. A release in this server starts the next job at once. A claim held by another process, such as a worktree server or a CLI, is checked again every 30 seconds. If another workload takes the accelerator just as a job starts, that job goes back to the front of the queue instead of failing. Its staged uploads are kept.
