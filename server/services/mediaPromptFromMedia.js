/**
 * Reverse-engineer an image-gen and/or video-gen prompt from a still or clip.
 *
 * One vision call, any vision-capable provider:
 *   - API (Ollama VLM, LM Studio, OpenAI-compatible) → runPromptThroughProvider
 *     with screenshots + effort
 *   - Vision CLI (codex / claude / grok / agy) → runPromptThroughProvider (toolFree) with the same
 *     files + effort
 *
 * Source resolution:
 *   - gallery image  → PATHS.images basename
 *   - gallery video  → ffmpeg-sampled frames under PATHS.video-thumbnails
 *   - generic upload → PATHS.uploads (image as-is, video sampled the same way)
 */

import { getNavPageForPath, PROVIDERS_PAGE_BREADCRUMB } from '../lib/navManifest.js';
import { isValidVideoHistoryId } from '../lib/video/videoHistoryReadValidation.js';

import { existsSync } from 'node:fs';
import { extname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { ServerError } from '../lib/errorHandler.js';
import { clampToCharLimit, trimTo } from '../lib/textUtils.js';
import { extractJson } from '../lib/jsonExtract.js';
import { isContentRefusalError } from '../lib/aiToolkit/errorDetection.js';
import { PATHS, resolveGalleryImage } from '../lib/fileUtils.js';
import { extractEvaluationFrames, safeUnder } from '../lib/ffmpeg.js';
import { canShowImagesToolFree } from '../lib/image/imageReviewProviders.js';
import { splashServingOrigin } from '../lib/splashServingModels.js';
import { usesLocalCliProgressTimeout } from '../lib/provider/localCliTimeout.js';
import { isLocalSplashProvider, probeSplashEndpoint } from '../lib/splashProbe.js';
import { isClaudeProvider } from '../lib/provider/providerModels.js';
import {
  assertVisionRunUsedImages,
  resolveEffectiveModel,
  runPromptThroughProvider,
} from './promptRunner.js';
import { getProviderById } from './provider/providers.js';
import { loadHistory } from './videoGen/history.js';
import { OPENAI_NATIVE_VIDEO_MODEL, runOpenAiNativeVideo } from './mediaPrompt/nativeVideo.js';

const MAX_PROMPT_LEN = 8000;
const MAX_REASON_LEN = 1200;
const MAX_FRAMES = 5;
const VISION_TIMEOUT_MS = 180000;
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp)$/i;
const VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v|mkv)$/i;

const isPlaceholderPrompt = (s) => typeof s === 'string' && /^\s*<.+>\s*$/.test(s);

export const PROMPT_FROM_MEDIA_TARGETS = Object.freeze(['image', 'video']);

/**
 * Build the vision prompt. `targets` decides which JSON fields the model
 * must fill; `mediaKind` + `frameCount` tell it whether it's looking at a
 * still or a chronological frame set.
 */
export function buildPromptFromMediaPrompt({ targets, mediaKind, frameCount, maxVideoPromptLength, nativeVideo = false }) {
  const wantImage = targets.includes('image');
  const wantVideo = targets.includes('video');
  const lookingAt = nativeVideo ? 'a full video clip with its original soundtrack, if present' : mediaKind === 'video'
    ? (frameCount > 1
      ? `${frameCount} frames sampled in chronological order from a short video`
      : 'a representative frame from a short video')
    : 'a still image';

  const fields = [];
  if (wantImage) {
    fields.push(
      '  "imagePrompt": "<full ready-to-render image-generation prompt>",',
      '  "imageNegativePrompt": "<what an image model should avoid, or empty string>",',
    );
  }
  if (wantVideo) {
    fields.push(
      '  "videoPrompt": "<full ready-to-render video-generation prompt, including motion>",',
      '  "videoNegativePrompt": "<what a video model should avoid, or empty string>",',
    );
  }
  fields.push('  "rationale": "<one concise sentence about the look, the emotion/feel it evokes, and, if video, the motion>"');

  const rules = [
    '- Output ONLY valid JSON. Replace every <…> with real content; do NOT emit the literal angle-bracket text.',
    '- Each prompt field must be the COMPLETE ready-to-render text, paragraph-style — not a summary, not a caption of the file, not a list of changes.',
    '- Start directly with the subject or scene content. Never prefix prompts with instructions such as Create, Generate, Make, or Render an image/video of. No conversational preamble.',
    '- Describe what is actually visible: subject, setting, materials, lighting, color palette, composition, camera, style.',
    '- Describe the visual treatment as precisely as the subject. Name the most distinctive observed qualities early, not as a generic style tag at the end. For focus, edge softness, bloom, grain, color bleed or misregistration, state their visible strength and distribution (whole-frame versus localized, conspicuous versus faint). Do not automatically call them subtle or clean them up.',
    '- Distinguish the depicted surface from the image reproduction: flat cel paint, paper tooth, film grain, optical diffusion, analog-video softness, scanlines and chromatic channel bleed are not interchangeable. Describe only evidence you can see, not a presumed medium or era. Preserve the palette relationships, dark-area coverage and contrast behavior rather than merely listing colors. Optical softness does not imply faded or desaturated colors, paper texture, or low tonal contrast; do not infer one from another. Distinguish broad color fields from local fine detail and describe their relative coverage.',
    '- Negative prompts must preserve intentional visible characteristics, including blur, haze, grain, distortion, unconventional anatomy or ambiguous forms. Do not add generic quality negatives such as blurry, low quality, noise or bad anatomy when those would erase the reference look; exclude only genuinely incompatible treatments. An empty negative prompt is valid.',
    '- Capture the EMOTION and FEEL, not just the literal content. A flat machine label ("a woman with her fingers near her lips") is a failure; read expression, gaze, posture, gesture tension, and atmosphere, and say what they convey ("a woman overcome with passion, her fingers pressing awkwardly into her lips, eyes half-lost"). Name the mood in evocative, concrete language (longing, unease, tenderness, restless energy) and tie it to the visual choices that produce it (color temperature, contrast, grain, softness, framing).',
    '- Do not invent brands, logos, or named characters that are not visible.',
  ];
  if (nativeVideo) {
    rules.push('- Use the video reader to inspect the clip across time, including its audio if present. Look for brief changes and sounds. Include only observed events, and describe audible details in videoPrompt when requested.');
  }
  if (wantImage) {
    rules.push('- imagePrompt: a still-image prompt (composition, lighting, textures, lens/look). No motion language.');
  }
  if (wantVideo) {
    rules.push('- videoPrompt: a moving-image prompt. Include subject action, camera move, pacing, and how light or atmosphere changes across the clip.');
    // The video backend the caller is aiming at may CAP its prompt and reject
    // anything longer outright (reactor.inc fast-h3: 800 characters), so a
    // richer description than the cap allows is unusable rather than merely
    // long. The clamp on the way out is the backstop.
    if (Number.isFinite(maxVideoPromptLength) && maxVideoPromptLength > 0) {
      rules.push(`- videoPrompt must be AT MOST ${maxVideoPromptLength} characters (characters, not words) — the target renderer REJECTS a longer prompt instead of trimming it. Spend the budget on the highest-value visible detail and motion; drop filler.`);
    }
    if (mediaKind === 'video' && frameCount > 1) {
      rules.push('- The frames are chronological. Infer motion from what changes between them; do not describe each frame separately.');
    }
  }

  return `You are a senior prompt engineer for generative image and video models.

You are looking at ${lookingAt}. Write the prompt(s) that would make a generator produce something like this — not a caption of the file, the actual render prompt.

Return ONLY valid JSON in this schema:
{
${fields.join('\n')}
}

Rules:
${rules.join('\n')}`;
}

/**
 * Parse the model's JSON into the requested prompt fields. Walks balanced
 * blocks so a CLI banner / schema echo does not win over the real object.
 */
export function parsePromptFromMediaJson(raw, targets) {
  const wantImage = targets.includes('image');
  const wantVideo = targets.includes('video');
  const { value, lastError } = extractJson(String(raw || ''), {
    shapePredicate: (v) => {
      if (!v || typeof v !== 'object') return false;
      if (wantImage && (typeof v.imagePrompt !== 'string' || isPlaceholderPrompt(v.imagePrompt))) return false;
      if (wantVideo && (typeof v.videoPrompt !== 'string' || isPlaceholderPrompt(v.videoPrompt))) return false;
      return (wantImage ? trimTo(v.imagePrompt, MAX_PROMPT_LEN) : true) && (wantVideo ? trimTo(v.videoPrompt, MAX_PROMPT_LEN) : true);
    },
  });
  if (!value) {
    throw new Error(lastError?.message || 'Invalid JSON in AI response');
  }

  // Some models still return imperative wrappers despite the content-only contract.
  const contentPrompt = (text) => trimTo(text, MAX_PROMPT_LEN)
    .replace(/^(?:please\s+)?(?:create|generate|render|make)\s+(?:(?:an?|the)\s+(?:image|video|picture|clip)\s+(?:of|showing|depicting)\s+)?/i, '').trim();
  const imagePrompt = wantImage ? contentPrompt(value.imagePrompt) : '';
  const videoPrompt = wantVideo ? contentPrompt(value.videoPrompt) : '';
  if (wantImage && (isPlaceholderPrompt(value.imagePrompt) || !imagePrompt)) {
    throw new Error('LLM returned an empty image prompt');
  }
  if (wantVideo && (isPlaceholderPrompt(value.videoPrompt) || !videoPrompt)) {
    throw new Error('LLM returned an empty video prompt');
  }

  return {
    ...(wantImage ? {
      imagePrompt,
      imageNegativePrompt: trimTo(value.imageNegativePrompt, MAX_PROMPT_LEN),
    } : {}),
    ...(wantVideo ? {
      videoPrompt,
      videoNegativePrompt: trimTo(value.videoNegativePrompt, MAX_PROMPT_LEN),
    } : {}),
    rationale: trimTo(value.rationale, MAX_REASON_LEN),
  };
}

const RUNTIMES_PAGE_BREADCRUMB = getNavPageForPath('/models/llms-runtimes')?.breadcrumb ?? 'the Runtimes page';
const SPLASH_VISION_DISABLED_MESSAGE =
  `Splash is currently running without vision. Open ${RUNTIMES_PAGE_BREADCRUMB} → Splash, stop Splash, choose Prepare, then Start again to enable image analysis.`;

async function assertSplashVisionReady(provider, selectedModel) {
  if (!isLocalSplashProvider(provider)) return;
  const origin = splashServingOrigin(provider);
  if (!origin) return;
  const port = Number(new URL(origin).port);
  const probe = await probeSplashEndpoint(selectedModel || undefined, port ? { port } : undefined).catch(() => null);
  if (probe?.state !== 'external') return;
  if (selectedModel && probe.model && probe.model !== selectedModel) {
    throw new ServerError(
      `Splash is currently serving "${probe.model}", not "${selectedModel}". Select "${probe.model}" or switch Splash's model in ${RUNTIMES_PAGE_BREADCRUMB} → Splash.`,
      { status: 400, code: 'SPLASH_MODEL_MISMATCH' },
    );
  }
  if (probe.vision === false) {
    throw new ServerError(SPLASH_VISION_DISABLED_MESSAGE, {
      status: 400,
      code: 'SPLASH_VISION_DISABLED',
    });
  }
}

function assertVisionProvider(provider) {
  if (!provider) {
    throw new ServerError('Provider not found', { status: 404, code: 'PROVIDER_NOT_FOUND' });
  }
  if (provider.enabled === false) {
    throw new ServerError(
      `Provider "${provider.name || provider.id}" is disabled — enable it in ${PROVIDERS_PAGE_BREADCRUMB} first`,
      { status: 400, code: 'PROVIDER_DISABLED' },
    );
  }
  if (provider.type === 'api') return;
  if (canShowImagesToolFree(provider)) return;
  throw new ServerError(
    `Provider "${provider.name || provider.id}" cannot inspect images in a restricted one-shot. Pick a vision-capable API model or a supported headless vision CLI (Claude Code, Codex, Grok, Antigravity). Interactive harnesses can execute tools and are not supported for this read-only action.`,
    { status: 400, code: 'NOT_VISION_CAPABLE' },
  );
}

async function resolveImagePath(filename) {
  const imagePath = resolveGalleryImage(filename);
  if (!imagePath) {
    throw new ServerError(`Gallery image not found: ${filename}`, {
      status: 400,
      code: 'GALLERY_IMAGE_NOT_FOUND',
    });
  }
  return { mediaKind: 'image', screenshots: [imagePath] };
}

async function sampleVideoFrames(videoPath, extractId) {
  const names = await extractEvaluationFrames(videoPath, extractId, MAX_FRAMES);
  const screenshots = names
    .map((name) => join(PATHS.videoThumbnails, name))
    .filter((p) => existsSync(p));
  if (!screenshots.length) {
    throw new ServerError(
      'Could not extract frames from this video (is ffmpeg installed?)',
      { status: 502, code: 'VIDEO_FRAMES_FAILED' },
    );
  }
  return { mediaKind: 'video', screenshots };
}

async function resolveVideoSource(videoId, expectedFilename) {
  if (!isValidVideoHistoryId(videoId)) {
    throw new ServerError('Invalid video id', { status: 400, code: 'VALIDATION_ERROR' });
  }
  const history = await loadHistory();
  const item = (Array.isArray(history) ? history : []).find((h) => h.id === videoId);
  if (!item) {
    throw new ServerError('Video not found', { status: 404, code: 'NOT_FOUND' });
  }
  if (expectedFilename && item.filename !== expectedFilename) {
    throw new ServerError('The gallery video has changed. Select it again before sending it to OpenAI.', {
      status: 409, code: 'NATIVE_VIDEO_SOURCE_CHANGED',
    });
  }
  const videoPath = safeUnder(PATHS.videos, item.filename);
  if (!videoPath || !existsSync(videoPath)) {
    throw new ServerError('Video file not found on disk', { status: 404, code: 'NOT_FOUND' });
  }
  return { videoPath, extractId: `pfm-${videoId}` };
}

// A mood-board video item (#4188) references its clip by on-disk FILENAME
// (`video:<file>.mp4` — see isVideoItemMediaKey), not by history id, so the
// board's analyze flow resolves a gallery video directly by filename instead
// of a history lookup. safeUnder guards traversal; the extension gate keeps
// this to actual clip files. The extraction id is STABLE (derived from the
// filename stem, like the id-based path's `pfm-<videoId>`) so re-analyzing
// the same clip overwrites its frames instead of accumulating new sets under
// data/video-thumbnails.
async function resolveVideoFilename(filename) {
  if (!VIDEO_EXT_RE.test(filename || '')) {
    throw new ServerError(`Not a gallery video filename: ${filename}`, {
      status: 400,
      code: 'VALIDATION_ERROR',
    });
  }
  const videoPath = safeUnder(PATHS.videos, filename);
  if (!videoPath || !existsSync(videoPath)) {
    throw new ServerError('Video file not found on disk', { status: 404, code: 'NOT_FOUND' });
  }
  const stem = filename.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_-]/g, '_');
  return { videoPath, extractId: `pfm-vf-${stem}` };
}

async function resolveUploadSource(filename) {
  const uploadPath = safeUnder(PATHS.uploads, filename);
  if (!uploadPath || !existsSync(uploadPath)) {
    throw new ServerError(`Upload not found: ${filename}`, {
      status: 400,
      code: 'UPLOAD_NOT_FOUND',
    });
  }
  if (IMAGE_EXT_RE.test(filename)) {
    return { mediaKind: 'image', screenshots: [uploadPath] };
  }
  if (VIDEO_EXT_RE.test(filename)) {
    return sampleVideoFrames(uploadPath, `pfm-up-${randomUUID()}`);
  }
  throw new ServerError(
    `Unsupported upload type "${extname(filename) || filename}" — use an image or video`,
    { status: 400, code: 'VALIDATION_ERROR' },
  );
}

async function resolvePromptFromMediaSource({ sourceKind, filename, videoId }) {
  if (sourceKind === 'image') return resolveImagePath(filename);
  if (sourceKind === 'video') {
    const { videoPath, extractId } = await (videoId ? resolveVideoSource(videoId) : resolveVideoFilename(filename));
    return sampleVideoFrames(videoPath, extractId);
  }
  if (sourceKind === 'upload') return resolveUploadSource(filename);
  throw new ServerError(`Unsupported sourceKind "${sourceKind}"`, {
    status: 400,
    code: 'VALIDATION_ERROR',
  });
}

async function runVision({ provider, model, effort, prompt, screenshots }) {
  const timeout = provider.timeout || VISION_TIMEOUT_MS;
  // A local Splash decode can spend the entire vision deadline at Claude's
  // implicit reasoning effort. Default this one-shot to low when unpinned.
  const defaultEffort = provider.type === 'cli' && !provider.effort
    && isClaudeProvider(provider) && isLocalSplashProvider(provider) ? 'low' : undefined;
  // Pin the selected route for both API and CLI. A fallback can silently disclose
  // the reference to another endpoint or hand an untrusted image to a full agent.
  const result = await runPromptThroughProvider({
    provider,
    prompt,
    source: 'media-prompt-from-media',
    model,
    effort: effort || defaultEffort,
    screenshots,
    // Leave local headless callers on the provider's progress-based clock.
    // Forwarding the inherited setting as an explicit override reinstates a wall limit.
    ...(usesLocalCliProgressTimeout(provider) ? {} : { timeout }),
    toolFree: true,
    allowFallback: false,
  }).catch((err) => {
    if (isContentRefusalError(err)) throw declinedMediaPrompt();
    const rawMsg = err?.message || 'Vision prompt failed';
    if (provider?.splashBacked === true && /does not support image inputs/i.test(rawMsg)) {
      throw new ServerError(SPLASH_VISION_DISABLED_MESSAGE, {
        status: 400,
        code: 'SPLASH_VISION_DISABLED',
      });
    }
    throw new ServerError(rawMsg, {
      status: 502,
      code: 'PROMPT_FROM_MEDIA_FAILED',
    });
  });
  const ranProvider = assertVisionRunUsedImages(result, provider);
  return { text: result.text, model: result.model || model, ranProvider };
}

export async function promptFromMedia({
  sourceKind,
  filename,
  videoId,
  targets,
  providerId,
  model,
  effort,
  maxVideoPromptLength,
}) {
  const wanted = [...new Set((Array.isArray(targets) ? targets : []).filter((t) => PROMPT_FROM_MEDIA_TARGETS.includes(t)))];
  if (!wanted.length) {
    throw new ServerError('Select at least one of image or video prompt', {
      status: 400,
      code: 'VALIDATION_ERROR',
    });
  }

  const provider = await getProviderById(providerId);
  assertVisionProvider(provider);
  const selectedModel = resolveEffectiveModel(provider, model) || '';
  await assertSplashVisionReady(provider, selectedModel);
  if (!selectedModel && provider.type === 'api') {
    throw new ServerError('Model is required', { status: 400, code: 'MODEL_REQUIRED' });
  }

  const { mediaKind, screenshots } = await resolvePromptFromMediaSource({
    sourceKind, filename, videoId,
  });

  const llmPrompt = buildPromptFromMediaPrompt({
    targets: wanted,
    mediaKind,
    frameCount: screenshots.length,
    maxVideoPromptLength,
  });

  const { text, model: ranModel, ranProvider } = await runVision({
    provider,
    model: selectedModel || undefined,
    effort,
    prompt: llmPrompt,
    screenshots,
  });

  return buildAnalysisResult({
    text, wanted, mediaKind, frameCount: screenshots.length, maxVideoPromptLength,
    providerId: ranProvider.id || provider.id, model: ranModel || selectedModel,
  });
}

export async function promptFromNativeVideo({ filename, videoId, targets, maxVideoPromptLength }, { signal } = {}) {
  const { videoPath } = await (videoId ? resolveVideoSource(videoId, filename) : resolveVideoFilename(filename));
  const prompt = buildPromptFromMediaPrompt({ targets, mediaKind: 'video', maxVideoPromptLength, nativeVideo: true });
  const text = await runOpenAiNativeVideo({ videoPath, prompt, signal });
  return buildAnalysisResult({
    text, wanted: targets, mediaKind: 'video', frameCount: 0, maxVideoPromptLength,
    providerId: 'openai', model: OPENAI_NATIVE_VIDEO_MODEL,
  });
}

function declinedMediaPrompt() {
  return new ServerError('The selected model declined to generate the requested media prompts. No prompts were created.', {
    status: 422, code: 'PROMPT_FROM_MEDIA_DECLINED',
  });
}

// Some CLI models return a successful exit with a plain-language refusal instead
// of an error envelope. Only classify leading refusal language after JSON fails;
// valid prompts can themselves quote dialogue or contain refusal vocabulary.
const DECLINED_RESPONSE = /^\s*(?:I(?:['’]m| am) sorry[,.!]?\s+)?I (?:can['’]t|cannot|won['’]t|will not|must decline to) (?:do that|help with (?:that|this)|provide (?:that|this|the requested)|generate (?:that|this|the requested)|comply|assist with (?:that|this))/i;

function buildAnalysisResult({ text, wanted, mediaKind, frameCount, maxVideoPromptLength, providerId, model }) {
  let parsed;
  try {
    parsed = parsePromptFromMediaJson(text || '', wanted);
  } catch {
    if (DECLINED_RESPONSE.test(text || '') || isContentRefusalError({ message: text })) {
      throw declinedMediaPrompt();
    }
    // A JSON parser error can quote the reference's private description. Log
    // only the response length, never excerpts of the model's reply.
    const message = 'The selected model returned an invalid media prompt instead of the expected JSON.';
    console.warn(`⚠️ media-prompt-from-media [${providerId}/${model || 'default'}] parse failed (response size: ${(text || '').length} chars)`);
    throw new ServerError(message, { status: 502, code: 'PROMPT_FROM_MEDIA_BAD_JSON' });
  }

  // Same contract as the prompt refiner: instruct, then clamp, then SAY the
  // prompt was cut — a silent trim reads as the model losing detail.
  const { text: videoPrompt, truncated: videoPromptTruncated } = clampToCharLimit(
    parsed.videoPrompt, maxVideoPromptLength,
  );

  return {
    ...parsed,
    ...(parsed.videoPrompt ? { videoPrompt, videoPromptTruncated } : {}),
    mediaKind,
    frameCount,
    targets: wanted,
    providerId,
    model,
  };
}
