/**
 * Client API wrapper for Code Animation: briefs, prompts, generation gallery, provider jobs,
 * frame-exact export, package download and Production settings.
 *
 * Code Animation: host-contract options, LLM-written briefs from a universe, universe-styled prompt
 * building, a persistent generation gallery with poster thumbnails, provider jobs, frame-exact export,
 * portable package download, and opt-in Production project settings, immutable candidate/accepted
 * source imports, brief handoff paged run history, and bounded production stage runs (start, cancel,
 * resume).
 */

import { request, uploadBody } from './apiCore.js';
import { createBlenderFilmApi } from './apiBlenderFilm.js';

// `kind` narrows to films or source packages; `sort: 'updated'` returns the most recently edited head (`limit` rows
// plus the filtered `total`) and takes no cursor.
// `rating` ('good' | 'bad') keeps the page to productions the user rated that way.
export const listCodeAnimationProjects = ({ cursor, signal, limit = 50, kind, sort, rating } = {}) =>
  request(`/code-animation/projects?${new URLSearchParams({ limit, ...(cursor ? { cursor } : {}), ...(kind ? { kind } : {}), ...(sort ? { sort } : {}), ...(rating ? { rating } : {}) })}`, { signal, silent: true });
export const createCodeAnimationProject = (input, options) => request('/code-animation/projects', { method: 'POST', body: JSON.stringify(input), ...options });
export const getCodeAnimationProject = (id, options) => request(`/code-animation/projects/${encodeURIComponent(id)}`, options);
export const deleteCodeAnimationProject = (id, options) => request(`/code-animation/projects/${encodeURIComponent(id)}`, { method: 'DELETE', ...options });
export const updateCodeAnimationProject = (id, input, options) => request(`/code-animation/projects/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(input), ...options });
export const importCodeAnimationPackage = (id, pkg, options) => request(`/code-animation/projects/${encodeURIComponent(id)}/import`, { method: 'POST', body: JSON.stringify(pkg), ...options });
export const acceptCodeAnimationSource = (id, revisionId, options) => request(`/code-animation/projects/${encodeURIComponent(id)}/accept`, { method: 'POST', body: JSON.stringify({ revisionId }), ...options });
export const getCodeAnimationProjectBrief = (id, options) => request(`/code-animation/projects/${encodeURIComponent(id)}/brief`, options);
export const getCodeAnimationRevisionPackage = (id, revisionId, options) => request(`/code-animation/projects/${encodeURIComponent(id)}/revisions/${encodeURIComponent(revisionId)}/package`, options);
export const listCodeAnimationProjectHistory = (id, { cursor, signal, limit = 50 } = {}) =>
  request(`/code-animation/projects/${encodeURIComponent(id)}/history?${new URLSearchParams({ limit, ...(cursor ? { cursor } : {}) })}`, { signal, silent: true });

// Code Animation — build an LLM prompt for a procedurally coded animation film
// styled by a universe (plus mood board, references, audio), and optionally run
// it on a provider to get the film's HTML. `options` is forwarded to the
// request helper so callers owning their error UI can pass `{ silent: true }`.

export const getCodeAnimationOptions = (options) => request('/code-animation/options', options);

export const listCodeAnimationTasks = (options) => request('/code-animation/tasks', options);

export const startCodeAnimationTask = (input, options) => request('/code-animation/tasks', {
  method: 'POST',
  body: JSON.stringify(input),
  ...options,
});

export const renderAsciiImageLoop = (filename, options) => request('/code-animation/presets/ascii-image-loop', {
  method: 'POST',
  body: JSON.stringify({ filename }),
  ...options,
});

// The vendored three.js modules (path + source) a three-renderer preview inlines.
export const getCodeAnimationThreeVendor = (options) => request('/code-animation/vendor/three', options);

// Ask a model to WRITE the brief from the chosen universe's bible and canon cast.
export const generateCodeAnimationBrief = (input, options) => request('/code-animation/brief', {
  method: 'POST',
  body: JSON.stringify(input),
  ...options,
});

export const buildCodeAnimationPrompt = (brief, options) => request('/code-animation/prompt', {
  method: 'POST',
  body: JSON.stringify(brief),
  ...options,
});

export const startCodeAnimationGeneration = (brief, options) => request('/code-animation/generate', {
  method: 'POST',
  body: JSON.stringify(brief),
  ...options,
});

export const cancelCodeAnimationGeneration = (id, options) => request(`/code-animation/generate/${encodeURIComponent(id)}/cancel`, {
  method: 'POST',
  ...options,
});

// `rating` ('good' | 'bad') keeps the page to generations the user rated that way.
export const listCodeAnimationJobPage = ({ cursor, signal, limit = 50, rating = null } = {}) =>
  request(`/code-animation/jobs?${new URLSearchParams({ limit, ...(cursor ? { cursor } : {}), ...(rating ? { rating } : {}) })}`,
    { signal, silent: true });

// `version` is the poster's mtime from the jobs page; the server caches each URL forever.
export const codeAnimationPosterUrl = (id, version) =>
  `/api/code-animation/jobs/${encodeURIComponent(id)}/poster?v=${encodeURIComponent(version)}`;

// Resolves { posterVersion } once captured (null when the page drew nothing); captures run one at a time.
export const requestCodeAnimationPoster = (id, options) =>
  request(`/code-animation/jobs/${encodeURIComponent(id)}/poster`, { method: 'POST', ...options });

// Its HTML and poster go to the system Trash; Media History exports stay.
export const deleteCodeAnimationJob = (id, options) =>
  request(`/code-animation/jobs/${encodeURIComponent(id)}`, { method: 'DELETE', ...options });

export const getCodeAnimationJob = (id, options) =>
  request(`/code-animation/generate/${encodeURIComponent(id)}`, options);

export const getCodeAnimationPackage = (id, options) =>
  request(`/code-animation/${encodeURIComponent(id)}/package`, options);

// Queue a frame-exact MP4 export; returns { jobId, notes }. Progress streams
// from /api/html-composition/:jobId/events.
export const exportCodeAnimation = (id, options) => request(`/code-animation/${encodeURIComponent(id)}/export`, {
  method: 'POST',
  ...options,
});

// Cancel a queued/running export; the renderer removes its partial output.
export const cancelCodeAnimationExport = (exportJobId, options) => request(`/html-composition/${encodeURIComponent(exportJobId)}/cancel`, {
  method: 'POST',
  ...options,
});

export const preflightCodeAnimationProject = (id, options) => request(`/code-animation/projects/${encodeURIComponent(id)}/preflight`, options);

// Contained production execution (#9388): capability report, operator tool
// paths, and the on-demand adversarial containment check.
export const startCodeAnimationStageRun = (id, input, options) => request(`/code-animation/projects/${encodeURIComponent(id)}/stage-runs`, { method: 'POST', body: JSON.stringify(input ?? {}), ...options });
export const cancelCodeAnimationStageRun = (id, runId, options) => request(`/code-animation/projects/${encodeURIComponent(id)}/stage-runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST', ...options });
export const getCodeAnimationExecution = (options) => request('/code-animation/execution', options);
export const findCodeAnimationBlender = (options) => request('/code-animation/execution/blender-candidates', options);
export const updateCodeAnimationExecutionTools = (tools, options) => request('/code-animation/execution/tools', { method: 'PUT', body: JSON.stringify(tools), ...options });
// Blender as one agent would start it; no provider means the active one. Reading starts nothing, checking runs Blender.
export const getAgentBlender = (provider, options) => request(`/code-animation/execution/agent-blender${provider ? `?${new URLSearchParams({ provider })}` : ''}`, options);
export const checkAgentBlender = (provider, options) => request('/code-animation/execution/agent-blender', { method: 'POST', body: JSON.stringify({ provider: provider || undefined }), ...options });
export const probeCodeAnimationExecution = (options) => request('/code-animation/execution/probe', { method: 'POST', ...options });

// Explicit production workflows. Preview and final use the stored soundtrack artifact.

export const getCodeAnimationBlenderStarter = options => request('/code-animation/packages/starter/blender', options);

// Production acceptance (#9392): the accepted output with live freshness, side-by-side run
// evidence, and explicit promotion of one passing run.
export const getCodeAnimationAcceptance = (id, options) => request(`/code-animation/projects/${encodeURIComponent(id)}/acceptance`, options);
export const acceptCodeAnimationOutput = (id, runId, options) => request(`/code-animation/projects/${encodeURIComponent(id)}/accepted-output`, { method: 'POST', body: JSON.stringify({ runId }), ...options });

// Film style grammar catalog (#10253). The list is the picker projection; the
// full record carries each native move's "fits content like" examples.
export const listFilmStyles = (options) => request('/film-styles', options);
export const getFilmStyle = (id, options) => request(`/film-styles/${encodeURIComponent(id)}`, options);

// Render a soundtrack for a finished animation with a local music engine,
// without re-running the animation. body: { prompt, engine, modelId?,
// instrumentalOnly } → the job's `soundtrack` record (watch `mediaJobId`).
export const generateCodeAnimationSoundtrack = (id, body, options) => request(`/code-animation/${encodeURIComponent(id)}/soundtrack`, {
  method: 'POST',
  body: JSON.stringify(body),
  ...options,
});
// The soundtrack track a coded score saves its take onto (created on first use).
export const ensureCodeAnimationSoundtrackTrack = (id, options) => request(`/code-animation/${encodeURIComponent(id)}/soundtrack/track`, {
  method: 'POST',
  ...options,
});

// Standalone Production film projects and the shared film-panel transport.
// A film from a published Blender model (turntable, assembly, controls, close-ups, reference). Starts no job; answers the film.
export const createShowcaseFilm = (modelId, options = {}) =>
  request('/code-animation/films/showcase', { method: 'POST', body: JSON.stringify({ modelId }), ...options });

export const codeAnimationFilmApi = createBlenderFilmApi(id => `/code-animation/films/${encodeURIComponent(id)}/blender`);

export const createFilm = (input, options) => request('/code-animation/films', { method: 'POST', body: JSON.stringify(input), ...options });
export const patchFilm = (id, input, options) => request(`/code-animation/films/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(input), ...options });
export const attachAudio = (id, input, options) => request(`/code-animation/films/${encodeURIComponent(id)}/audio`, { method: 'POST', body: JSON.stringify(input), ...options });
export const promoteFilm = (id, input, options = {}) => request(`/code-animation/films/${encodeURIComponent(id)}/promote`, { method: 'POST', body: JSON.stringify(input), ...options });
/** Saves one shot's current final to Media History and resolves to its history row. */
export const publishFilmShot = (id, shotId, options = {}) =>
  request(`/code-animation/films/${encodeURIComponent(id)}/shots/${encodeURIComponent(shotId)}/publish`, { method: 'POST', ...options });

export const importProductionFilmBundle = (file, options = {}) => request('/code-animation/films/import-bundle', { ...options, method: 'POST', body: uploadBody(file, file.name) });
export const trustImportedFilmSource = (id, options = {}) => request(`/code-animation/films/${encodeURIComponent(id)}/trust-imported-source`, { ...options, method: 'POST', body: JSON.stringify({ acknowledgeLocalExecution: true }) });
export const listProductionFilmHistory = (id, options = {}) => request(`/code-animation/films/${encodeURIComponent(id)}/video-history`, options);
