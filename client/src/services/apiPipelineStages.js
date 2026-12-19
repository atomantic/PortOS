/** Client API for Pipeline text and visual stages, stage metadata, and progress streams. */

import { request } from './apiCore.js';
import {
  PIPELINE_STAGE_IDS,
  PIPELINE_STAGE_LABELS,
  PIPELINE_TAB_STAGE_IDS,
  TEXT_STAGE_IDS,
} from '../../../server/lib/pipeline/pipelineStages.js';

// Stage IDs come from the browser-safe server/lib/pipeline/pipelineStages.js leaf.
// `nouns` is a UI-only pseudo-stage: it has no server stage record + no LLM
// template, and its actions wrap existing endpoints (extract scenes + the
// generic image gen API). It appears in PIPELINE_TAB_STAGES so it gets a tab
// between Prose and Comic Pages, but it's NOT in server TEXT_STAGE_IDS — so
// auto-run text chain skips it and POST /stages/nouns/generate would 400.
export const PIPELINE_TEXT_STAGES = TEXT_STAGE_IDS;
const PIPELINE_UI_STAGES = Object.freeze(['nouns']);
export const PIPELINE_STAGES = Object.freeze([
  ...PIPELINE_STAGE_IDS, ...PIPELINE_UI_STAGES,
]);

// Compatibility aliases for the service's established client-facing names.
export const PIPELINE_TAB_STAGES = PIPELINE_TAB_STAGE_IDS;
export { PIPELINE_STAGE_LABELS };

// The stage that conventionally feeds each text-stage target — mirrors the
// server's DEFAULT_FORWARD_SOURCE (server/services/pipeline/textStages.js).
// The text-stage source picker pre-checks these so the common forward flow
// needs no clicks, while still letting any populated stage be a backport source.
export const PIPELINE_DEFAULT_FORWARD_SOURCE = Object.freeze({
  prose: ['idea'],
  comicScript: ['prose'],
  teleplay: ['prose'],
});

export const PIPELINE_STAGE_STATUS_LABEL = Object.freeze({
  empty: 'Not started',
  generating: 'Generating…',
  ready: 'Ready',
  edited: 'Edited',
  'needs-review': 'Needs review',
  error: 'Error',
});

export const PIPELINE_STAGE_STATUS_COLOR = Object.freeze({
  empty: 'text-gray-500',
  generating: 'text-port-accent',
  ready: 'text-port-success',
  edited: 'text-port-warning',
  'needs-review': 'text-port-warning',
  error: 'text-port-error',
});

// ---- Stage operations ----
export const getPipelineStageRecovery = (issueId, stageId, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/stages/${encodeURIComponent(stageId)}/recovery`, options);
export const recoverPipelineStage = (issueId, stageId, revision, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/stages/${encodeURIComponent(stageId)}/recover`, {
    method: 'POST', body: JSON.stringify({ revision }), ...options,
  });

export const generatePipelineStage = (issueId, stageId, opts = {}, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/stages/${encodeURIComponent(stageId)}/generate`, {
    method: 'POST',
    body: JSON.stringify(opts),
    ...options,
  });

// SSE progress stream for the generate call above (#3393). Attaching OPENS the
// channel server-side, so the caller can subscribe before (or alongside) the
// POST without racing it. Path only — feed it to `useSseProgress`.
export const pipelineStageProgressUrl = (issueId, stageId) =>
  `/api/pipeline/issues/${encodeURIComponent(issueId)}/stages/${encodeURIComponent(stageId)}/generate/progress`;

export const generatePipelineVisualImage = (issueId, stageId, opts, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/stages/${encodeURIComponent(stageId)}/visual`, {
    method: 'POST',
    body: JSON.stringify(opts),
    ...options,
  });

// Restore a prior `runHistory` snapshot as the active text-stage state. The
// server snapshots the just-replaced version into runHistory automatically,
// so restoring is reversible by clicking another snapshot. `options` accepts
// `{ silent: true }` so callers that wrap the call in `useAsyncAction` (which
// toasts on throw) don't double-toast when the request fails.
export const restorePipelineStageVersion = (issueId, stageId, runId, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/stages/${encodeURIComponent(stageId)}/restore`, {
    method: 'POST',
    body: JSON.stringify({ runId }),
    ...options,
  });

// Auto-fill the storyboards stage's scenes[] from the issue's prose or
// teleplay text stage. `from` defaults server-side to 'teleplay'. Pass
// `force: true` to replace existing hand-curated scenes.
export const extractPipelineStoryboardScenes = (issueId, { from, providerOverride, modelOverride, force } = {}, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/stages/storyboards/extract-scenes`, {
    method: 'POST',
    body: JSON.stringify({ from, providerOverride, modelOverride, force }),
    ...options,
  });

// Auto-fill the comicPages stage's pages[] by deterministically parsing the
// issue's stages.comicScript.output (Marvel/DC-format markdown). Pass
// `force: true` to replace existing hand-curated pages.
export const extractPipelineComicPages = (issueId, { force } = {}, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/stages/comicPages/extract-pages`, {
    method: 'POST',
    body: JSON.stringify({ force }),
    ...options,
  });

// Run canon extraction (characters/places/objects) against an issue's prose,
// comicScript, or teleplay stage output and merge the result into the series'
// linked universe. Auto-extract fires after prose; this lets the writer re-run
// it (e.g. after a provider failure) with a chosen provider/model, or pull in
// minor entities introduced only in script-stage panel directions / dialogue
// cues. `providerOverride`/`model` override the series' configured LLM for this
// run so the user can keep trying models until extraction succeeds. Returns
// { universe, issue, canonExtraction, failures, extracted: { characters, places,
// objects }, sourceStage, truncated } — `canonExtraction` is the persisted
// outcome marker; `failures` lists kinds that threw; `truncated` is true when
// the corpus exceeded the server's 200K-char extract cap and was clamped.
export const extractPipelineCanonFromScript = (issueId, stageId, { providerOverride, model } = {}, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/stages/${encodeURIComponent(stageId)}/extract-canon`, {
    method: 'POST',
    body: JSON.stringify({ providerOverride, model }),
    ...options,
  });

// Strictly-prose-grounded description backfill. `targets` is `[{ id, kind }]`
// (kind = 'character' | 'place' | 'object') — the nouns lacking a description.
// Returns `{ universe, issue, descGaps, report }`; `report.none` lists nouns the
// prose can't describe (the manuscript-quality red flag), `report.filled` the
// count written. Unlike extract, this never invents — a blank stays blank.
export const describePipelineCanonFromProse = (issueId, stageId, { providerOverride, model, targets } = {}, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/stages/${encodeURIComponent(stageId)}/describe-canon`, {
    method: 'POST',
    body: JSON.stringify({ providerOverride, model, targets }),
    ...options,
  });

// Render a full comic page (multi-panel layout in one image) — the default
// for cloud image models (Codex / Google), draft-quality for local models.
// Server persists the returned jobId on stages.comicPages.pages[pageIndex].
// Returns { jobId, mode, prompt, pageIndex, issue, stage }.
export const generatePipelineComicPage = (issueId, pageIndex, opts = {}, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/stages/comicPages/pages/${encodeURIComponent(pageIndex)}/render`, {
    method: 'POST',
    body: JSON.stringify(opts),
    ...options,
  });

// AI prompt-refine + image-to-image re-render for a small correction to an
// already-rendered comic page (issue #1534). `opts.instruction` is the user's
// free-text change; the server adjusts the page's stored render prompt and
// re-renders i2i from the page's existing image, persisting the new jobId +
// adjusted prompt on the matching variant slot. Pass `target` ('proof'|'final')
// to force a variant; absent → server refines the final render when present,
// else the proof. Returns { jobId, mode, prompt, pageIndex, variant, changes,
// runId, providerId, issue, stage }.
export const refinePipelineComicPageRender = (issueId, pageIndex, opts = {}, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/stages/comicPages/pages/${encodeURIComponent(pageIndex)}/refine-render`, {
    method: 'POST',
    body: JSON.stringify(opts),
    ...options,
  });

// Render the issue's front cover. Pass `coverScript` to render a not-yet-
// saved concept (the route persists it back to stages.comicPages.cover so
// the next reload reflects what was rendered). Server folds in series
// name, issue number, issue title, and style notes — caller only owns the
// cover-concept text. Returns { jobId, mode, prompt, cover, issue, stage }.
export const generatePipelineComicCover = (issueId, opts = {}, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/stages/comicPages/cover/render`, {
    method: 'POST',
    body: JSON.stringify(opts),
    ...options,
  });

// Render the issue's back cover. Same flow as the front cover wrapper above
// but body field is `backCoverScript` and the persisted slot is
// stages.comicPages.backCover. Server enforces an illustration-only prompt
// (no masthead, no text). Returns { jobId, mode, prompt, backCover, issue, stage }.
export const generatePipelineComicBackCover = (issueId, opts = {}, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/stages/comicPages/back-cover/render`, {
    method: 'POST',
    body: JSON.stringify(opts),
    ...options,
  });

// Ask the LLM to propose front + back cover concepts for one comic issue.
// `opts.target` ('cover' | 'backCover' | 'both', default 'both') gates which
// slot(s) get seeded when `commit: true` — the UI button on each card sends
// its own target so the user can regenerate one card's concept without
// touching the other. Seeds only blank scripts; never clobbers a user edit.
// Returns { coverConcept, backCoverConcept, target, seeded, … }; the
// `issue` and `stage` fields are only populated when `commit: true` (the
// preview-only path returns them as null).
export const generatePipelineComicCoverConcepts = (issueId, opts = {}, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/cover-concepts/generate`, {
    method: 'POST',
    body: JSON.stringify(opts),
    ...options,
  });

// Volume (season) cover render. Persists in-flight slot on
// series.seasons[].cover via the season write tail.
// Returns { jobId, mode, prompt, coverScript, season, series, variant, fromProof }.
export const generatePipelineVolumeCover = (seriesId, seasonId, opts = {}, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/seasons/${encodeURIComponent(seasonId)}/cover/render`, {
    method: 'POST',
    body: JSON.stringify(opts),
    ...options,
  });

// Volume back-cover render — same shape, lands on season.backCover.
export const generatePipelineVolumeBackCover = (seriesId, seasonId, opts = {}, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/seasons/${encodeURIComponent(seasonId)}/back-cover/render`, {
    method: 'POST',
    body: JSON.stringify(opts),
    ...options,
  });

// Ask the LLM to propose front + back cover concepts for the volume.
// Pass { commit: true } to also seed `season.cover.script` /
// `season.backCover.script` when those slots are currently blank (the
// server never clobbers a user edit). Returns the proposed text plus the
// updated season + series records.
export const generatePipelineVolumeCoverConcepts = (seriesId, seasonId, opts = {}, options = {}) =>
  request(`/pipeline/series/${encodeURIComponent(seriesId)}/seasons/${encodeURIComponent(seasonId)}/cover-concepts/generate`, {
    method: 'POST',
    body: JSON.stringify(opts),
    ...options,
  });

// Patch one comic page's raw markdown — the server re-parses panels from the
// edited rawText so subsequent renders still get a structured prompt.
// Returns { issue, stage, page }.
export const updatePipelineComicPage = (issueId, pageIndex, { rawText } = {}, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/stages/comicPages/pages/${encodeURIComponent(pageIndex)}`, {
    method: 'PATCH',
    body: JSON.stringify({ rawText }),
    ...options,
  });

// Render a single storyboard scene as a video clip (one t2v call against
// the scene's existing description + style). Independent of the
// episode-video stitch — use this when you want to preview a scene before
// committing the whole episode render.
// Server persists the resulting jobId on stages.storyboards.scenes[index]
// .sceneVideoJobId. Returns { jobId, prompt, sceneIndex, issue, stage }.
export const generatePipelineSceneVideo = (issueId, sceneIndex, opts = {}, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/stages/storyboards/scenes/${encodeURIComponent(sceneIndex)}/video`, {
    method: 'POST',
    body: JSON.stringify(opts),
    ...options,
  });

// Render the start-frame image for a single shot inside a storyboard scene.
// Server persists the resulting jobId on
// stages.storyboards.scenes[sceneIndex].shots[shotIndex].startFrameJobId.
export const generatePipelineShotStartFrame = (issueId, sceneIndex, shotIndex, opts = {}, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/stages/storyboards/scenes/${encodeURIComponent(sceneIndex)}/shots/${encodeURIComponent(shotIndex)}/render`, {
    method: 'POST',
    body: JSON.stringify(opts),
    ...options,
  });

// LLM-driven refinement of a single comic panel's description into a
// richer image-gen prompt. Uses the pipeline-comic-panel-image-prompt
// stage with neighboring-panel continuity context. Server persists the
// refined description on the panel and returns { panel, page, issue,
// stage, runId, changes, providerId }.
export const refinePipelineComicPanelPrompt = (issueId, pageIndex, panelIndex, opts = {}, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/stages/comicPages/pages/${encodeURIComponent(pageIndex)}/panels/${encodeURIComponent(panelIndex)}/refine-prompt`, {
    method: 'POST',
    body: JSON.stringify(opts),
    ...options,
  });

// LLM-driven refinement of a single storyboard scene's description into a
// richer image-gen prompt. Mirror of refinePipelineComicPanelPrompt.
export const refinePipelineSceneImagePrompt = (issueId, sceneIndex, opts = {}, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/stages/storyboards/scenes/${encodeURIComponent(sceneIndex)}/refine-prompt`, {
    method: 'POST',
    body: JSON.stringify(opts),
    ...options,
  });

// Non-destructive N-candidate variant of the panel refine: returns
// `count` alternative image-gen prompts WITHOUT mutating the panel
// description (issue #904). Resolves to { candidates, requested, pageIndex,
// panelIndex } where each candidate is { prompt, changes, runId, ... }.
export const generatePipelineComicPanelImagePrompts = (issueId, pageIndex, panelIndex, opts = {}, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/stages/comicPages/pages/${encodeURIComponent(pageIndex)}/panels/${encodeURIComponent(panelIndex)}/image-prompts`, {
    method: 'POST',
    body: JSON.stringify(opts),
    ...options,
  });

// Non-destructive N-candidate variant for a storyboard scene (issue #904).
// Resolves to { candidates, requested, sceneIndex }.
export const generatePipelineSceneImagePrompts = (issueId, sceneIndex, opts = {}, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/stages/storyboards/scenes/${encodeURIComponent(sceneIndex)}/image-prompts`, {
    method: 'POST',
    body: JSON.stringify(opts),
    ...options,
  });

// ---- Auto-run text chain ----
export const startPipelineAutoRunText = (issueId, opts = {}, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/auto-run-text`, {
    method: 'POST',
    body: JSON.stringify(opts),
    ...options,
  });

export const cancelPipelineAutoRunText = (issueId, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/auto-run-text/cancel`, {
    method: 'POST',
    ...options,
  });

export const pipelineAutoRunSseUrl = (issueId) =>
  `/api/pipeline/issues/${encodeURIComponent(issueId)}/auto-run-text/progress`;
