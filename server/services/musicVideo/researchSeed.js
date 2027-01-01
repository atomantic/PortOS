/**
 * Research and seed (#14822): a research agent finds real photos of a shot's subject, which PortOS downloads as the shot's research references.
 *
 * Research and seed (#14822): a research agent the director picks (provider,
 * model, effort) searches the web for real photos of a shot's subject; PortOS
 * downloads the image files itself and puts them on the shot as research
 * references (`scene.researchReferences`), which lead its frame conditioning.
 *
 * Containment: the agent reads untrusted web pages. A provider with an enforced
 * web-only mode runs in it (web search and page reading, no other tool, saved
 * args and execution options dropped); any other agent CLI keeps its tools.
 * The agent prompt carries only the director's subject text. Its
 * answer is reduced to http(s) URLs; nothing it read or wrote (titles,
 * captions, page text) reaches an image or video model, and the reference label
 * is the director's own subject. Downloads go through the SSRF-guarded public
 * fetch with private hosts blocked, and only decodable images are kept.
 * Shots (`scene.researchReferences`) and roster cameos (#14821) share the run.
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CANCEL_ALREADY_TERMINAL } from '../../lib/cancelResponse.js';
import { CREATIVE_LATITUDE_ADDITION, withCreativeLatitude } from '../../lib/creative/creativeLatitude.js';
import { ServerError } from '../../lib/errorHandler.js';
import { execGit } from '../../lib/execGit.js';
import { extractJson } from '../../lib/jsonExtract.js';
import { isWebOnlyOneShotProvider } from '../../lib/provider/providerVendors.js';
import { PROVIDER_TYPES } from '../../lib/aiToolkit/constants.js';
import { MUSIC_VIDEO_RESEARCH_REFERENCE_LIMIT } from '../../lib/musicVideo/musicVideoConditioning.js';
import { MUSIC_VIDEO_CAMEO_MAX_REFERENCES, findMusicVideoCameo } from '../../lib/musicVideo/musicVideoCameos.js';
import { runCancellablePrompt } from '../cancellablePrompt.js';
import { musicVideoEvents } from './events.js';
import { mutateProjectRecord } from './projects/projects.js';
import { requireProject } from './requireProject.js';

const RESEARCH_SEED_DEFAULT_COUNT = 3;
const RUN_TIMEOUT_MS = 10 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 20000;
const DOWNLOAD_MAX_BYTES = 15 * 1024 * 1024;
const MIN_EDGE_PX = 256;
const MAX_EDGE_PX = 1536;
const MAX_CANDIDATES = 12;
// Without a stopping rule an agent on a rare subject hunts until RUN_TIMEOUT_MS,
// and a print-mode CLI loses its whole answer when killed. Advisory, not enforced:
// agy overshot it in a replay but still answered at half the run budget.
const MAX_LOOKUPS = 20;
// Wikimedia and other hosts refuse requests without a descriptive agent.
const DOWNLOAD_HEADERS = { 'User-Agent': 'PortOS-research-seed/1.0 (reference photo import)', Accept: 'image/*' };

export const deps = {
  resolve: async (args) => (await import('../promptRunner.js')).resolveProviderAndModel(args),
  run: async (args) => (await import('../promptRunner.js')).runPromptThroughProvider(args),
  fetchImage: async (url, options) => (await import('../../lib/safeUrlFetch.js')).fetchPublicBinary(url, options),
  saveImage: async (buffer) => (await import('../imageGen/local.js')).saveUploadedGalleryImage(buffer.toString('base64')),
  sharp: async () => (await import('sharp')).default,
};

const running = new Map();

function describeRun({ runId, target, status }) {
  return { runId, ...target, status };
}

export function listActiveResearch(projectId) {
  return [...(running.get(projectId)?.values() ?? [])].map(describeRun);
}

export function cancelResearch(projectId, runId) {
  const active = running.get(projectId);
  if (!active?.size) return false;
  if (!runId && active.size > 1) {
    throw new ServerError('Choose the research run to cancel.', {
      status: 409, code: 'RESEARCH_RUN_REQUIRED', context: { runs: listActiveResearch(projectId) },
    });
  }
  const run = runId ? active.get(runId) : active.values().next().value;
  if (!run) return false;
  if (run.status === 'saving') return CANCEL_ALREADY_TERMINAL;
  run.status = 'cancelling';
  run.controller.abort();
  return { ok: true, ...describeRun(run) };
}

/** The exact prompt the research agent receives: fixed instructions plus the director's subject. */
function researchSeedPrompt(subject, count) {
  return [
    `Search the web for real photographs of: ${subject}`,
    '',
    `Find ${count} photos that show this subject accurately, best first, plus a few spares in case a download fails.`,
    '- Each must be a genuine photograph: no illustration, drawing, AI-generated image, 3D render, collage or meme.',
    '- The subject is clearly visible, large in frame and not cropped off; one subject per photo; no text or watermark over it.',
    '- Vary the angle between photos when you can (side, three-quarter, front).',
    '- Prefer openly licensed sources such as Wikimedia Commons, then reputable references (breed clubs, museums, manufacturers).',
    '- Give the direct URL of the image file itself (ending in .jpg, .jpeg, .png or .webp where possible) that downloads without a login, ideally 800 to 2000 pixels on the long side, and the URL of the page it appears on.',
    '',
    'PortOS downloads and checks every link you return and drops any that fail, so do not download, open or measure the images yourself. List spares instead.',
    `Use at most ${MAX_LOOKUPS} searches and page fetches in total, then reply with what you have. A short list is a good answer for a rare subject, and an empty list is a good answer when you found nothing.`,
    '',
    `Reply with only this JSON, at most ${MAX_CANDIDATES} entries: {"images":[{"imageUrl":"<direct image file URL>","pageUrl":"<page URL>"}]}`,
  ].join('\n');
}

const httpUrl = (value) => {
  if (typeof value !== 'string' || value.length > 2000) return null;
  let url;
  try { url = new URL(value.trim()); } catch { return null; }
  return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
};

/** The agent's answer reduced to unique `{ imageUrl, pageUrl }` http(s) pairs, in its order. */
function parseResearchCandidates(text) {
  const { value } = extractJson(String(text || ''), { shapePredicate: (v) => Array.isArray(v?.images) });
  if (!Array.isArray(value?.images)) return [];
  const seen = new Set();
  const out = [];
  for (const entry of value.images) {
    const imageUrl = httpUrl(entry?.imageUrl);
    if (!imageUrl || seen.has(imageUrl)) continue;
    seen.add(imageUrl);
    out.push({ imageUrl, pageUrl: httpUrl(entry?.pageUrl) });
    if (out.length >= MAX_CANDIDATES) break;
  }
  return out;
}

/** Download one candidate into the gallery, or null when it is not a usable photo. */
async function importCandidate({ imageUrl, pageUrl }, signal) {
  const fetched = await deps.fetchImage(imageUrl, { timeoutMs: DOWNLOAD_TIMEOUT_MS, maxBytes: DOWNLOAD_MAX_BYTES, blockPrivate: true, throwOnUnsafe: false, headers: DOWNLOAD_HEADERS, signal })
    .catch(() => null);
  signal.throwIfAborted();
  if (!fetched?.buffer?.length || /^(text|application\/(json|xml|xhtml))/i.test(fetched.contentType || '')) return null;
  const sharp = await deps.sharp();
  const meta = await sharp(fetched.buffer, { limitInputPixels: 96e6 }).metadata().catch(() => null);
  if (!meta?.width || !meta?.height || Math.min(meta.width, meta.height) < MIN_EDGE_PX) return null;
  const png = await sharp(fetched.buffer, { limitInputPixels: 96e6 }).rotate()
    .resize({ width: MAX_EDGE_PX, height: MAX_EDGE_PX, fit: 'inside', withoutEnlargement: true }).png().toBuffer().catch(() => null);
  if (!png) return null;
  signal.throwIfAborted();
  const saved = await deps.saveImage(png).catch(() => null);
  return saved?.filename ? { imageId: saved.filename, sourceUrl: imageUrl, pageUrl, addedAt: new Date().toISOString() } : null;
}

async function resolveResearchProvider({ providerId, model }, hasHostControl) {
  const { provider, selectedModel } = await deps.resolve({ providerId, model: model || undefined });
  if (!provider) {
    throw new ServerError('The selected provider is unavailable.', { status: 400, code: 'NO_PROVIDER' });
  }
  // A direct API run is a bare chat completion with no search tool: it could only guess URLs.
  if (provider.type === PROVIDER_TYPES.API) {
    throw new ServerError(`Provider '${provider.id}' is a direct API model with no web search. Pick an agent CLI that can search the web, such as Claude Code, Codex, Gemini or Grok.`, { status: 422, code: 'RESEARCH_NEEDS_WEB_SEARCH' });
  }
  // The agent runs with tools (at least web search), so it needs host control.
  if (hasHostControl !== true) {
    throw new ServerError(`Provider '${provider.id}' searches the web with its tools, so research needs host control: an operator session, or a local connection when no password is set.`, { status: 403, code: 'HOST_CONTROL_FORBIDDEN' });
  }
  return { provider, selectedModel };
}

/**
 * Run the research agent for `subject` and import up to `count` photos into the
 * gallery. Resolves to `{ images: [{ imageId, sourceUrl, pageUrl, addedAt }], runId, providerId, model }`.
 * Pass `resolved` when the caller already checked the provider.
 */
async function researchSubjectImages({ subject, count = RESEARCH_SEED_DEFAULT_COUNT, effort, executionOptions, resolved, signal }) {
  const { provider, selectedModel } = resolved;
  signal.throwIfAborted();
  const cwd = await mkdtemp(join(tmpdir(), 'portos-research-'));
  let result;
  try {
    // `codex exec` needs a repo by default. The scratch directory supplies one.
    await execGit(['init', '--quiet'], cwd).catch((err) => {
      console.warn(`⚠️ Research scratch git init failed: ${err.message}`);
    });
    result = await runCancellablePrompt(deps.run, {
      provider, model: selectedModel, effort: effort || undefined,
      // Decided from the resolved record, never from the request.
      ...(isWebOnlyOneShotProvider(provider) ? { webOnly: true } : { executionOptions }),
      prompt: withCreativeLatitude(researchSeedPrompt(subject, count)), source: 'music-video-research-seed', allowFallback: false, cwd, timeout: RUN_TIMEOUT_MS,
    }, signal);
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
  const candidates = parseResearchCandidates(result?.text);
  const images = [];
  for (const candidate of candidates) {
    if (images.length >= count) break;
    signal.throwIfAborted();
    const image = await importCandidate(candidate, signal);
    if (image) images.push(image);
  }
  return { images, candidates: candidates.length, runId: result?.runId || null, providerId: provider.id, model: result?.model || selectedModel || null };
}

/** Put imported photos on the shot; a shot with its own reference picks sends them too, first. */
function addResearchReferences(project, sceneId, subject, images) {
  const scene = (project.scenes || []).find((s) => s.sceneId === sceneId);
  if (!scene) throw new ServerError('Scene not found', { status: 404, code: 'NOT_FOUND' });
  const existing = Array.isArray(scene.researchReferences) ? scene.researchReferences : [];
  const added = images.slice(0, Math.max(0, MUSIC_VIDEO_RESEARCH_REFERENCE_LIMIT - existing.length))
    .map((image) => ({ id: `mvr-research-${randomUUID().slice(0, 8)}`, subject, ...image }));
  const patch = { researchReferences: [...existing, ...added] };
  if (Array.isArray(scene.frameReferenceIds)) patch.frameReferenceIds = [...added.map((ref) => ref.id), ...scene.frameReferenceIds];
  return { patch, added };
}

const emit = (payload) => musicVideoEvents.emit('research-seed', payload);

/**
 * Shared run for a shot or a cameo: `target` names it in events (`{ sceneId }`
 * or `{ cameoId }`), `room` is how many photos it can still hold, and
 * `save(images)` stores the imported photos, resolving to `{ project, added }`.
 * `preview` answers with the prompt the agent would get; otherwise the run
 * continues in the background, settles as a `research-seed` event carrying the
 * saved project, and this answers `{ status: 'running' }`.
 */
async function startResearch({ projectId, target, what, room, limit, input, hasHostControl, save }) {
  const subject = input.subject.trim();
  const count = Math.min(input.count || RESEARCH_SEED_DEFAULT_COUNT, Math.max(room, 0));
  const bare = researchSeedPrompt(subject, count || RESEARCH_SEED_DEFAULT_COUNT);
  const sentPrompt = withCreativeLatitude(bare);
  // Everything after the subject line is PortOS's own instruction block (#11317).
  const promptAdditions = [{ id: 'research-seed-instructions', label: 'Research instructions', text: bare.split('\n').slice(2).join('\n') }, CREATIVE_LATITUDE_ADDITION];
  if (input.preview) return { status: 'preview', sentPrompt, promptAdditions };
  if (count < 1) throw new ServerError(`This ${what} already has ${limit} photos. Remove one first.`, { status: 409, code: 'RESEARCH_FULL' });
  const id = target.sceneId ?? target.cameoId;
  const assertAvailable = () => {
    const holder = listActiveResearch(projectId).find((run) => run.sceneId === target.sceneId && run.cameoId === target.cameoId);
    if (holder) throw new ServerError(`Research is already running for this ${what}.`, { status: 409, code: 'RESEARCH_RUNNING', context: { runId: holder.runId } });
  };
  assertAvailable();
  const resolved = await resolveResearchProvider(input, hasHostControl);
  // Provider resolution yields, so another request may have claimed this target.
  assertAvailable();
  const controller = new AbortController();
  const { signal } = controller;
  const run = { runId: randomUUID(), target, controller, status: 'running' };
  const active = running.get(projectId) ?? new Map();
  active.set(run.runId, run);
  running.set(projectId, active);
  const label = `${what} ${id} of ${projectId}`;
  const event = { projectId, ...target, runId: run.runId, subject };
  emit({ ...event, status: 'running' });
  void (async () => {
    let outcome;
    try {
      const found = await researchSubjectImages({ ...input, subject, count, resolved, signal });
      signal.throwIfAborted();
      if (!found.images.length) {
        throw new ServerError(found.candidates ? `None of the ${found.candidates} photos the agent found could be downloaded as images.` : 'The agent found no photo links.', { code: 'RESEARCH_EMPTY' });
      }
      // Once filing starts, let the existing project mutation finish as one operation.
      run.status = 'saving';
      const { project, added } = await save(subject, found.images);
      console.log(`🔎 Research and seed: ${added} photo(s) for ${label}`);
      outcome = { status: 'done', added, project };
    } catch (err) {
      if (signal.aborted) outcome = { status: 'canceled' };
      else {
        if (err?.code === 'RESEARCH_EMPTY') console.log(`⏭️ Research and seed found nothing usable for ${label}: ${err.message}`);
        else console.error(`❌ Research and seed failed for ${label}: ${err?.message}`);
        outcome = { status: 'failed', error: String(err?.message || 'Research failed').slice(0, 300) };
      }
    } finally {
      active.delete(run.runId);
      if (!active.size) running.delete(projectId);
    }
    emit({ ...event, ...outcome });
  })().catch((err) => console.error(`❌ Research and seed completion event failed: ${err?.message}`));
  return { ...describeRun(run), sentPrompt, promptAdditions };
}

/** Research and seed for one shot: the photos land on `scene.researchReferences`. */
export async function startSceneResearch(projectId, sceneId, input, { hasHostControl = false } = {}) {
  const project = await requireProject(projectId);
  const scene = (project.scenes || []).find((s) => s.sceneId === sceneId);
  if (!scene) throw new ServerError('Scene not found', { status: 404, code: 'NOT_FOUND' });
  return startResearch({
    projectId, target: { sceneId }, what: 'shot', limit: MUSIC_VIDEO_RESEARCH_REFERENCE_LIMIT,
    room: MUSIC_VIDEO_RESEARCH_REFERENCE_LIMIT - (scene.researchReferences?.length || 0), input, hasHostControl,
    save: async (subject, images) => {
      const { applySceneUpdate } = await import('./projects/projectsLogic.js');
      let added = [];
      const outcome = await mutateProjectRecord(projectId, (current) => {
        const next = addResearchReferences(current, sceneId, subject, images);
        added = next.added;
        return applySceneUpdate(current, sceneId, next.patch);
      });
      return { project: outcome.project, added: added.length };
    },
  });
}

/** Research and seed for a roster cameo (#14821): the photos join its reference photos. */
export async function startCameoResearch(projectId, cameoId, input, { hasHostControl = false } = {}) {
  const project = await requireProject(projectId);
  const cameo = findMusicVideoCameo(project, cameoId);
  if (!cameo) throw new ServerError('Cameo not found', { status: 404, code: 'NOT_FOUND' });
  return startResearch({
    projectId, target: { cameoId }, what: 'cameo', limit: MUSIC_VIDEO_CAMEO_MAX_REFERENCES,
    room: MUSIC_VIDEO_CAMEO_MAX_REFERENCES - (cameo.references?.length || 0), input, hasHostControl,
    save: async (_subject, images) => {
      const { addCameoReferences } = await import('./cameos.js');
      const before = (cameo.references || []).length;
      await addCameoReferences(projectId, cameoId, images.map((image) => ({ ...image, source: 'research' })));
      const saved = await requireProject(projectId);
      return { project: saved, added: Math.max(0, (findMusicVideoCameo(saved, cameoId)?.references?.length ?? before) - before) };
    },
  });
}
