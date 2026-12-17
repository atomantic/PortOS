# Media operation status and cancellation

Use the active run ID when canceling a run you already inspected. Cancellation requires [operator authority](../API.md#security-model).

- **Media collection primary transfer.** Cancel takes effect after the current file settles. Completed transfers and releases are kept.
- **Music Video research.** Cancel a running shot or cameo research run. It cannot be canceled once filing has started, and photos already imported remain in the gallery.
- **Deck prompt generation.** Cancel keeps the prompts already written.

The endpoints are in the [media operation contract](../internal/MEDIA_OPERATION_CONTRACT.md).

## GPU quiet hours

In **System Resources → Overview → Media capacity**, reserve the local GPU through a chosen time or set a repeating window. Recurring windows use the rendering machine's timezone. Select the days on which a window starts. An overnight window keeps its start day's selection after midnight.

New local GPU jobs, including jobs already accepted from peers, wait in the media queue. Running jobs finish normally. **Resume now** ends the manual reservation and skips the recurring window currently in effect. **Allow this job** in the Render Queue grants a single queued render an exception while keeping GPU jobs serialized. The reservation governs PortOS media queue renders. Local LLM daemons and benchmarks are outside that queue.

Peers see current availability and the expected eligible time. The scheduling settings stay on the host.

## Waiting for the local accelerator

Image-to-3D, local-model assessments, the agent benchmark, coding trials and HTML Pages benches take the machine-wide accelerator claim outside the media queue. While one of them holds it, queued local GPU jobs stay queued. The Render Queue shows the reason, for example "Waiting for image-to-3D generation to finish". Cloud and peer jobs keep running. A release in this server starts the next job at once. A claim held by another process, such as a worktree server or a CLI, is checked again every 30 seconds. If another workload takes the accelerator just as a job starts, that job goes back to the front of the queue instead of failing. Its staged uploads are kept.
