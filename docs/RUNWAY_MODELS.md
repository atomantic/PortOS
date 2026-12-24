# Runway model options

PortOS uses Runway's public [OpenAPI document](https://docs.dev.runwayml.com/openapi.json)
(API version `2024-11-06`) and [model guide](https://docs.dev.runwayml.com/guides/models/).
The documented API has no model-list/discovery endpoint. In particular, `/v1/models`
is not used. The public schema describes advertised capabilities, not an account's
entitlements or remaining credits. Catalog refresh makes no generation request and
needs no API key.

The bundled capability snapshot was verified on 2026-10-22. It offers 19 image
models and 24 image-to-video models; 23 of the video models also accept text alone.
Video edit adds Aleph 2 and Character performance adds Act-Two, for 26 distinct
video models across these workflows.

Selectors filter by the active operation. Gen-4 Image Turbo requires a reference;
Gen-4 Turbo video requires a start frame. The builder validates each model's prompt,
reference and seed constraints and emits supported parameters only. Models accepting
native negative prompts use that field; other video models receive a visible Avoid
addition. Native provider audio is disabled where the API exposes that control.

Image settings retain existing Gen-4 720p/1080p choices. Other models offer automatic
canvas selection that preserves requested aspect ratio, plus their exact documented
canvas dimensions. Video sizes and lengths depend on both model and operation:
WAN keyframe requests use auto ratios, text requests use explicit canvases, and
models such as MiniMax accept a separate resolution field. Optional advanced API
controls keep provider defaults. A quote uses [Runway's list price](https://docs.dev.runwayml.com/guides/pricing/)
for the output and any per-image charge. PortOS sends `audio: false`, so a model that
charges more for audio is quoted at its silent rate. A model with no listed price
shows as unknown, not zero.

## Veo inclusion decision (2026-10-22)

The earlier Runway integration ([#12344](https://github.com/atomantic/PortOS/pull/12344))
deliberately excluded Veo as a project choice. This expansion reverses that choice
in response to the newer request to offer all models on Runway's API within the
supported workflows. `veo3.1` and `veo3.1_fast` are therefore intentionally included;
Gen-4.5 remains the default. The earlier catalog and PR record no safety or
contractual basis for the exclusion. Inclusion does not assert account entitlement,
waive provider terms, or enable generation without the normal submission flow.

## Cache and refresh

All form instances share a five-minute browser cache, including concurrent loads.
The server shares one 24-hour catalog cache across images and videos and persists
it atomically in `.cache/runway-model-catalog.json`. This is disposable public
metadata, not an application record; it contains no credentials or personal data,
is not federated, and needs no database migration. A hash of the shipped capability
snapshot invalidates older disk caches on upgrade. Changing credentials does not
invalidate public model metadata, and no key is sent to the documentation source.

The Refresh models button bypasses freshness on both layers and updates open
subscribers. Concurrent source refreshes coalesce. A source failure preserves the
last good catalog, or uses the bundled snapshot on a cold start, marks it stale,
and backs off automatic source retries for five minutes. A valid empty model list
stays empty. A malformed document or unsupported API version cannot overwrite the
last good catalog. Corrupt or incompatible disk caches are discarded.

Refresh can remove retired options. Known models with changed consumed request
constraints and newly advertised model IDs are listed as requiring a PortOS
capability update; refresh does not guess new payload semantics. Update
`server/lib/runwayCatalogSnapshot.js`, its shared image/video projections and tests
after checking the official schema. A refreshed removal also refuses submission
before a paid POST. Generation does not perform a separate discovery lookup.

## Workflow limits

Video Gen's Runway lane offers **Video edit** (`aleph2`) and **Character performance**
(`act_two`) alongside Text and Image. Aleph takes a 2–30 second source video at up
to 30 FPS, an optional prompt (1000 characters including the negative prompt), an
optional guidance image at the start, and optional expand aspect ratio. It uses
the default MP4 delivery and preserves source resolution up to 1080p. Act-Two takes
a 3–30 second performance clip plus one character image or video, body-control and
expression-intensity controls, and an optional supported canvas. It follows the
performance rather than a text prompt. Video durations and streams are probed
before upload; invalid or unreadable inputs fail before generation.

Uploads are staged durably using the normal queue ownership/cleanup rules. The
worker creates [ephemeral Runway uploads](https://docs.dev.runwayml.com/assets/uploads/)
at dispatch time, propagates cancellation through registration and storage POST,
and submits only after every upload succeeds. Video files must be 512 bytes–200 MB.
Only local input paths are queued; 24-hour upload URIs are never persisted as retry
inputs, and replay creates fresh uploads. Storage POSTs receive signed upload fields,
not the Runway API key. Local owned inputs are cleaned on success/failure/cancel;
Runway's remote uploads expire automatically. Reloaded forms require video files to
be selected again before a new submission.

Reference images come from a Music Video shot's clip references or the Video Gen form's
picker. Seedance, MiniMax H3 and WAN 3.0 send them as unpositioned `promptImage` entries
with the start frame first. Runway cannot mix those with `first`/`last` keyframes, so
with references the start frame guides the clip rather than pinning its opening, and an
end frame cannot be used. A render with no references still pins its start frame. Kling
O3 and Kling 4.0 take a separate `references` field, so their frames stay pinned and
count toward the model's image limit.

Specialized models stay out of text/image-only Music Video and Creative Director
selectors. Other models' advanced video-reference controls, multiple timed Aleph
keyframes, non-MP4 delivery, upscaling, HDR and avatars remain outside these forms.
This integration does not claim to expose every Runway API operation.

Tests use public schema excerpts and mocked transport, including refresh, cache
restart/expiry, source failures and capability-specific request bodies. No paid
Runway generation is needed for validation.

## Runway Creative workspace credits

**Media Gen → Video**, with the **Runway** backend selected (`/media/video?backend=runway`), uses [Runway Creative MCP](https://help.runwayml.com/hc/en-us/articles/51931843164691-Connecting-to-Runway-MCP),
not the developer API above. Connect on the PortOS host over loopback or from an
authenticated PortOS session over HTTPS. Your browser returns to this instance
after consent. No public callback, API key or developer credit purchase is needed.
Disconnect removes the local credential; revoke the PortOS connection in Runway
if you want to revoke it remotely as well.

### Credits used

PortOS asks Runway to quote each generation right before it is sent and keeps
that quote on this machine. A generation Runway refuses or fails counts as
**Refunded** (0 credits). One Runway did not quote counts as unpriced, not free.
A submit whose answer was lost counts as **Unconfirmed**, outside the total.

- **Media Gen → Video** with the **Runway** backend selected shows the total and recent generations. **Retrieve** on
  a row puts a paid task this browser does not list back on the page, to check
  and save. Use it when the page closed or the connection dropped before
  Runway's answer arrived. It never submits again.
- **Media History** shows **Runway credits** on an imported image or clip.
- A Music Video's **Spend** panel and a Film's **Spent** total list the credits
  apart from USD. A Film's own Runway submissions always count for that film.
  Any other result counts in each project that uses the saved file.

These are quotes, not charges: Runway's billing page is the source of truth.
Generations sent before this tracking are not included.

Check the connection to load the workspace's current Runway Creative model
catalog. PortOS offers compatible images, videos,
and Seed Audio models that are available to the connected workspace. Seedream variants can
appear when the catalog reports access. PortOS verifies the model's operation and
settings again before submitting. If Runway returns stale or unknown availability,
refresh models to check access again.

`POST /api/video-gen/runway-creative/models` returns `models.image` and
`models.video` and `models.audio` for the picker, plus `catalog.status` and validated
`catalog.entries` with modality, tool, operations, inputs, availability and
`canSubmit`. A failed catalog request returns an error. Each submission starts one job,
always in Credits Mode, even if the web app offers Unlimited Mode. PortOS does
not try a second provider or retry an ambiguous generation. Use **Check status**
and **Save to Media History** to import a completed task. Refreshing status or
re-importing a finished task does not submit another generation. Jobs are owned
by Runway; this surface does not cancel a remote render or affect an existing
Runway Dev configuration.

**Save to Media History** keeps the task prompt with the video or image. If
Runway omits the text, the pending task in this browser tab supplies the
original submission, even after a reload or an edit to the next prompt.
API clients can supply that same optional `prompt` alongside `id` and `kind`
when posting to `/api/video-gen/runway-creative/import`. If neither source
provides it, the importer still looks for prompt metadata in the media file.

For **Image**, PortOS reads each model's still controls from the live
`generate_image` schema and the model detail. **Aspect ratio** lists only the
ratios both advertise, such as 16:9. **Model default** sends no ratio, and
Runway then frames the still itself. **Gallery references** let you add an ordered list of
local PNG, JPEG or WebP stills, such as a previz capture or a cast sheet, up to
the model's advertised count and 16 MiB each. PortOS checks each file's type, size and count,
and the model's current support, before the paid call. It then uploads each still to
your Runway workspace under a generic name and sends only Runway's asset handles.
Local paths, credentials and signed URLs never enter the prompt or saved
metadata. A model with no advertised ratio or reference input says so and
generates from the prompt alone. In `/models`, an image entry carries `ratios`
and `references` (`min`, `max`, `mimeTypes`) only when it supports them.
**Save to Media History** records the model, ratio and reference filenames
with the still, and shows the saved pixel size so you can check the framing.

For **Video**, a request with only a model and prompt stays a five-second 16:9 text
take. The shot settings come from the live `generate_video` schema and model detail,
and each appears only when both advertise it: **Aspect ratio**, **Resolution**,
**Duration** (the lengths valid for the chosen resolution), **Generate audio**, and
a gallery **Start frame** and optional **End frame**. A start frame needs a model
with image input and a `startFrame` tool field; an end frame also needs the model
to advertise `endFrame` (WAN 3.0 Prime does, Gen-4.5 does not). Frames use the same
local PNG, JPEG or WebP checks and generic-name Creative upload as image references,
and only provider asset handles (including the HTTPS CloudFront asset URLs some image
uploads return from `complete_upload`) reach `generate_video`. Image-to-video uses the
model's explicit ratio list, not its text-to-video one. PortOS rejects invalid
durations, resolutions, ratios, missing stills and an end frame on a start-only model before
any upload or paid call. **Preview exact request** (`POST /preview`) runs those checks
and shows the prompt as sent, the settings and the frame filenames without generating.
PortOS shows no credit estimate; the workspace bills the generation. **Save to Media
History** records the model, ratio, duration, resolution, audio flag and frame filenames
(`sourceImageFile`, `lastImageFile`) with the clip, so a Film take keeps its source
stills in the gallery. The pending task keeps its ID, so a failed import is retried
without generating again. In `/models`, a video entry carries `ratios`, `durations`,
`resolutions` (`value`, `durations`), `frames` (`end`, `ratios`, `mimeTypes`) and `audio`
only when supported.

Choose **Audio (voice or soundtrack)** to send a script or sound direction to
Seed Audio 1.0 or 1.5. If Runway advertises the compatible video reference
tools, 1.5 can make a sound bed from a finished Runway video task or from an
MP4 you explicitly upload (128 MiB maximum). PortOS checks the reference is
within the advertised 4–360 second range before generating. Split longer cuts
into scenes. Leave the reference blank for a standalone take; there is no
preset voice picker for these models.

**Film audio passes.** Film's *Generate audio for shot range* also offers the dedicated
Creative `generate_sound_effect` and `generate_music` tools when the live catalog and
schemas advertise them. Sound effects can sync to a silent shot-range reference
(`preserveSpeech: false`, WAV when offered; only if the tool declares the speech toggle) or
run text-only. Instrumental score is text-only: PortOS requests whole seconds that cover
the range and trims playback to the cut, and never stages video for it. A request names its
tool and never falls back to another tool or the Dev API. Text-only cues are flagged stale
only if their anchor shots disappear, never for picture edits. The preview shows the model,
exact prompt, requested seconds and Runway's estimate, or states that no estimate exists.

**Check status** exposes separately downloadable audio outputs only when
Runway returns them separately. Save each one to **Music Tracks** to play it
or select it in the DAW or Film soundtrack picker. PortOS verifies the audio
locally and saves the selected model and submitted text. A mixed output stays
mixed; PortOS does not split stems, silently change providers, or restart a job.
