/**
 * `checkHiggsfieldNewModels` (Higgsfield families the picker lacks), Image-gen local backend extras.
 *
 * Bounded image/mixed gallery pages, global facets and collection summaries, exact-reference
 * `getGalleryImages`, one image's original-vs-cleaned variant set via `listImageVariants`, plus
 * models, LoRAs, cancel and delete.
 */

import { rawFetch, uploadBody, request, API_BASE, openStreamResponse, readStreamFrames } from './apiCore.js';
import { saveCredential } from './apiSystem.js';
import { fetchByIds, normalizeIds } from './apiBatch.js';
import { filterHardwareCompatibleModels } from '../lib/systemCapabilities.js';

// Image Generation
// `mode` is an explicit override, not the saved one, so a surface that is not
// in local mode can still ask "what would a local render of X do?" — which is
// what the runtime status card asks. `options` lets a background probe pass
// `{ silent, signal }`; a foreground check omits them and keeps the toast.
export const getImageGenStatus = (mode, modelId, options = {}) => {
  const params = new URLSearchParams();
  if (mode) params.set('mode', mode);
  if (modelId) params.set('modelId', modelId);
  const query = params.toString();
  return request(`/image-gen/status${query ? `?${query}` : ''}`, options);
};
export const getImageUpscalePlan = (filename, options = {}) => request(
  `/image-gen/${encodeURIComponent(filename)}/upscale-plan`, options,
);
export const queueImageUpscale = (filename, options = {}) => request(
  `/image-gen/${encodeURIComponent(filename)}/upscale`, { method: 'POST', ...options },
);
export const generateImage = (data, options = {}) => request('/image-gen/generate', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options,
});
// Curated style presets — code-static on the server, so cache the in-flight
// promise and reuse it for the lifetime of the page. Eliminates the repeat
// fetch when the user navigates ImageGen → VideoGen → Writers Room.
let stylePresetsPromise = null;
export const listImageStylePresets = (options = {}) => {
  if (!stylePresetsPromise) {
    stylePresetsPromise = request('/image-gen/style-presets', options).catch((err) => {
      stylePresetsPromise = null;
      throw err;
    });
  }
  return stylePresetsPromise;
};
export const generateAvatar = (data, options = {}) => request('/image-gen/avatar', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options,
});
// Save an uploaded image into the gallery (`/data/images/`) and get back its
// `{ filename, path }`. Use this (not the generic `uploadFile`) when the stored
// URL must sync to peers — the `image` asset path only ships `/data/images/<f>`.
// The server saves a still PNG. Pass `keepAnimation` with a File when adding to the
// library, so an animated GIF is stored as it is; an upload used as a reference or
// shot frame needs the still.
export const uploadGalleryImage = (base64Data, { keepAnimation = false, ...options } = {}) => {
  const body = uploadBody(base64Data);
  if (keepAnimation && body instanceof FormData) body.append('keepAnimation', 'true');
  return request('/image-gen/upload', { method: 'POST', body, ...options });
};

// Image gen — local backend extras (gallery, models, LoRAs, cancel, delete).
export const listImageModels = ({ includeUnavailable = false, ...options } = {}) =>
  request('/image-gen/models', options)
    .then((models) => filterHardwareCompatibleModels(models, { includeUnavailable }));
export const listAgyImageModels = (options) => request('/image-gen/agy/models', options);
// Per-model download status: `[{ id, repo, cached, sizeBytes }]`. Drives the
// inline Available/Download badge on the image gen form.
export const getImageModelStatuses = () => request('/image-gen/models/status', { silent: true });
// Force an integrity re-scan of downloaded models. `deep:true` adds the
// per-file sha256 comparison (slower) on top of the cheap structural check the
// status poll already runs. Silent — callers own their own error UI.
export const verifyImageModels = ({ modelId, deep = false } = {}) => request('/image-gen/models/verify', {
  method: 'POST',
  body: JSON.stringify({ ...(modelId ? { modelId } : {}), deep }),
  silent: true,
});
// Delete the corrupt/truncated weight files for a model so the existing
// download path re-fetches clean copies. Returns `{ deleted, repos }`.
export const repairImageModel = (modelId, { deep = false } = {}) => request(`/image-gen/models/${encodeURIComponent(modelId)}/repair`, {
  method: 'POST',
  body: JSON.stringify({ deep }),
  silent: true,
});
export const listImageGalleryPage = ({ limit = 60, offset = 0, q = '', hidden, starred, localOnly, rating, summary, compact, filename, kind, media, collectionId, universeId, entryCategory, entryKind, videoSizeOverBytes, excludeTimelineRenders, use, project, before } = {}, options = {}) => {
  const params = new URLSearchParams({ limit, offset, q });
  for (const [key, value] of Object.entries({ hidden, starred, localOnly, rating, summary, compact, filename, kind, media, collectionId, universeId, entryCategory, entryKind, videoSizeOverBytes, excludeTimelineRenders, use, project, before })) {
    if (value !== undefined) params.set(key, value);
  }
  return request(`/image-gen/gallery?${params}`, options);
};
export const listMediaGalleryPage = (filters = {}, options = {}) => listImageGalleryPage({ ...filters, media: true, kind: filters.kind || 'all' }, options);
export const listGalleryCollectionSummaries = (options = {}) => request('/image-gen/gallery/collections', options);
export const listImageGalleryFacets = (options = {}) => request('/image-gen/gallery/facets', options);
export const getGalleryImages = async (filenames, options = {}) => {
  const unique = [...new Set(filenames.filter(Boolean))];
  const items = [];
  for (let offset = 0; offset < unique.length; offset += 200) {
    items.push(...await request('/image-gen/gallery/lookup', {
      ...options, method: 'POST', body: JSON.stringify({ filenames: unique.slice(offset, offset + 200) }),
    }));
  }
  return items;
};
export const getActiveImageJob = (options) => request('/image-gen/active', options);
// cancelImageGen({ all: true }) cancels every queued/running image job.
// cancelImageGen({ jobId }) cancels a specific job. Plain cancelImageGen()
// cancels the most-recent queued/running job (legacy behavior).
export const cancelImageGen = (opts = {}, options = {}) => request('/image-gen/cancel', {
  method: 'POST',
  body: JSON.stringify(opts),
  ...options,
});
// Resolves `{ ok, status }` like deleteVideoHistoryItem (see mediaDeleteOutcome).
// A file records still use is refused with 409 MEDIA_IN_USE (`err.context.usages`)
// unless `force` (the user's Delete anyway).
const forceQuery = (force) => (force ? '?force=1' : '');
export const deleteImage = (filename, { force = false, ...options } = {}) => request(`/image-gen/${encodeURIComponent(filename)}${forceQuery(force)}`, { method: 'DELETE', ...options });
export const cancelImagePendingDelete = (filename, options = {}) => request(`/image-gen/${encodeURIComponent(filename)}/cancel-delete`, { method: 'POST', ...options });
export const setImageHidden = (filename, hidden, options = {}) => request(`/image-gen/${encodeURIComponent(filename)}/visibility`, {
  method: 'POST',
  body: JSON.stringify({ hidden }),
  ...options,
});
export const updateImagePrompt = (filename, prompt, options = {}) => request(`/image-gen/${encodeURIComponent(filename)}/prompt`, {
  method: 'PATCH', body: JSON.stringify({ prompt }), ...options,
});
// Original-vs-cleaned variant set for ONE image: the original record plus every
// copy whose `cleanedFrom` names it. Lets a lightbox host whose item list is a
// projection of its own refs (deck cards, pipeline/music-video scenes) render
// the variant toggle without hydrating that whole list. Returns `{ items }`.
export const listImageVariants = (filename, options = {}) =>
  request(`/image-gen/${encodeURIComponent(filename)}/variants`, { silent: true, ...options });
// Bake a film look (lib/filmLook.js) into a new copy of a gallery image; resolves the variant record.
export const getImageFilmLookSource = (filename, options = {}) => request(`/image-gen/${encodeURIComponent(filename)}/film-look-source`, options);
export const applyImageFilmLook = (filename, look, options = {}) => request(`/image-gen/${encodeURIComponent(filename)}/film-look`, {
  method: 'POST',
  body: JSON.stringify({ look }),
  ...options,
});
export const cleanGalleryImage = (filename, options = {}) => request(`/image-gen/${encodeURIComponent(filename)}/clean`, {
  method: 'POST',
  body: JSON.stringify({}),
  ...options,
});
// Visible-watermark removal — erases the Gemini / Nano-Banana bottom-right ✦
// via a CPU-only localized inpaint. Synchronous (like Clean): returns the new
// `_nowatermark.png` variant directly. `opts` may carry `{ size }` or an
// explicit `{ region: { x, y, w, h } }` for off-spec placements; omit for the
// auto-sized corner box. `silent` so the lightbox owns its own error toast.
export const removeImageWatermark = (filename, { size, region, ...options } = {}) =>
  request(`/image-gen/${encodeURIComponent(filename)}/remove-watermark`, {
    method: 'POST',
    body: JSON.stringify({
      ...(size != null ? { size } : {}),
      ...(region != null ? { region } : {}),
    }),
    silent: true,
    ...options,
  });
// SynthID-defeat regen (issue #912). Enqueues a local-FLUX img2img round-trip
// of a gallery image; returns the queue ack ({ jobId, position, ... }) — the
// finished render lands in the gallery via the normal queue-completion refresh.
// `silent` so the lightbox owns its own error toast (single-layer rule).
// `method: 'light'` runs the CPU-only spatial pass (synchronous — returns the
// new variant directly, not a queue ack), for installs without a FLUX runner.
export const regenerateGalleryImage = (filename, { strength, steps, prompt, method } = {}) =>
  request(`/image-gen/${encodeURIComponent(filename)}/regenerate`, {
    method: 'POST',
    body: JSON.stringify({
      ...(strength != null ? { strength } : {}),
      ...(steps != null ? { steps } : {}),
      ...(prompt != null ? { prompt } : {}),
      ...(method != null ? { method } : {}),
    }),
    silent: true,
  });
// What a regenerate / annotation re-render would send to the model, built by the server's own route code
// (#18642): the typed prompt plus the source image's carried negative prompt. Same body as the regenerate POST.
export const previewRegenerate = (filename, { prompt, annotated } = {}, options = {}) =>
  request(`/image-gen/${encodeURIComponent(filename)}/regenerate/preview`, {
    method: 'POST',
    body: JSON.stringify({
      ...(prompt != null ? { prompt } : {}),
      ...(annotated ? { annotated: true } : {}),
    }),
    ...options,
  });
// Whether the local FLUX regen backend is installed (hardware gate). Also carries
// the strength slider bounds: `{ available, modelId, reason, strengthMin, strengthMax, strengthDefault }`.
// Pass a source `filename` (issue #2036) to get the EXACT model a regen of that
// image would run — the backend picks by the source's own model on multi-model
// installs, so the annotate dialog can disclose the real model before rendering.
export const getRegenAvailability = (filename) =>
  request(`/image-gen/regen/availability${filename ? `?filename=${encodeURIComponent(filename)}` : ''}`, { silent: true });
// Annotation re-render (issue #2036 phase 2). Feeds the saved flattened sketch
// (source image + drawn strokes) back through the local-FLUX img2img regen as the
// init image; returns the queue ack ({ jobId, position, ... }). The annotation
// must already be saved (the flattened PNG sidecar is the init image). `silent`
// so the annotate page owns its own error toast (single-layer rule).
export const rerenderWithAnnotations = (filename, { strength, steps, prompt } = {}) =>
  request(`/image-gen/${encodeURIComponent(filename)}/regenerate`, {
    method: 'POST',
    body: JSON.stringify({
      annotated: true,
      ...(strength != null ? { strength } : {}),
      ...(steps != null ? { steps } : {}),
      ...(prompt != null ? { prompt } : {}),
    }),
    silent: true,
  });

// HuggingFace token (gated local Flux models). Stored in settings.imageGen.hfToken;
// reads fall back to HF_TOKEN env var and then ~/.cache/huggingface/token.
// Silent — callers own their own error UI. `signal` lets a page cancel a stale
// probe on unmount / model switch.
export const getHfTokenStatus = ({ signal } = {}) => request('/image-gen/setup/hf-token-status', { silent: true, signal });
// The Hugging Face token is written through the one credential setter
// (PUT /api/settings/credentials/huggingface, #21638); `ok` / `hfTokenPresent` keep
// the shape the callers read. `configured` stays true when an env / CLI token remains.
const hfTokenResult = (row) => ({ ok: true, hfTokenPresent: !!row.configured, source: row.source });
export const saveHfToken = (token, options) => saveCredential('huggingface', token, options).then(hfTokenResult);
export const clearHfToken = (options) => saveCredential('huggingface', '', options).then(hfTokenResult);

// FLUX.2 setup probe (weights/deps present for the selected model?). Silent so a
// stale poll doesn't toast; `signal` cancels it on model switch / unmount.
export const getFlux2Status = ({ modelId, signal } = {}) =>
  request(`/image-gen/setup/flux2-status${modelId ? `?modelId=${encodeURIComponent(modelId)}` : ''}`, { silent: true, signal });

// External/local image generation with an init or reference image attached —
// multipart because the payload carries File uploads. request() detects the
// FormData body and lets the browser set the multipart boundary itself.
export const generateImageMultipart = (formData, options = {}) => request('/image-gen/generate', {
  method: 'POST',
  body: formData,
  ...options,
});

// What an Image Gen render would send to its model, before it is sent (#11317).
// Same body as /generate, with uploads named by count instead of attached.
export const previewImagePrompt = (body, options = {}) => request('/image-gen/prompt-preview', {
  method: 'POST',
  body: JSON.stringify(body),
  ...options,
});

// Local Python-runtime setup probes (LocalSetupPanel). Return the parsed body
// on 2xx, null on non-401/403 HTTP errors; abort, auth, host-control, and
// network failures propagate so the caller can inspect them.
const swallowNonAuthHttpError = (err) => {
  if (err?.name === 'AbortError' || !err?.status || err.status === 401 || err.status === 403) throw err;
  return null;
};

export const checkImageGenSetup = ({ pythonPath, signal, ...options } = {}) =>
  request(`/image-gen/setup/check?pythonPath=${encodeURIComponent(pythonPath)}`, {
    silent: true,
    signal,
    ...options,
  }).catch(swallowNonAuthHttpError);

export const detectImageGenPython = (options = {}) =>
  request('/image-gen/setup/python', { silent: true, ...options }).catch(swallowNonAuthHttpError);

export const createImageGenVenv = (options = {}) => request('/image-gen/setup/create-venv', {
  method: 'POST',
  body: JSON.stringify({}),
  ...options,
});

// Video gen
// `fresh` drops the server's 30s interpreter-health memo before probing (manual Refresh, install completion).
export const getVideoGenStatus = ({ fresh, ...options } = {}) => request(`/video-gen/status${fresh ? '?fresh=true' : ''}`, options)
  .then((status) => ({
    ...status,
    models: filterHardwareCompatibleModels(status?.models),
  }));
/** Higgsfield video families the picker doesn't offer yet, read from their public catalog. */
export const checkHiggsfieldNewModels = (options = {}) => request('/video-gen/higgsfield-models/unsupported', options);
export const listVideoModels = ({ includeUnavailable = false, ...options } = {}) =>
  request('/video-gen/models', options)
    .then((models) => filterHardwareCompatibleModels(models, { includeUnavailable }));
// `{ models, defaultModel, systemMemoryGb, fflfLtx2PixelBudget }` — the model
// list plus the numbers its auto-select reads, with no python probe behind it.
// getVideoGenStatus() returns the same fields, but only after shelling out to
// the interpreter; fetch this alongside it so the Model picker paints first.
export const getVideoGenModelContext = (options = {}) =>
  request('/video-gen/model-context', options)
    .then((ctx) => ({ ...ctx, models: filterHardwareCompatibleModels(ctx?.models) }));
// `{ models: [...], textEncoder: { repo, cached, sizeBytes } }`. Same shape
// contract as the image variant + a text-encoder block since the active
// encoder is a separate multi-GB pull.
export const getVideoModelStatuses = () => request('/video-gen/models/status', { silent: true });
export const cancelVideoModelDownload = (modelId, speedProfileId) => {
  const query = speedProfileId ? `?${new URLSearchParams({ speedProfileId })}` : '';
  return request(`/video-gen/models/${encodeURIComponent(modelId)}/download${query}`, {
    method: 'DELETE',
    silent: true,
  });
};
// Integrity re-scan / repair — mirrors the image-gen helpers above.
export const verifyVideoModels = ({ modelId, deep = false } = {}) => request('/video-gen/models/verify', {
  method: 'POST',
  body: JSON.stringify({ ...(modelId ? { modelId } : {}), deep }),
  silent: true,
});
export const repairVideoModel = (modelId, { deep = false } = {}) => request(`/video-gen/models/${encodeURIComponent(modelId)}/repair`, {
  method: 'POST',
  body: JSON.stringify({ deep }),
  silent: true,
});
// Repair the shared text encoder — delete its corrupt files so the existing
// /text-encoder/download SSE re-fetches clean copies. The encoder isn't a model
// id, so it needs this scalar endpoint rather than repairVideoModel.
export const repairTextEncoder = ({ deep = false } = {}) => request('/video-gen/text-encoder/repair', {
  method: 'POST',
  body: JSON.stringify({ deep }),
  silent: true,
});
// Repair a substitutable prompt conditioner (#4081) — a single pinned file
// keyed by its registry id ('heretic-bf16', …). Distinct from repairTextEncoder
// above, which targets the SHARED install-wide LTX encoder repo.
export const repairTextEncoderOption = (id, { deep = false } = {}) => request(`/video-gen/text-encoders/${encodeURIComponent(id)}/repair`, {
  method: 'POST',
  body: JSON.stringify({ deep }),
  silent: true,
});
// Repair an IC-LoRA remix weight (issue #3100). Keyed by the remix mode
// ('ic-control', …) rather than a model id — the weights aren't registry models,
// same reason the text encoder has its own scalar endpoint above.
export const repairIcLora = (mode, { deep = false } = {}) => request(`/video-gen/ic-loras/${encodeURIComponent(mode)}/repair`, {
  method: 'POST',
  body: JSON.stringify({ deep }),
  silent: true,
});
// With the cloud lane, video renders are no longer single-flight — pass the
// jobId so the server cancels exactly this render, not "the first running
// video". Omitting it keeps the legacy cancel-the-running-one behavior.
export const cancelVideoGen = (jobId) => request('/video-gen/cancel', {
  method: 'POST',
  ...(jobId ? { body: JSON.stringify({ jobId }) } : {}),
});
// Per-runtime BYOV setup probe (venv/deps present?) run BEFORE the user hits
// Generate so a missing-runtime install banner can surface instead of a
// buildArgs-time 500. Silent — VideoGen owns its own error handling and passes
// an AbortController `signal` so a stale probe can be cancelled on model switch.
export const getVideoGenRuntimeStatus = (runtime, { signal } = {}) =>
  request(`/video-gen/setup/runtime-status?runtime=${encodeURIComponent(runtime)}`, { silent: true, signal });
// Currently-running (or next-queued) video job — used on VideoGen mount to
// resume progress display after a page reload. Silent so a 5xx during status
// poll doesn't double-toast on every navigation.
export const getActiveVideoJob = () => request('/video-gen/active', { silent: true });
// No `query` returns every full record (stat-ing each file). `query` opts into
// { limit (<=200), offset, q, hidden, compact } — a bounded newest-first page
// and/or the stat-free compact projection (`{ compact: true }` = every clip as
// card-sized rows: id, filename, numFrames, fps, thumbnail); the result is still a plain array.
export const listVideoHistory = ({ query, ...options } = {}) => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query || {})) if (value !== undefined && value !== '') params.set(key, value);
  const qs = params.toString();
  return request(`/video-gen/history${qs ? `?${qs}` : ''}`, options);
};
// Exact history references keep the full records, including stamped licenses.
export const getVideoHistoryByIds = async (ids, options = {}) => {
  const unique = normalizeIds(ids);
  const items = [];
  for (let offset = 0; offset < unique.length; offset += 200) {
    items.push(...await fetchByIds('/video-gen/history', unique.slice(offset, offset + 200), options));
  }
  return items;
};
// ONE history entry by id (#4165) — for a surface that holds only a video-history
// id and needs the file it actually points at. A history id is not the filename
// stem (a timeline render mints `timeline-*.mp4` beside a randomUUID() id), and
// pulling the whole list to find one row is what this replaces. 404s (throwing an
// Error with `.status === 404`) when the entry is gone; pass `{ silent: true }`
// when the caller owns the not-found UI.
// `geometry: true` resolves missing source dimensions/cadence without modifying history.
export const getVideoHistoryItem = (id, { geometry = false, ...options } = {}) => request(`/video-gen/history/${encodeURIComponent(id)}${geometry ? '?geometry=true' : ''}`, options);
// Upload a video into the shared gallery (#4188) — lands under /data/videos/
// with a video-history entry (peer-syncable), unlike the /api/uploads scratch
// dir. Returns the history entry; feed it through normalizeVideo to display.
export const uploadGalleryVideo = (base64Data, filename, options = {}) => request('/video-gen/upload', {
  method: 'POST',
  body: uploadBody(base64Data, filename),
  ...options,
});
// Resolves `{ ok, status }`: `deleted`, `deleted-remote`, `pending` (queued for
// the owning peer, with `pendingDelete` and `peerName`; `deletedOn` and
// `removedHere` when another holder already deleted), `owner-unknown` (hidden
// here only) or `cancelled`; lib/mediaDeleteOutcome.js maps it for a list.
export const deleteVideoHistoryItem = (id, { force = false, ...options } = {}) => request(`/video-gen/history/${encodeURIComponent(id)}${forceQuery(force)}`, { method: 'DELETE', ...options });
// Runs the provider delete (Runway: the rendered asset; fal.ai: stored payloads and output files) for a finished render;
// the local file stays. Resolves `{ ok, deletedAt }`.
export const deleteVideoHostedCopy = (id, provider, options = {}) => request(`/video-gen/history/${encodeURIComponent(id)}/hosted/${encodeURIComponent(provider)}`, { method: 'DELETE', ...options });
export const deleteImageHostedCopy = (filename, provider, options = {}) => request(`/image-gen/${encodeURIComponent(filename)}/hosted/${encodeURIComponent(provider)}`, { method: 'DELETE', ...options });
export const cancelVideoPendingDelete = (id, options = {}) => request(`/video-gen/history/${encodeURIComponent(id)}/cancel-delete`, { method: 'POST', ...options });
export const setVideoHidden = (id, hidden, options = {}) => request(`/video-gen/history/${encodeURIComponent(id)}/visibility`, {
  method: 'POST',
  body: JSON.stringify({ hidden }),
  ...options,
});
export const updateVideoPrompt = (id, prompt, options = {}) => request(`/video-gen/history/${encodeURIComponent(id)}/prompt`, {
  method: 'PATCH', body: JSON.stringify({ prompt }), ...options,
});
// Continue a hosted clip on its model's extend endpoint (#16150). `dryRun: true` returns the exact body and price.
export const extendVideoHistoryItem = (id, body, options = {}) => request(`/video-gen/history/${encodeURIComponent(id)}/extend`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
export const extractLastFrame = (id, options = {}) => request(`/video-gen/last-frame/${encodeURIComponent(id)}`, { method: 'POST', ...options });
// `method` selects the upscale pass (#6509/#6510): 'lanczos' (the historical
// ffmpeg-only default, and what every pre-#6510 caller gets by omitting it) or
// 'ltx' for the generative adapter. Destructured out of `options` before the
// spread so it can never collide with the HTTP `method: 'POST'` fetch config
// below — an omitted `method` sends exactly the bare-POST request this
// endpoint has always received, so existing mocks/tests keep matching.
export const upscaleVideo = (id, { method, targetResolution, realesrganModel, musicVideoProjectId, sceneId, ...options } = {}) => {
  const payload = {
    ...(method != null ? { method } : {}),
    ...(targetResolution != null ? { targetResolution } : {}),
    ...(realesrganModel != null ? { realesrganModel } : {}),
    ...(musicVideoProjectId != null ? { musicVideoProjectId } : {}),
    ...(sceneId != null ? { sceneId } : {}),
  };
  return request(`/video-gen/upscale/${encodeURIComponent(id)}`, {
    method: 'POST',
    ...(Object.keys(payload).length > 0 ? { body: JSON.stringify(payload) } : {}),
    ...options,
  });
};
export const quoteTopazUpscale = (id, model, options = {}) => request(`/video-gen/upscale/${encodeURIComponent(id)}/topaz/quote`, {
  method: 'POST', body: JSON.stringify({ model }), ...options,
});
export const startTopazUpscale = (id, token, { musicVideoProjectId, sceneId, ...options } = {}) => request(`/video-gen/upscale/${encodeURIComponent(id)}/topaz`, {
  method: 'POST', body: JSON.stringify({ token, musicVideoProjectId, sceneId }), ...options,
});
export const getTopazJobStatus = (id, options = {}) => request(`/video-gen/upscale/topaz/jobs/${encodeURIComponent(id)}/status`, options);
export const cancelTopazRemoteJob = (id, options = {}) => request(`/video-gen/upscale/topaz/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST', ...options });
export const recoverTopazJob = (id, options = {}) => request(`/video-gen/upscale/topaz/jobs/${encodeURIComponent(id)}/recover`, { method: 'POST', ...options });
// Read-only pre-submit disclosure (#6509): source geometry, target dimensions,
// required padding, and runtime/adapter readiness for `method`. Never queues a
// job or triggers a download. `silent` by default — the picker owns its own
// inline error state rather than a toast.
export const getUpscalePlan = (id, method, { targetResolution, realesrganModel, ...options } = {}) => request(
  `/video-gen/upscale/${encodeURIComponent(id)}/plan?${new URLSearchParams({
    method,
    ...(targetResolution ? { targetResolution } : {}),
    ...(realesrganModel ? { realesrganModel } : {}),
  })}`,
  { silent: true, ...options },
);
export const getVideoErasePlan = (id, {
  method, startSec, endSec, hasMask, hasKeypoints, enablePass2Refinement, ...options
} = {}) => {
  const qs = new URLSearchParams();
  if (method) qs.set('method', method);
  if (startSec != null && startSec !== '') qs.set('startSec', String(startSec));
  if (endSec != null && endSec !== '') qs.set('endSec', String(endSec));
  if (hasMask != null) qs.set('hasMask', String(Boolean(hasMask)));
  if (hasKeypoints != null) qs.set('hasKeypoints', String(Boolean(hasKeypoints)));
  if (enablePass2Refinement != null) qs.set('enablePass2Refinement', String(Boolean(enablePass2Refinement)));
  return request(`/video-gen/erase/${encodeURIComponent(id)}/plan?${qs}`, { silent: true, ...options });
};
export const eraseVideo = (id, {
  method, prompt, maskPrompt, maskDataUrl, keypoints, startSec, endSec,
  compositeMaskOnly, featherPx, enablePass2Refinement,
  musicVideoProjectId, sceneId, selectOnComplete, ...options
} = {}) => request(`/video-gen/erase/${encodeURIComponent(id)}`, {
  method: 'POST',
  body: JSON.stringify({
    ...(method != null ? { method } : {}),
    ...(prompt ? { prompt } : {}),
    ...(maskPrompt ? { maskPrompt } : {}),
    ...(maskDataUrl ? { maskDataUrl } : {}),
    ...(keypoints?.length ? { keypoints } : {}),
    ...(startSec != null && startSec !== '' ? { startSec: Number(startSec) } : {}),
    ...(endSec != null && endSec !== '' ? { endSec: Number(endSec) } : {}),
    ...(compositeMaskOnly != null ? { compositeMaskOnly: Boolean(compositeMaskOnly) } : {}),
    ...(featherPx != null ? { featherPx: Number(featherPx) } : {}),
    ...(enablePass2Refinement != null ? { enablePass2Refinement: Boolean(enablePass2Refinement) } : {}),
    ...(musicVideoProjectId != null ? { musicVideoProjectId } : {}),
    ...(sceneId != null ? { sceneId } : {}),
    ...(selectOnComplete != null ? { selectOnComplete: Boolean(selectOnComplete) } : {}),
  }),
  ...options,
});
// POST SSE stream for the explicit Real-ESRGAN setup (#19985): downloads the
// pinned release, verifies it and checks each weight on this GPU.
export const realesrganInstallUrl = () => `${API_BASE}/video-gen/upscale/realesrgan/install`;
// Live-progress URL for the generative upscale adapter's HF pull, for a small
// inline "Download adapter" control in the upscale picker. `key` is
// `plan.adapter.key` from getUpscalePlan — the same key the server's generic
// `/ic-loras/:key/download` route (issue #3100) already resolves for every
// registered IC-LoRA weight, remix mode or not.
export const upscaleAdapterDownloadUrl = (key) => (key ? `${API_BASE}/video-gen/ic-loras/${encodeURIComponent(key)}/download` : null);
// Keep `{ startSec?, endSec? }` of a clip as a NEW gallery entry; the source stays as is.
export const trimVideo = (id, { startSec, endSec } = {}, options = {}) => request(`/video-gen/history/${encodeURIComponent(id)}/trim`, {
  method: 'POST',
  body: JSON.stringify({ startSec, endSec }),
  ...options,
});
// Which way each clip travels across the frame (#25030): `{ travel: { [id]: measure | null } }`, measured on demand.
export const getClipTravel = (ids, options = {}) => request('/video-gen/history/travel', {
  method: 'POST',
  body: JSON.stringify({ ids }),
  ...options,
});
// Read-only look comparison (#25118): `{ source, target, candidate? }` refs `{ kind, id, trim?, stage? }` -> measured samples and differences from the target.
export const compareLook = (body, options = {}) => request('/video-gen/look-compare', {
  method: 'POST',
  body: JSON.stringify(body),
  ...options,
});
// Re-shoot a clip with handheld camera motion `{ shake, steps, seed }` as a NEW gallery entry.
export const handheldVideo = (id, { shake, steps, seed } = {}, options = {}) => request(`/video-gen/history/${encodeURIComponent(id)}/handheld`, {
  method: 'POST',
  body: JSON.stringify({ shake, steps, seed }),
  ...options,
});
// Queue a blurred-fill vertical copy (`ratio`: '9:16' | '4:5' | '1:1') of a clip; resolves `{ job }`.
export const makeVideoVertical = (id, ratio, options = {}) => request(`/video-gen/history/${encodeURIComponent(id)}/vertical`, {
  method: 'POST',
  body: JSON.stringify({ ratio }),
  ...options,
});
export const stitchVideos = (videoIds, options = {}) => request('/video-gen/stitch', {
  method: 'POST',
  body: JSON.stringify({ videoIds }),
  ...options,
});

// Build a FormData payload, skipping null/undefined/empty fields. Arrays are
// appended one element per key (Express's multer parses repeated keys into
// req.body[key] = [...]). Blobs (File objects, etc.) pass through unchanged.
export function buildFormData(fields) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) {
    if (v == null || v === '') continue;
    if (v instanceof Blob) fd.append(k, v);
    // A list of records (promptAdditions) travels as one JSON field the route parses.
    else if (Array.isArray(v) && v.some((item) => item !== null && typeof item === 'object')) fd.append(k, JSON.stringify(v));
    else if (Array.isArray(v)) v.forEach((item) => fd.append(k, String(item)));
    // A plain record (visualProfileOverride) travels as one JSON field the route parses.
    else if (typeof v === 'object') fd.append(k, JSON.stringify(v));
    else fd.append(k, String(v));
  }
  return fd;
}

// generateVideo always sends multipart/form-data via FormData so optional
// sourceImage uploads and no-upload requests share one parsing path.
export const generateVideo = (fields, options = {}) => request('/video-gen', {
  method: 'POST',
  body: buildFormData(fields),
  ...options,
});

// The Video Gen form's preview of what Generate would send (#11317): the same
// multipart fields, each upload the form holds named in `previewUploads`.
export const previewVideoPrompt = (fields, options = {}) => request('/video-gen/prompt-preview', {
  method: 'POST',
  body: buildFormData(fields),
  ...options,
});

// Video timeline projects (non-linear editor)
export const listMediaReleases = (offset = 0, { archived = false, view, search = '', ...options } = {}) => request(`/video-timeline/releases?limit=25&offset=${encodeURIComponent(offset)}${view ? `&view=${encodeURIComponent(view)}` : `&archived=${encodeURIComponent(archived)}`}${search ? `&search=${encodeURIComponent(search)}` : ''}`, options);
export const setMediaReleaseArchived = (id, archived, { source, ...options } = {}) => request(`/video-timeline/releases/${encodeURIComponent(id)}/archive`, { ...options, method: 'PATCH', body: JSON.stringify({ archived, source }) });
export const setMediaReleaseName = (id, name, { source, ...options } = {}) => request(`/video-timeline/releases/${encodeURIComponent(id)}/name`, { ...options, method: 'PATCH', body: JSON.stringify({ name, source }) });
export const selectFilmRelease = (id, options = {}) => request(`/video-timeline/releases/${encodeURIComponent(id)}/select-film-release`, { ...options, method: 'POST', body: JSON.stringify({}) });
export const acknowledgeFilmPartialFill = (id, body, options = {}) => request(`/video-timeline/releases/${encodeURIComponent(id)}/acknowledge-partial-fill`, { ...options, method: 'POST', body: JSON.stringify(body) });
export const updateFilmReleaseRender = (id, body, options = {}) => request(`/video-timeline/releases/${encodeURIComponent(id)}/update-film-render`, { ...options, method: 'POST', body: JSON.stringify(body) });
export const getMediaRelease = (id, options = {}) => request(`/video-timeline/releases/${encodeURIComponent(id)}`, options);
export const carryEarlierMediaRelease = (id, options = {}) => request(`/video-timeline/releases/${encodeURIComponent(id)}/carry`, { ...options, method: 'POST' });
export const listReleaseNativeRenders = (id, options = {}) => request(`/video-timeline/releases/${encodeURIComponent(id)}/native-renders`, options);
export const getReleasePortraitDesign = (id, options = {}) => request(`/video-timeline/releases/${encodeURIComponent(id)}/portrait-design`, options);
export const startReleasePortraitDesign = (id, input, options = {}) => request(`/video-timeline/releases/${encodeURIComponent(id)}/portrait-design`, { ...options, method: 'POST', body: JSON.stringify(input) });
export const createReleaseNativeEdit = (id, orientation, options = {}) => request(`/video-timeline/releases/${encodeURIComponent(id)}/native-edit`, { ...options, method: 'POST', body: JSON.stringify({ orientation }) });
export const attachReleaseNativeRender = (id, render, options = {}) => {
  const { timelineId, filename, renderedAt, timelineCutHash } = render.source;
  return request(`/video-timeline/releases/${encodeURIComponent(id)}/native-renders`, { ...options, method: 'POST', body: JSON.stringify({ renderHistoryId: render.renderHistoryId, expected: { timelineId, filename, renderedAt, timelineCutHash, width: render.width, height: render.height } }) });
};
export const setMediaReleaseTrack = (id, trackId, options = {}) => request(`/video-timeline/releases/${encodeURIComponent(id)}/song`, {
  ...options, method: 'PATCH', body: JSON.stringify({ trackId }),
});

export const listTimelineProjects = ({ view, ...options } = {}) => request(
  view ? `/video-timeline/projects?view=${encodeURIComponent(view)}` : '/video-timeline/projects',
  options,
);
export const previewTimelineFilmAdoption = (id, options) => request(`/video-timeline/projects/${encodeURIComponent(id)}/film-adoption`, options);
export const adoptTimelineAsFilm = (id, revision, options = {}) => request(`/video-timeline/projects/${encodeURIComponent(id)}/film-adoption`, {
  ...options, method: 'POST', body: JSON.stringify({ revision }),
});
export const getTimelineProject = (id, options) => request(`/video-timeline/projects/${encodeURIComponent(id)}`, options);
export const createTimelineProject = (name, options = {}) => request('/video-timeline/projects', {
  method: 'POST',
  body: JSON.stringify({ name }),
  ...options,
});
export const duplicateTimelineProject = (id, options = {}) => request(`/video-timeline/projects/${encodeURIComponent(id)}/duplicate`, {
  ...options, method: 'POST',
});
export const updateTimelineProject = (id, patch, options = {}) => request(`/video-timeline/projects/${encodeURIComponent(id)}`, {
  method: 'PATCH',
  body: JSON.stringify(patch),
  ...options,
});
export const earlierTimelineExports = (offset, options = {}) => request(`/video-timeline/earlier-exports?limit=25&offset=${encodeURIComponent(offset)}`, options);
export const timelineStorage = (id, options = {}) => request(`/video-timeline/projects/${encodeURIComponent(id)}/storage`, options);
export const earlierFilmRenderStorage = (id, options = {}) => request(`/video-timeline/projects/${encodeURIComponent(id)}/storage/earlier`, options);
export const retireEarlierFilmRenders = (id, preview, options = {}) => request(`/video-timeline/projects/${encodeURIComponent(id)}/storage/earlier`, {
  method: 'POST', body: JSON.stringify({ preview }), ...options,
});
export const keepTimelineRender = (id, historyId, keep, options = {}) => request(`/video-timeline/projects/${encodeURIComponent(id)}/renders/${encodeURIComponent(historyId)}/keep`, {
  method: 'PUT', body: JSON.stringify({ keep }), ...options,
});
export const deleteTimelineProject = (id, { preview, ...options } = {}) => request(`/video-timeline/projects/${encodeURIComponent(id)}${preview ? `?preview=${encodeURIComponent(preview)}` : ''}`, {
  method: 'DELETE',
  ...options,
});
// `again` renders a cut that has not changed since its last render (409 RENDER_UNCHANGED without it).
export const renderTimelineProject = (id, { again = false } = {}, options = {}) => request(`/video-timeline/projects/${encodeURIComponent(id)}/render`, {
  method: 'POST',
  body: JSON.stringify({ again }),
  ...options,
});
export const cancelTimelineRender = (jobId, options = {}) => request(`/video-timeline/${encodeURIComponent(jobId)}/cancel`, {
  method: 'POST',
  ...options,
});

// Media collections — user-named buckets that can hold any mix of images
// and videos. An item key is "<kind>:<ref>" (e.g. "image:foo.png" or
// "video:<uuid>"); cover keys use the same format.
export const autoOrganizeMediaCollections = (options = {}) => request('/media/collections/auto-organize', {
  method: 'POST',
  ...options,
});
// Collections without their `items` arrays: rows carry `itemCount`/`counts`, and `member`
// (`<kind>:<ref>`) adds a server-computed `hasMember`. Pickers and indexes use this form.
export const listMediaCollectionSummaries = ({ member } = {}, options = {}) => request(
  `/media/collections?view=summary${member ? `&member=${encodeURIComponent(member)}` : ''}`,
  options,
);
export const getMediaCollection = (id, options = {}) => request(`/media/collections/${encodeURIComponent(id)}`, options);
export const getMediaCollectionPrimary = (id, options = {}) => request(`/media/collections/${encodeURIComponent(id)}/primary`, options);
export const setMediaCollectionPrimary = (id, instanceId, options = {}) => request(`/media/collections/${encodeURIComponent(id)}/primary`, {
  method: 'POST',
  body: JSON.stringify({ instanceId }),
  ...options,
});
// Stop consolidation after the file in flight settles; `runId` targets that run.
export const cancelMediaCollectionPrimary = (id, runId, options = {}) => request(`/media/collections/${encodeURIComponent(id)}/primary/cancel`, {
  method: 'POST',
  body: JSON.stringify(runId ? { runId } : {}),
  ...options,
});
// Copy a collection's peer-hosted items onto this machine (all, or just `keys`).
// The pulls run server-side; each landed file arrives as `peerSync:asset-arrived`.
export const localizeMediaCollection = (id, keys, options = {}) => request(`/media/collections/${encodeURIComponent(id)}/localize`, {
  method: 'POST',
  body: JSON.stringify(keys ? { keys } : {}),
  ...options,
});
export const createMediaCollection = ({ name, description = '' }, options = {}) => request('/media/collections', {
  method: 'POST',
  body: JSON.stringify({ name, description }),
  ...options,
});
// Resolves the destination plus { removedCollectionIds, keptCollectionIds }.
export const joinMediaCollections = ({ name, collectionIds, keepOriginals = false }, options = {}) => request('/media/collections/join', {
  method: 'POST',
  body: JSON.stringify({ name, collectionIds, keepOriginals }),
  ...options,
});
export const updateMediaCollection = (id, patch, options = {}) => request(`/media/collections/${encodeURIComponent(id)}`, {
  method: 'PATCH',
  body: JSON.stringify(patch),
  ...options,
});
export const deleteMediaCollection = (id, options = {}) => request(`/media/collections/${encodeURIComponent(id)}`, {
  method: 'DELETE',
  ...options,
});
export const addMediaCollectionItem = (id, { kind, ref }, { silent = false } = {}) => request(`/media/collections/${encodeURIComponent(id)}/items`, {
  method: 'POST',
  body: JSON.stringify({ kind, ref }),
  silent,
});
export const bulkUpdateMediaCollectionItems = (id, { add, remove } = {}, options = {}) => request(`/media/collections/${encodeURIComponent(id)}/items/bulk`, {
  method: 'POST',
  body: JSON.stringify({
    ...(add?.length ? { add } : {}),
    ...(remove?.length ? { remove } : {}),
  }),
  ...options,
});
export const removeMediaCollectionItems = (id, keys, { silent = false } = {}) => request(`/media/collections/${encodeURIComponent(id)}/items/bulk`, {
  method: 'POST',
  body: JSON.stringify({ remove: keys }),
  silent,
});
export const removeMediaCollectionItem = (id, key, { silent = false } = {}) => request(`/media/collections/${encodeURIComponent(id)}/items/${encodeURIComponent(key)}`, {
  method: 'DELETE',
  silent,
});

// Media annotations — per-item star + free-text note, keyed by "<kind>:<ref>"
// (same shape as collections + the client-side `item.key` from normalize.js).
// Decoupled from generation pipeline data so favorites survive job pruning.
// GET returns `{ annotations: { [key]: { starred, note, updatedAt } } }`.
// PATCH partial-merges; the entry is removed entirely when both fields end
// up empty — `entry` in the response is `null` to signal that.
// `kinds` narrows the read to those annotation kinds (all kinds when omitted).
// `keys` narrows to specific `<kind>:<ref>` keys (max 100).
// `summary: true` returns compact card fields `{ starred, rating, hasNote, updatedAt }`.
export const listMediaAnnotations = ({ kinds, keys, summary, ...options } = {}) => {
  const params = new URLSearchParams();
  for (const kind of kinds || []) params.append('kind', kind);
  for (const key of keys || []) params.append('keys', key);
  if (summary) params.set('summary', 'true');
  const query = params.toString();
  return request(`/media/annotations${query ? `?${query}` : ''}`, options);
};
export const setMediaAnnotation = (key, patch, options = {}) => request(`/media/annotations/${encodeURIComponent(key)}`, {
  method: 'PATCH',
  body: JSON.stringify(patch),
  ...options,
});
export const setMediaAnnotationsBulk = (keys, patch, options = {}) => request('/media/annotations/bulk', {
  method: 'PATCH',
  body: JSON.stringify({ keys, patch }),
  ...options,
});

// Media sketches — freehand strokes over a generated image ("image:<ref>",
// phases 1–2 of #2036) OR a free-standing blank canvas ("sketch:<uuid>",
// phase 3, attachable to a pipeline storyboard scene).
// GET returns `{ key, sketch: { width, height, strokes, updatedAt, hasPng } | null }`.
// PUT persists strokes + an optional flattened PNG data URL. The persisted PNG
// is retrievable at GET /media/sketches/:key/png (consumed by phase 2's
// img2img feedback; the UI's own Export button flattens client-side).
export const listMediaSketches = ({ limit, offset } = {}, options = {}) => {
  const params = new URLSearchParams();
  if (limit != null) params.set('limit', limit);
  if (offset != null) params.set('offset', offset);
  const query = params.toString();
  return request(`/media/sketches${query ? `?${query}` : ''}`, options);
};
export const getMediaSketch = (key, { silent = false } = {}) =>
  request(`/media/sketches/${encodeURIComponent(key)}`, { silent });
export const saveMediaSketch = (key, payload, { silent = false } = {}) =>
  request(`/media/sketches/${encodeURIComponent(key)}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
    silent,
  });
// Mint a fresh blank-canvas sketch key ("sketch:<uuid>"). Server-generated
// because PortOS is served over plain HTTP (crypto.randomUUID is unavailable on
// an insecure origin). Returns `{ key }`.
export const createBlankSketch = ({ silent = false } = {}) =>
  request('/media/sketches', { method: 'POST', silent });

// Models management (HF cache + LoRAs)
export const listCachedModels = (options = {}) => request('/image-video/models', options);
export const deleteCachedModel = (dirName, options = {}) => request(`/image-video/models/hf/${encodeURIComponent(dirName)}`, { method: 'DELETE', ...options });
export const deleteModelStoreItem = (backend, key, options = {}) => request(`/image-video/models/store/${encodeURIComponent(backend)}/${encodeURIComponent(key)}`, { method: 'DELETE', ...options });
export const pruneModelStoreSource = (backend, key, options = {}) => request(`/image-video/models/store/${encodeURIComponent(backend)}/${encodeURIComponent(key)}/source`, { method: 'DELETE', ...options });
export const deleteLora = (filename, options = {}) => request(`/image-video/models/lora/${encodeURIComponent(filename)}`, { method: 'DELETE', ...options });

// Media-model REGISTRY (the catalog of pickable image/video base models,
// distinct from listCachedModels which reports on-disk HF cache usage). Returns
// `{ video: [...], image: [...], textEncoders: [...] }`, each with a `builtIn`
// flag. Text encoders also identify the compatible video-model ids so the
// manager can install/delete their separate prompt-conditioner pulls.
export const listMediaModelRegistry = (options) => request('/image-video/models/registry', options);

// Add a custom base model from a HuggingFace repo. The server strictly refuses
// GGUF-only / wan / hunyuan / unclassifiable repos, so a rejection carries a
// typed `.code` (HF_UNSUPPORTED_FORMAT, HF_UNKNOWN_KIND, HF_UNKNOWN_RUNNER, …)
// the page can surface inline. `kind`/`runtime`/`runner` are optional overrides
// for a mis-detected repo; `name`/`steps`/`guidance` override derived defaults.
// `silent` lets the page route the typed errors into its own inline UI.
export const addMediaModelFromHf = ({ url, kind, runtime, runner, name, steps, guidance, silent = false } = {}) => {
  const body = { url };
  if (kind) body.kind = kind;
  if (runtime) body.runtime = runtime;
  if (runner) body.runner = runner;
  if (name) body.name = name;
  if (steps != null) body.steps = steps;
  if (guidance != null) body.guidance = guidance;
  return request('/image-video/models/install/huggingface', {
    method: 'POST',
    body: JSON.stringify(body),
    silent,
  });
};

// Edit a user-added model's name/steps/guidance. Built-ins return 403.
// `silent` lets a caller with its own error toast suppress the apiCore toast.
export const patchCustomMediaModel = (id, patch, { silent = false } = {}) => request(`/image-video/models/custom/${encodeURIComponent(id)}`, {
  method: 'PATCH',
  body: JSON.stringify(patch),
  silent,
});

// Remove a user-added model entry (weights stay in the HF cache). Built-ins
// return 403; unknown ids 404. `silent` as above.
export const removeCustomMediaModel = (id, { silent = false } = {}) => request(`/image-video/models/custom/${encodeURIComponent(id)}`, {
  method: 'DELETE',
  silent,
});

// LoRA manager — Civitai-aware list/install/patch/delete. Reads sidecar
// metadata so the manager UI can show trigger words, base model, recommended
// scale, preview thumbnail. Used by /models/loras and the Image Gen LoRA picker.
export const listLorasFull = (options = {}) => request('/loras', options);
export const getCharacterLoras = ({ entryId, ingredientId } = {}, { silent = false } = {}) => {
  const params = new URLSearchParams();
  if (entryId) params.set('entryId', entryId);
  if (ingredientId) params.set('ingredientId', ingredientId);
  return request(`/loras/by-character?${params.toString()}`, { silent });
};
// `silent: true` suppresses the auto-toast in apiCore so the page can route
// CIVITAI_AUTH errors into the in-UI key prompt instead of a fire-and-forget
// red toast the user can't act on.
export const installLoraFromCivitai = ({ url, silent = false } = {}) => request('/loras/install', {
  method: 'POST',
  body: JSON.stringify({ url }),
  silent,
});

// `family`/`file` are optional overrides — pass them when the caller already
// knows the exact target (a curated video suggestion card) so the previewed
// file matches what the HF install will actually pick. A curated card
// without one (buildCard's `file: entry.file || null`) must not serialize a
// literal `null` — the route schema's `.optional()` accepts an ABSENT key,
// not `null`.
export const previewLoraInstall = ({ url, source = 'civitai', family, file, silent = false } = {}) => request('/loras/install/preflight', {
  method: 'POST',
  body: JSON.stringify({ url, source, ...(family ? { family } : {}), ...(file ? { file } : {}) }),
  silent,
});

// Streaming HF LoRA install — reads a byte-level progress stream. Resolves
// with the new sidecar on the `complete` frame; rejects with an Error carrying
// `.code` (e.g. 'HF_UNKNOWN_FAMILY', 'HF_ALREADY_INSTALLED') on an `error`
// frame, so the page can drive an inline family-confirm retry.
// `onProgress({ received, total, progress })` fires per throttled download tick
// — `progress` is 0..1, or null when the server had no Content-Length to divide.
//
// Use a single POST: installing changes state and EventSource would replay the
// non-idempotent request after a disconnect, starting a second download.
export async function installLoraFromHuggingfaceStream({ url, family, file, onProgress, signal } = {}) {
  const response = await openStreamResponse(rawFetch('/loras/install/huggingface/stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url, ...(family ? { family } : {}), ...(file ? { file } : {}) }),
    signal,
  }), signal);
  let sidecar;
  let streamError = null;

  await readStreamFrames(response, {
    format: 'sse',
    onFrame: ({ data }) => {
      let frame;
      try { frame = JSON.parse(data); } catch { return; }
      if (frame.type === 'progress') onProgress?.(frame);
      else if (frame.type === 'complete') sidecar = frame.sidecar;
      else if (frame.type === 'error') {
        streamError = new Error(frame.message || 'HuggingFace install failed');
        streamError.code = frame.code || null;
      }
    },
  });
  // An `error` frame is the server's terminal failure signal — surface it (with
  // its code) over a truncation error.
  if (streamError) throw streamError;
  // Clean EOF that never delivered a `complete` frame (server killed mid-stream,
  // proxy cut the body) — throw so the caller's spinner clears; an intentional
  // cancel sets signal.aborted and the caller suppresses that.
  if (!sidecar && !signal?.aborted) throw new Error('Download stream ended before completing');
  return sidecar;
}

// Civitai LoRA suggestions per runner family. Cached server-side for 1h.
// Pass `force: true` to bust the cache and re-fetch from Civitai.
// `nsfw` is the Discover "Show mature" toggle — asks Civitai for mature LoRAs too.
export const getCivitaiSuggestions = ({ force = false, nsfw = false } = {}, options = {}) => {
  const params = new URLSearchParams();
  if (force) params.set('force', '1');
  if (nsfw) params.set('nsfw', 'true');
  const qs = params.toString();
  return request(`/loras/suggestions${qs ? `?${qs}` : ''}`, options);
};

// Live keyword search + cursor pagination within one runner family. Backs the
// per-category search box and "Load more" button on /models/loras. `query`
// blank pages the plain top-ranking; pass the previous response's `nextCursor`
// to load the next page. Returns `{ runnerFamily, query, items, nextCursor }`.
// `silent` defaults true because the caller (SuggestionsSection.fetchPage) owns
// its own error toast — leaving it false would double-toast on a failed search.
export const searchCivitaiLoras = ({ runner, query = '', cursor = null, limit, nsfw = false, silent = true } = {}) => {
  const params = new URLSearchParams();
  params.set('runner', runner);
  if (query) params.set('query', query);
  if (cursor) params.set('cursor', cursor);
  if (limit) params.set('limit', String(limit));
  if (nsfw) params.set('nsfw', 'true');
  return request(`/loras/search?${params.toString()}`, { silent });
};

// Live keyword/author/repository search across all of HuggingFace for video
// LoRAs (LTX-Video / MiniMax H3) — the video-panel counterpart to
// searchCivitaiLoras above. `family` omitted/'all' searches both families;
// `cursor` is the previous page's `nextCursor`, passed back opaquely to page
// forward. `silent` defaults true — the search box owns its own error state.
export const searchVideoLoras = ({ family = 'all', query = '', author = '', cursor = null, limit, silent = true } = {}) => {
  const params = new URLSearchParams();
  if (family && family !== 'all') params.set('family', family);
  if (query) params.set('query', query);
  if (author) params.set('author', author);
  if (cursor) params.set('cursor', cursor);
  if (limit) params.set('limit', String(limit));
  return request(`/loras/search/video?${params.toString()}`, { silent });
};

// Civitai auth — read/save/clear the API key. The key never round-trips back
// to the client; the GET only returns `{ hasKey, source }`.
export const getCivitaiAuth = (options) => request('/loras/auth/civitai', options);
// Civitai writes go through the one credential setter (#21638); the row is mapped back
// to the `{ hasKey, source }` shape `getCivitaiAuth` returns.
const civitaiAuthResult = (row) => ({
  hasKey: !!row.configured,
  source: !row.configured ? 'none' : (row.source === 'settings' ? 'settings' : 'env'),
});
export const setCivitaiAuth = (apiKey, options) => saveCredential('civitai', apiKey, options).then(civitaiAuthResult);
export const clearCivitaiAuth = (options) => saveCredential('civitai', '', options).then(civitaiAuthResult);
export const deleteLoraFull = (filename, options = {}) => request(`/loras/${encodeURIComponent(filename)}`, { method: 'DELETE', ...options });
// Edits the user-owned sidecar fields (name, recommendedScale); returns the saved sidecar.
export const updateLora = (filename, fields, options = {}) => request(`/loras/${encodeURIComponent(filename)}`, {
  method: 'PATCH', body: JSON.stringify(fields), ...options,
});
// Adapter-effect diagnostic (#4872) — measures whether a LoRA actually changes
// anything before a long render commits to it. POST because it spawns the probe
// and caches the measurement in the sidecar; `force` re-measures a cached one.
export const probeLoraEffect = (filename, { force = false, ...options } = {}) => request(
  `/loras/${encodeURIComponent(filename)}/effect${force ? '?force=1' : ''}`,
  { method: 'POST', ...options },
);

export const setMediaModelEnabled = (id, enabled, options = {}) => request(`/image-video/models/registry/${encodeURIComponent(id)}/availability`, {
  ...options, method: 'PATCH', body: JSON.stringify({ enabled }),
});

export const requestMediaModelSupport = (input, options = {}) => request('/image-video/models/support-request', {
  ...options, method: 'POST', body: JSON.stringify(input),
});

export const updateVideoPoster = (id, atSec, options = {}) => request(`/video-gen/history/${encodeURIComponent(id)}/poster`, {
  method: 'PATCH', body: JSON.stringify({ atSec }), ...options,
});

// Re-encodes the video with its poster as the first frame on every request, so
// the server refuses a caller without host control (HOST_CONTROL_FORBIDDEN).
export const downloadVideoSharingCopy = (id, options = {}) => request(`/video-gen/history/${encodeURIComponent(id)}/sharing-download`, {
  responseType: 'blob', silent: true, hostControlOptional: true, ...options,
});

// Overnight local clip batches (#15498): shot × local reference model renders held until a start time.
export const queueOvernightRenders = (body, options = {}) => request('/video-gen/overnight', {
  method: 'POST', body: JSON.stringify(body), ...options,
});
export const listOvernightRenders = (projectId, options = {}) =>
  request(`/video-gen/overnight?projectId=${encodeURIComponent(projectId)}`, options);
export const cancelOvernightRenders = (batchId, options = {}) =>
  request(`/video-gen/overnight/${encodeURIComponent(batchId)}`, { method: 'DELETE', ...options });
