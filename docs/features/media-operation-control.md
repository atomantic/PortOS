# Media operation status and cancellation

Use the active run ID when canceling a run you already inspected. Cancellation requires [operator authority](../API.md#security-model).

- **Media collection primary transfer.** Cancel takes effect after the current file settles. Completed transfers and releases are kept.
- **Music Video research.** Cancel a running shot or cameo research run. It cannot be canceled once filing has started, and photos already imported remain in the gallery.
- **Deck prompt generation.** Cancel keeps the prompts already written.

The endpoints are in the [media operation contract](../internal/MEDIA_OPERATION_CONTRACT.md).

## Reordering the Render Queue

**Run next** on a queued Render Queue row, on a queued clip in a Music Video shot's status line, or on a waiting still or clip in Film's Shots panel, moves that render to the front of its own lane, behind whatever is running. It starts nothing early: lane limits, holds, schedules and GPU quiet hours still apply, so a held lane stays held and the moved render is first when the hold lifts. Every open page shows the new order without a reload. A render that continues from the previous shot is part of an ordered sequence and is refused with the reason. **Run now** keeps its meaning for cloud image renders. The endpoint is `POST /api/media-jobs/:id/run-next`.

## GPU quiet hours

In **System Resources → Overview → Media capacity**, reserve the local GPU through a chosen time or set a repeating window. Recurring windows use the rendering machine's timezone. Select the days on which a window starts. An overnight window keeps its start day's selection after midnight.

New local GPU jobs, including jobs already accepted from peers, wait in the media queue. Running jobs finish normally. **Resume now** ends the manual reservation and skips the recurring window currently in effect. **Allow this job** in the Render Queue grants a single queued render an exception while keeping GPU jobs serialized. The reservation governs PortOS media queue renders. Local LLM daemons and benchmarks are outside that queue.

Peers see current availability and the expected eligible time. The scheduling settings stay on the host.

## Waiting for the local accelerator

Image-to-3D, local-model assessments, the agent benchmark, coding trials and HTML Pages benches take the machine-wide accelerator claim outside the media queue. While one of them holds it, queued local GPU jobs stay queued. The Render Queue shows the reason, for example "Waiting for image-to-3D generation to finish". Cloud and peer jobs keep running. A release in this server starts the next job at once. A claim held by another process, such as a worktree server or a CLI, is checked again every 30 seconds. If another workload takes the accelerator just as a job starts, that job goes back to the front of the queue instead of failing. Its staged uploads are kept.

3D builds wait too. Builds started together run one at a time, in the order they were started, and a build also waits while another kind of job holds the accelerator. Create > 3D, the model's page and the dashboard show what a waiting build waits for in place of a percent. Stop and Delete work while it waits. A restart treats a waiting build like a running one.

## Busy hosted providers

A hosted render can fail because its provider is busy for a moment: a rate limit (429), a 500, 502, 503 or 504, `resource_exhausted`, or a CLI session or connection that timed out. When the provider rendered nothing, the job goes back to the front of its provider's lane instead of failing. The Render Queue shows "Provider busy: retry 1 of 4 at 9:41 PM PST". The jobs queued behind it on that lane wait as well, and other lanes keep running.

A job is resent this way for the Codex, Grok and Antigravity lanes when the run produced no image or clip, and for fal.ai, Runway, Higgsfield, Vivix and Google when they refused the submit with a 429. The waits are 1, 2, 4 and 8 minutes. After the fourth retry the job fails with an error that says how many retries it used. A wait and its attempt count survive a restart. Cancel a waiting job like any queued job.

A hosted provider lane that fails three times the same way is held, and its queued jobs wait for **Resume**. The hold and its **Resume** show on every Render Queue whose kind they cover, including the Image Gen queue. The Music Video board's Renders strip shows "Held: <cause>" with **Resume** for each hold its renders wait on, and "Provider busy: next try at 2:05 PM" while a render waits for a busy provider's retry. Both update from the queue's change event, so a resume or a restart of the render clears them without a reload.

Some failures still fail at once: a content refusal, a missing output file, a validation error, or an exhausted quota that states its reset time. An exhausted quota holds the provider's queued jobs until that time instead. A fal.ai, Runway, Higgsfield, Vivix or Google submit whose answer was lost or was a 5xx is never resent, because it may already be billed. A 5xx still narrows that lane for a minute, as a 429 does. A clip whose staged upload was already removed, a multi-part clip and a peer render fail as before.

Once a provider accepted a render, PortOS waits out a lost connection until the render deadline, and does not count the time the computer slept. When it gives up, or cannot save a finished result, the error names the request to look for in the provider's account. A Creative Director video production then pauses and asks before it pays for that clip again.

A fal.ai, Runway, Higgsfield, Google or Vivix video that the provider accepted goes on after a PortOS restart: PortOS saves the request with the job, then waits for it, downloads the clip and sends no second request. A fal.ai upscale and a fal.ai object removal do the same, and an object removal keeps its painted mask until the job completes, is canceled, or fails for good. A Topaz upscale has its own recovery. If PortOS could not learn how the render ended, for example because the API key was refused, the job fails but keeps the request. **Retry** on it then checks the same render again without a new charge; an edited retry asks for a new render. If the provider no longer has the request, or Retry finds that it has deleted the finished file, the error says so, and the next Retry renders again at the normal price. A render that a Creative Director scene or plan step waits for goes back to it when Retry collects it or renders it again. **Retry failed** on the Music Video and Film boards collects such a render before it pays for a new one of the same shot, and so do the boards' clip batches, whose confirmation leaves it out of the price; **Check again** on the shot, or on a held Creative Director scene, does it for one clip. **Resume Batch Production** and a new batch do the same for a FableLoom scene whose prompt, start image and provider are unchanged. **Resume** of a Music Video production run also does, unless the shot changed or its video route was replaced. So does **Resume** of a section revision or an auto-review of the board, and a second try of a commission's clip on the same renderer. The **Retry failed** button of both boards shows the list price of the renders that it sends again, or that the price is unknown; a render that it only collects is not counted. An unattended run also checks by itself, at most twice for each shot; it stops for you when a render may be billed and can no longer be collected. A hosted image, a Reactor or a Gemini render still fails at a restart.
