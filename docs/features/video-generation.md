# Video generation and post-processing

## Local text-to-video canvas

For a direct, single-chunk local text-to-video render, `POST /api/video-gen/prompt-preview`
returns the same `canvas` object as `POST /api/video-gen` and
`GET /api/media-jobs/:id`. Preview also returns the prompt record and leaves the
queue untouched.

```json
{
  "requested": { "width": 768, "height": 432 },
  "effective": { "width": 768, "height": 384 },
  "adjustmentReason": "resolution-grid"
}
```

Omitted dimensions use the model's defaults. The selected model's resolution
step takes precedence over the 64-pixel fallback. Each dimension rounds down to
that grid. `adjustmentReason` is omitted when the two canvases match. The job's
`params.width` and `params.height` retain the submitted values. Older jobs and
hosted, peer, conditioned, and chained renders may omit `canvas`.

## Grok image and video jobs

When you start a Grok image or video render from Media Gen or the shot editor,
PortOS uses your signed-in Grok Build CLI in a per-job workspace. The coding
runner can run shell commands and edit local files to deliver the result, so
only submit prompts and references you trust. This is not a filesystem sandbox.
Every Grok render this PortOS queues runs this way: yours, an agent's, a Film or
Music Video batch, and a schedule. Another PortOS machine cannot submit one. The
background provider rules do not enable it for text work.

The job uses the Grok plan, not an xAI API key from the PortOS process. PortOS
checks that the workspace does not load custom hooks, plugins, MCP servers, or
language servers. There is no automatic fallback from the restricted runner to
coding access, and your interactive Grok sessions are unchanged.

The one exception is a Mind research draft, whose text can come from other people's
posts. If one reaches Grok it runs restricted.
It offers only the media tools and may read only the job's staged input images,
the first frame it saves for a storyboard clip, and images it generated in the
same session. A 1.x CLI asks for approval before its image-edit and
image-to-video tools run, which a restricted render cannot give, so PortOS
refuses such a render before submitting it (`GROK_MEDIA_TOOL_APPROVAL_UNAVAILABLE`).
Use the unified Grok Build 2 CLI for those renders.

## Local model downloads

Video Gen model downloads continue on the server when you leave the page. Reopen Video Gen to follow an active download or cancel it. A pinned pack is available once its listed files match the sizes published for that revision. A partial pack shows the missing-file count. **Resume download** fetches the remaining files, and **Repair model** replaces damaged files as well. Local renders require the pinned pack before they enter the queue.

## Warm render batches

In Video Gen, **Advanced → Renders in batch** selects 1–20 independent clips with the same inputs. Leave Seed blank for independent random values or enter a starting seed for consecutive unsigned 32-bit values. The request is rejected if the sequence overflows. A batch occupies one local queue slot and retains completed clips on failure or cancellation. History records the actual seed, `batchId`, `batchIndex` and `batchSize`.

MiniMax H3 MLX reuses the loaded pipeline, adapters and in-memory prompt embeddings in one Python process. Batches are unavailable for other runtimes, cloud providers, federation, chained chunks and scene-delivery jobs. Batch timings are excluded from single-render ETA samples.

## Speed profiles

The Quality profile uses the ordinary sampler. A faster profile is offered only for validated model pins and modes. Sampler precedence is the model's locked schedule, an applicable speed profile, explicit steps and guidance, then model defaults. An unsupported, locked or mismatched request falls back to the model sampler with a reason. A chained clip applies the profile only if every chunk's mode supports it. The UI applies the same mode gate.

`server/lib/video/videoSpeedProfiles.js` owns the model pin, mode compatibility and schedule. `server/lib/video/videoGenValidation.js` owns the request field `speedProfileId`. The runner's `SPEEDPROFILE:` result reports actual steps, guidance, TeaCache and adapter use, including degraded levers. Use those recorded results to assess speed. ETA samples are scoped by model and profile, so an unmeasured profile may have no estimate. Validate any new profile at its shipped repo/revision and pipeline modes before advertising it.

## Video text encoders

Video conditioning depends on the pinned model's encoder architecture and weight layout. Keep default conditioning unless a registered compatible alternative fits the workload. H3 uses Qwen3-VL-32B-compatible substitutes and supports dual-encoder memory strategies through its MLX runner. PortOS assembles an encoder shim around the pinned assets, keeping tokenizer, processor and model configuration compatible. Its runners do not patch source checkouts on disk. Resolve the exact registry checkpoint, validate dimensions and quantization, and require strict weight loading before a render.

LTX-2.3 uses a separate Gemma model. LTX-2.5 uses the embedded Gemma 4 12B tower by default. On the native upstream runtime, the Video Gen text encoder picker offers two optional, explicitly experimental Gemma 4 affine-quantized substitutes (4-bit and Heretic 8-bit). Both strictly loaded and rendered a neutral 512×320, 33-frame audiovisual clip on an M5 Max; previous comparisons did not establish improved prompt adherence or quality. Their pinned tokenizer and quantization are preserved, while the stock LTX connector and projection remain unchanged. The MXFP8 candidate remains unavailable until independently validated. Do not infer cross-model compatibility from checkpoint branding or use partial weights to bypass a strict-load failure.

## LTX-2.5 MLX runtime and weights

On Apple Silicon, **LTX-2.5 MLX Q8** (`ltx25_mlx_q8`) renders through upstream [dgrauet/ltx-2-mlx](https://github.com/dgrauet/ltx-2-mlx) at a reviewed revision, with the same author's [dgrauet/ltx-2.5-mlx-q8](https://huggingface.co/dgrauet/ltx-2.5-mlx-q8) weights, both pinned in the registry. Until #20707 it used MrMoferFRAN's one-day fork of ltx-2-mlx 0.14.15 and the `MrMofer/ltx-2.5-mlx-q8` community quantization. Clips from that stack crackled and drifted within seconds. Upstream has since fixed three defects that can cause this kind of noise: attention masks added as raw 0/1 values instead of a log-space bias (#252), guidance rescale estimated over conditioned tokens (#249) and the wrong stage-2 spatial upsampler (#244).

The model ID is unchanged, so projects and history keep working. After the update, Video Gen reports the LTX-2.5 MLX runtime as needing **Repair**, which points the checkout at upstream and installs the pinned revision. It also offers the new ~75 GB pack for download. The pack is gated: accept the LTX-2 community license on its Hugging Face page and save a Hugging Face token first. The old 68 GB pack is not removed automatically. It is no longer used, so you can delete it from the Hugging Face cache. The upstream runtime cannot read its `text_encoder/` layout, and a row pointed at it is refused before any weights load. A row you added yourself keeps the repo and revision you set.

Steps, guidance and the pipeline chosen for each mode are unchanged. The upstream runtime refuses TeaCache on LTX-2.5 packs because its coefficients are calibrated for LTX-2.3. The **Fast** profile therefore runs the 8+3-step schedule at CFG 1.0 without TeaCache, and the runner drops TeaCache from any older request and reports it as a degraded lever. Upstream recommends its two-stage pipeline for production but still supports one-stage dev on 2.5 packs. Upstream 0.18 removed the dedicated keyframe pipeline, so first/last-frame renders now use the two-stage pipeline with every keyframe bound as a guide. An unset stage-1 step count is now 30 instead of 20. Verified on Apple silicon (M5 Max) after the switch, using one 1024×576 start frame, one prompt and one seed:

| Configuration | Result |
| --- | --- |
| Image-to-video, default two-stage, 30 steps, 41 frames | Clean |
| Image-to-video, default two-stage, 30 steps, 121 frames | Subject holds for 5 s; no streak or wire noise in the last frame |
| Audio-to-video on a 5 s music bed, 30 steps, 129 frames | Subject holds, motion follows the prompt; clean |
| **Fast** (8+3 distilled steps), 121 frames | Ghosted double images during motion |

Under the old fork, 41-frame renders from the same start frame drifted into other objects within about a second. The default stays the two-stage 30-step pipeline for image- and audio-to-video, including Music Video clips. Keep **Fast** for drafts.

## LTX remix modes

The Control, Colorize and Ingredients modes run on the `ltx2` runtime, which the shipped catalog covers only with LTX-2.3. PortOS no longer offers those weights as a new download, so Video Gen lists these modes only when an `ltx2` model is installed: LTX-2.3 weights already on disk, or a model you added. LTX 2.5 References is unaffected.

## LTX audio-to-video LoRA stages

On a supported local LTX MLX audio-to-video runtime, select a user LoRA and set separate **Motion** and **Detail refinement** multipliers between 0 and 1. The default `[1, 1]` keeps each adapter's selected strength. **Motion-friendly** `[0, 1]` suppresses user adapters for motion generation and restores their strength for refinement.

History and retries preserve the selection. For the API, send `a2vLoraStageStrengths: [motion, detail]` as JSON in multipart requests. Non-default multipliers require a selected user LoRA and a validated local runtime. Reset them before rendering on CUDA, hosted, or peer backends. The effect on lip sync and likeness remains unverified in a fixed-seed character comparison.

## Video upscale

Use **Upscale** on a gallery clip. The read-only plan probes the source, runtime and weights before submission. Every result becomes a separate item with measured output geometry, duration and method provenance. Failure and cancellation preserve the source and remove partial local output.

| Method | Output | Requirements |
| --- | --- | --- |
| Lanczos | Deterministic 2× scale, returned inline | ffmpeg. Default for callers that omit the method. |
| LTX | Detail-synthesizing 2× render, queued as `video-upscale` | LTX-2.5 runtime, validated base model and the gated Pixel Spatial Upscaler IC-LoRA already in cache. Local only. |
| Real-ESRGAN | Frame-by-frame 2× enhancement on the local GPU, queued as `video-upscale` | The opt-in Real-ESRGAN runtime, installed from the drawer. Local only. |
| fal SeedVR2 | Paid cloud diffusion upscale to a target resolution | fal API key. |
| Topaz | Optional paid cloud upscale of a music video's current final render | Topaz API key and explicit start after a quote. |

For LTX, use `ltx25` on Apple Silicon and `ltx25_cuda` on supported Windows/Linux NVIDIA hosts. The runtime, compatible hardware, cached base pack and cached adapter are independently checked. The CUDA base declares a 64 GB system-memory floor. Use the [runtime locks](../internal/RUNTIME_LOCKS.md#ltx-25-cuda) and the runtime setup UI, then accept the gated adapter's Hugging Face license and configure a token before downloading it. Dispatch uses the runtime's pinned base and adapter, with no generic model override. The shared recipe pads to the model grid and restores the intended output geometry. Treat the result as synthesized detail.

Real-ESRGAN runs the official `realesrgan-ncnn-vulkan` v0.2.5.0 release (Vulkan, MoltenVK on macOS) on macOS, x86-64 Windows and x86-64 Linux. The plan reports the install target, readiness and output size without downloading or running anything. **Install Real-ESRGAN** in the drawer or the Music Video upgrade panel is the only download: it fetches the platform archive, checks its pinned SHA-256, unpacks the binary and weights to `~/.portos/realesrgan-ncnn-vulkan/`, and runs every selectable weight on a test frame. Readiness requires the resulting receipt, so a host without a usable Vulkan device fails at install rather than in a job. Pick **General footage** (`realesrgan-x4plus`, a fixed-4× network resampled to 2×) or **Animation** (`realesr-animevideov3` at its native 2×). The job decodes every frame, enhances them in batches, re-encodes at the source frame rate, and keeps the source frame count and audio track.

Music Video settings include a preferred shot workflow. Choose **Grok video** for cutaway drafts, then open **Upscale** on a shot's Clip tab after reviewing its motion. New projects default to fal.ai SeedVR2 at 1080p when a fal.ai key is configured, with Lanczos as the local default. SeedVR2 uses the selected target resolution, Lanczos, local LTX and Real-ESRGAN use 2× scaling, and Topaz Labs outputs 1080p through its credit quote flow. **Upgrade drafts to final** estimates SeedVR2 spend and checks local upscaler readiness for the approved clips before submission. Completed upscales add a final take and replace the source if it is still selected.

Topaz can estimate a padded 1920×1080 output without uploading the source or reserving credits. Explicit submission uses the returned one-use quote and uploads a prepared, padded copy without cropping. The queued request retains its provider identity across restarts. If local cancellation or monitoring fails, check the remote job's recorded status before starting another. The result is separate from the project master and keeps the original audio. The upscale router lives in `server/routes/videoGenUpscale.js`. See [media operation controls](media-operation-control.md) for cancellation and [API Explorer](../API.md) for current operations.

## MiniMax H3 speed profiles

**Quality** uses the stock sampler. To try an experimental profile, install
or repair the pinned runtime, cache the eligible base model and explicitly
download the profile adapter in Video Gen. PortOS verifies the adapter before
admission. A selection or render does not start a download. The runtime's
code dependencies are separate from weights.

LightX2V has separate CUDA and MLX INT8 contracts. The MLX profile supports
single text or first-image clips at 1344×768. Pika H3 Flex on the supported
MLX INT8 row also offers 640×384 and 1024×576. Ineligible models, canvases,
conditioning and continuation modes are refused. Compare actual paired
renders on the same hardware and settings before judging speed, fidelity
or soundtrack quality. See the [CUDA runtime setup](../internal/RUNTIME_LOCKS.md#windows-and-linux-cuda).
