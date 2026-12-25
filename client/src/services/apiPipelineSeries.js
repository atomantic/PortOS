/** Client API for Pipeline series, issues, volumes, arc planning, and exports. */

import { request, rawFetch, queryString } from './apiCore.js';
import { fetchExportDownload } from './apiDownload.js';

export const getPipelineConfig = (options = {}) => request('/pipeline/config', options);

// ---- Series ----
// `options` lets a caller suppress request()'s auto-toast with `{ silent: true }`
// (e.g. an optional join that should fail quietly) — see AGENTS.md.
export { listPipelineSeriesNames } from './apiNavNames.js';
export const listPipelineSeriesSummaries = (options = {}) => request('/pipeline/series/summaries', options);
export const listPipelineSeries = (options = {}) => request('/pipeline/series', options);
export const getPipelineSeries = (id, options = {}) => request(`/pipeline/series/${encodeURIComponent(id)}`, options);
export const createPipelineSeries = (data, options = {}) => request('/pipeline/series', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options,
});
export const updatePipelineSeries = (id, patch, requestOptions = {}) => request(`/pipeline/series/${encodeURIComponent(id)}`, {
  method: 'PATCH',
  body: JSON.stringify(patch),
  ...requestOptions,
});

export const setPipelineArcFieldLock = (id, field, locked, requestOptions = {}) =>
  request(`/pipeline/series/${encodeURIComponent(id)}/arc-fields/${encodeURIComponent(field)}/lock`, {
    method: 'PATCH',
    body: JSON.stringify({ locked }),
    ...requestOptions,
  });
export const deletePipelineSeries = (id, options = {}) => request(`/pipeline/series/${encodeURIComponent(id)}`, {
  method: 'DELETE',
  ...options,
});

// `requestOptions` flows to apiCore.request — pass `{ silent: true }` when the
// title-logo action provides its own progress and error feedback.
export const generateSeriesTitleLogo = (id, opts = {}, requestOptions = {}) =>
  request(`/pipeline/series/${encodeURIComponent(id)}/generate-title-logo`, {
    method: 'POST',
    body: JSON.stringify(opts),
    ...requestOptions,
  });

// Multi-concept series ideation (#2180): invent SEVERAL distinct candidate
// concepts (name / logline / premise / shape + craft facets) from a universe
// under an anti-generic banlist. Returns `{ candidates: [...], banlist,
// rationale }` WITHOUT persisting — the New Series form presents the candidates
// for user pick; the chosen one pre-fills the form. `opts` may carry
// `{ count, providerId, model }`.
export const generateSeriesConcepts = (universeId, opts = {}, requestOptions = {}) =>
  request('/pipeline/series/generate-concept', {
    method: 'POST',
    body: JSON.stringify({ universeId, ...opts }),
    ...requestOptions,
  });

// Voice discovery (#2179): write the same scene beat in several distinct
// registers so the author picks the series voice by ear. Returns
// `{ candidates: [{ register, label, passage, note }] }` WITHOUT persisting —
// the picked passage is committed via the ordinary series PATCH
// (styleGuide.voiceExemplars).
export const discoverSeriesVoice = (id, opts = {}, requestOptions = {}) =>
  request(`/pipeline/series/${encodeURIComponent(id)}/discover-voice`, {
    method: 'POST',
    body: JSON.stringify(opts),
    ...requestOptions,
  });

// Cap comes from the server leaf so the client input and the sanitizer can't drift.
export { TITLE_LOGO_MAX as SERIES_TITLE_LOGO_MAX } from '../../../server/lib/story/storyArcLimits.js';

// ---- Issues ----
export const listPipelineIssues = (seriesId, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/issues`, options);

// The most recently edited issues across every series, `{ items, total }`; `status` is a comma list of issue statuses.
export const listRecentPipelineIssues = ({ limit, status } = {}, options = {}) =>
  request(`/pipeline/issues${queryString({ sort: 'updated', limit, status })}`, options);

export const createPipelineIssue = (seriesId, data, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/issues`, {
    method: 'POST',
    body: JSON.stringify(data),
    ...options,
  });

export const getPipelineIssue = (id, options = {}) => request(`/pipeline/issues/${encodeURIComponent(id)}`, options);

export const updatePipelineIssue = (id, patch, requestOptions = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
    ...requestOptions,
  });

export const deletePipelineIssue = (id, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(id)}`, { method: 'DELETE', ...options });

export const createPipelineSeason = (seriesId, data, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/seasons`, {
    method: 'POST',
    body: JSON.stringify(data),
    ...options,
  });

export const updatePipelineSeason = (seriesId, seasonId, patch, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/seasons/${encodeURIComponent(seasonId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
    ...options,
  });

// Body: { reassignTo: <seasonId> | null }. Omitting reassignTo un-groups
// every child issue.
export const deletePipelineSeason = (seriesId, seasonId, { reassignTo } = {}, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/seasons/${encodeURIComponent(seasonId)}`, {
    method: 'DELETE',
    body: JSON.stringify({ reassignTo: reassignTo ?? null }),
    ...options,
  });

// ---- Arc planning (Phase 3) ----
// Returns { arc, seasons, runId, providerId, model, committed, series }.
// commit:true persists arc + seasons to the series in one shot.
export const generatePipelineArcOverview = (seriesId, { providerOverride, modelOverride, commit } = {}, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/arc/generate`, {
    method: 'POST',
    body: JSON.stringify({ providerOverride, modelOverride, commit }),
    ...options,
  });

// Returns { season, episodes, runId, providerId, model, committed, createdIssues }.
// commit:true creates one issue per episode with seasonId + arcPosition set.
export const generatePipelineSeasonEpisodes = (seriesId, seasonId, { providerOverride, modelOverride, commit } = {}, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/seasons/${encodeURIComponent(seasonId)}/episodes/generate`, {
    method: 'POST',
    body: JSON.stringify({ providerOverride, modelOverride, commit }),
    ...options,
  });

// Returns { issues, runId, providerId, model }. Empty issues[] = clean.
export const verifyPipelineArc = (seriesId, { providerOverride, modelOverride } = {}, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/arc/verify`, {
    method: 'POST',
    body: JSON.stringify({ providerOverride, modelOverride }),
    ...options,
  });

// Deep verify pass for a single volume / season. Complements verifyPipelineArc:
// the arc pass is cross-volume + synopsis-depth; this pass is volume-scoped
// and goes to beat depth for issues whose stages.idea.output is populated.
// Returns { issues, runId, providerId, model, seasonId }. Empty issues[] = clean.
export const verifyPipelineVolume = (seriesId, seasonId, { providerOverride, modelOverride } = {}, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/seasons/${encodeURIComponent(seasonId)}/verify`, {
    method: 'POST',
    body: JSON.stringify({ providerOverride, modelOverride }),
    ...options,
  });

// Auto-resolve verification findings — server runs an LLM pass that rewrites
// the arc + volume/season outlines to address every finding, then persists.
// Pass `findings: [...]` to resolve only that subset; omit to re-verify and
// resolve everything. Returns { series, applied, notes, findings, runId, ... }.
export const resolvePipelineArcIssues = (seriesId, { findings, providerOverride, modelOverride } = {}, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/arc/resolve-issues`, {
    method: 'POST',
    body: JSON.stringify({ findings, providerOverride, modelOverride }),
    ...options,
  });

// Back-derive arc + bible + a single-volume restructure from the series' EXISTING
// issue manuscripts. Read-only preview the UI shows for review/edit. Returns
// { arc, volume, bible, issues, derivedSeasons, runId, providerId, model }.
export const derivePipelineArcFromManuscript = (seriesId, { providerOverride, modelOverride } = {}, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/arc/derive-from-manuscript`, {
    method: 'POST',
    body: JSON.stringify({ providerOverride, modelOverride }),
    ...options,
  });

// Apply the (edited) derive preview — writes bible, collapses to one volume,
// reassigns issues, seeds per-issue synopses. No LLM re-run. Pass the confirmed
// { arc, bible, volume, issues } proposal. Returns { series, volumeId, issueCount }.
export const commitPipelineArcFromManuscript = (seriesId, proposal = {}, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/arc/derive-from-manuscript/commit`, {
    method: 'POST',
    body: JSON.stringify(proposal),
    ...options,
  });

// ---- Volume beat-sheet bulk generator ----
// Sequential idea-stage run across every issue in a volume. `mode` is
// 'skip-existing' (default) or 'regenerate-all'. Returns
// { runId, alreadyRunning, sseUrl } — subscribe via pipelineVolumeBeatsSseUrl
// to stream per-issue progress.
export const startPipelineVolumeBeats = (seriesId, seasonId, { mode, providerOverride, modelOverride } = {}, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/seasons/${encodeURIComponent(seasonId)}/generate-beats`, {
    method: 'POST',
    body: JSON.stringify({ mode, providerOverride, modelOverride }),
    ...options,
  });

export const cancelPipelineVolumeBeats = (seriesId, seasonId, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/seasons/${encodeURIComponent(seasonId)}/generate-beats/cancel`, {
    method: 'POST',
    ...options,
  });

export const pipelineVolumeBeatsSseUrl = (seriesId, seasonId) =>
  `/api/pipeline/series/${encodeURIComponent(seriesId)}/seasons/${encodeURIComponent(seasonId)}/generate-beats/progress`;

// Download the trade-paperback PDF for one volume.
export const fetchVolumePdf = (seriesId, seasonId, { size } = {}) => {
  const qs = size ? `?size=${encodeURIComponent(size)}` : '';
  return fetchExportDownload(
    rawFetch(`/pipeline/series/${encodeURIComponent(seriesId)}/seasons/${encodeURIComponent(seasonId)}/volume.pdf${qs}`, { timeoutMs: 0 }),
    'volume.pdf',
  );
};

export const fetchComicPdf = (issueId) =>
  fetchExportDownload(rawFetch(`/pipeline/issues/${encodeURIComponent(issueId)}/comic.pdf`, { timeoutMs: 0 }), 'comic.pdf');

// Prose-series export downloads (#2181, #17102). Fetched rather than linked so a
// refusal (409 no drafted prose, 5xx) surfaces as a structured error on the page
// instead of a silently canceled browser download. The server reads the persisted
// per-series export settings, so callers gate on the form being saved.
export const PROSE_EXPORT_NO_CONTENT = 'PIPELINE_PROSE_EXPORT_NO_CONTENT';
const proseExportFetchers = {
  md: (id) => fetchExportDownload(rawFetch(`/pipeline/series/${encodeURIComponent(id)}/export/manuscript.md`, { timeoutMs: 0 }), 'manuscript.md'),
  epub: (id) => fetchExportDownload(rawFetch(`/pipeline/series/${encodeURIComponent(id)}/export/book.epub`, { timeoutMs: 0 }), 'book.epub'),
  pdf: (id) => fetchExportDownload(rawFetch(`/pipeline/series/${encodeURIComponent(id)}/export/interior.pdf`, { timeoutMs: 0 }), 'interior.pdf'),
};

export const fetchProseExport = (seriesId, kind) => {
  const fetcher = proseExportFetchers[kind];
  if (!fetcher) throw new Error(`Unknown export kind: ${kind}`);
  return fetcher(seriesId);
};
