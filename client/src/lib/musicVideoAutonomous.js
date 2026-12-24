// Fully-autonomous Music Video — client half.
//
// Fully-autonomous Music Video, client half: re-exports the server stage vocabulary
// (`AUTONOMOUS_STAGES`, checkpoint ids, default tools/limits, `autonomousMedium`), the
// status/checkpoint labels, and owns the start form's `emptyAutonomousDraft` /
// `autonomousRequestFromDraft` mapping (including the Suno form options and `isSunoModelValid`) plus
// `autonomousStageRows(run)` and `isAutonomousLive(run)` for the run panel, and
// `autopilotDraftFromParams` / `autopilotParamsFromDraft` for the music-video-autopilot Schedule
// settings form.
//
// Re-exports the server's stage vocabulary and brief normalizer (a dependency-light leaf) and owns the
// start form's draft ↔ wire mapping and the run's display helpers.

import { musicVideoMediaMode } from '../../../server/lib/musicVideo/musicVideoMediaPolicy.js';
import { llmStagesDraftFrom, llmStagesFromDraft } from './musicVideoAutomation.js';

import {
  autonomousAttentionLink, describeAutonomousWait,
  AUTONOMOUS_MAINTENANCE_STEP,
  AUTONOMOUS_DEFAULT_LIMITS, AUTONOMOUS_DEFAULT_TOOLS, AUTONOMOUS_LIVE_STATUSES, AUTONOMOUS_SONG_SOURCES, AUTONOMOUS_STAGES,
  ORCHESTRATOR_CHECKPOINTS, SUNO_MODEL_PATTERN,
  normalizeLocalMusicOptions, normalizeOrchestrator,
} from '../../../server/lib/musicVideo/musicVideoAutonomous.js';

export { AUTONOMOUS_MAINTENANCE_STEP };

export const AUTONOMOUS_SONG_SOURCE_LABELS = Object.freeze({
  suno: 'Suno (PortOS Browser)',
  local: 'Local engine (Music Studio)',
});

export { AUTONOMOUS_AUTO_APPROVE_STAGES, AUTONOMOUS_LIMIT_BOUNDS, AUTONOMOUS_TARGET_DURATION, ORCHESTRATOR_CHECKPOINTS, isOrchestratedRun, AUTONOMOUS_CHECKPOINT_IDS, AUTONOMOUS_SONG_SOURCES, LOCAL_MUSIC_CODE_LANGUAGES, LOCAL_MUSIC_CODE_LANGUAGE_LABELS, LOCAL_MUSIC_TYPES, LOCAL_MUSIC_TYPE_LABELS, SUNO_LIMITS, SUNO_VOCAL_GENDERS, autonomousMedium, describeAutonomousWait } from '../../../server/lib/musicVideo/musicVideoAutonomous.js';

export const AUTONOMOUS_CHECKPOINT_LABELS = Object.freeze({
  ...Object.fromEntries(AUTONOMOUS_STAGES.map((stage) => [stage.id, stage.label])),
  cast: 'Cast & Sets',
  stills: 'Stills',
});

// Production review stages the run may approve itself (`brief.autoApprove`).
export const AUTONOMOUS_AUTO_APPROVE_LABELS = Object.freeze({ art: 'Art', storyboard: 'Storyboard', proof: 'Proof' });

// How the orchestrator's decisions read on the run panel.
export const ORCHESTRATOR_VERDICT_LABELS = Object.freeze({ approve: 'Approved', revise: 'Sent back', retake: 'Retake', noted: 'Notes' });

export const emptyAutonomousDraft = () => ({
  prompt: '',
  mediaMode: 'code-images-video',
  authoring: { providerId: '', model: '', effort: '' },
  songSource: AUTONOMOUS_SONG_SOURCES[0],
  targetDurationSec: '',
  // Start on this project's song instead of making one ('' = make a new song).
  fromProjectId: '',
  localFallback: false,
  localMusic: {
    type: 'model',
    engine: '',
    language: 'strudel',
  },
  instrumental: false,
  tools: [...AUTONOMOUS_DEFAULT_TOOLS],
  models: {},
  guidance: '',
  budget: '',
  maxGenerations: String(AUTONOMOUS_DEFAULT_LIMITS.maxGenerations),
  checkpoints: [],
  moodBoardId: '',
  characterStyleId: '',
  // Suno's Advanced-form options; blank leaves that control as Suno has it.
  suno: { excludeStyles: '', vocalGender: '', model: '', maxMode: '' },
  // A provider/model/effort per LLM stage (`{ [stage]: llmDraft }`; absent = the direction LLM).
  llmStages: {},
  // Review & revise the lyric draft with a second pass.
  lyricsReview: false,
  // Transcribe the song to MIDI after analysis so planning reads its parts, hits and chords.
  transcribeMidi: false,
  // Make (and, when orchestrated, check) every still, then wait for me before any video.
  stopBeforeVideo: false,
  runMode: 'checkpoints',
  orchestrator: { providerId: '', model: '', effort: '' },
  maxReviewAttempts: String(AUTONOMOUS_DEFAULT_LIMITS.maxReviewAttempts),
});

/** A blank model is fine (Suno's current one); anything else must name a version such as v6. */
export const isSunoModelValid = (model) => !String(model || '').trim() || SUNO_MODEL_PATTERN.test(String(model).trim());

// The draft's Suno options as the request's `suno` object, or null when none is set.
function sunoRequestFromDraft(suno = {}) {
  const excludeStyles = String(suno.excludeStyles || '').trim();
  const model = String(suno.model || '').trim();
  const out = {
    ...(excludeStyles ? { excludeStyles } : {}),
    ...(suno.vocalGender ? { vocalGender: suno.vocalGender } : {}),
    ...(model ? { model } : {}),
    ...(suno.maxMode === 'on' || suno.maxMode === 'off' ? { maxMode: suno.maxMode === 'on' } : {}),
  };
  return Object.keys(out).length ? out : null;
}

const optionalInt = (raw) => {
  const n = Number.parseInt(raw, 10);
  return Number.isInteger(n) ? n : undefined;
};

/** The checkpoints a run on an existing song never reaches. */
export const REUSED_SONG_SKIPPED_CHECKPOINTS = Object.freeze(['lyrics', 'song']);

/** The start request for a draft: blank optional fields are omitted so the server defaults apply. */
export function autonomousRequestFromDraft(draft, { providerId, model, effort } = {}) {
  const budget = Number.parseFloat(draft.budget);
  const maxGenerations = optionalInt(draft.maxGenerations);
  const suno = draft.songSource === 'suno' ? sunoRequestFromDraft(draft.suno) : null;
  const localMusic = (draft.songSource === 'local' || draft.localFallback) ? normalizeLocalMusicOptions(draft.localMusic) : null;
  const llmStages = llmStagesFromDraft(draft.llmStages);
  const orchestrated = draft.runMode === 'orchestrated' && !!draft.orchestrator?.providerId;
  const maxReviewAttempts = orchestrated ? optionalInt(draft.maxReviewAttempts) : undefined;
  const limits = { ...(maxGenerations ? { maxGenerations } : {}), ...(maxReviewAttempts ? { maxReviewAttempts } : {}) };
  const models = Object.fromEntries(Object.entries(draft.models || {})
    .filter(([id, value]) => draft.tools.includes(id) && typeof value === 'string' && value.trim())
    .map(([id, value]) => [id, value.trim()]));
  return {
    prompt: draft.prompt.trim(),
    mediaMode: draft.mediaMode,
    ...(draft.authoring?.providerId && draft.authoring?.model ? { authoring: {
      providerId: draft.authoring.providerId, model: draft.authoring.model,
      ...(draft.authoring.effort ? { effort: draft.authoring.effort } : {}),
    } } : {}),
    songSource: draft.songSource,
    localFallback: draft.songSource === 'suno' && draft.localFallback === true,
    ...(localMusic ? { localMusic } : {}),
    instrumental: draft.instrumental === true,
    ...(suno ? { suno } : {}),
    tools: draft.tools,
    ...(Object.keys(models).length ? { models } : {}),
    ...(draft.guidance.trim() ? { guidance: draft.guidance.trim() } : {}),
    budgetUsd: Number.isFinite(budget) && budget >= 0 ? budget : null,
    ...(Object.keys(limits).length ? { limits } : {}),
    // The orchestrator clears every review point itself, so it pauses at none;
    // a reused song writes no lyrics and makes no song, so those never pause.
    checkpoints: orchestrated ? [] : draft.fromProjectId ? draft.checkpoints.filter((id) => !REUSED_SONG_SKIPPED_CHECKPOINTS.includes(id)) : draft.checkpoints,
    ...(draft.fromProjectId ? { fromProjectId: draft.fromProjectId } : {}),
    ...(!draft.fromProjectId && draft.targetDurationSec ? { targetDurationSec: Number(draft.targetDurationSec) } : {}),
    ...(orchestrated ? { orchestrator: {
      providerId: draft.orchestrator.providerId,
      ...(draft.orchestrator.model ? { model: draft.orchestrator.model } : {}),
      ...(draft.orchestrator.effort ? { effort: draft.orchestrator.effort } : {}),
    } } : {}),
    ...(draft.moodBoardId ? { moodBoardId: draft.moodBoardId } : {}),
    ...(draft.characterStyleId ? { characterStyleId: draft.characterStyleId } : {}),
    ...(llmStages ? { llmStages } : {}),
    ...(draft.lyricsReview === true ? { lyricsReview: true } : {}),
    ...(draft.transcribeMidi === true ? { transcribeMidi: true } : {}),
    ...(draft.stopBeforeVideo === true ? { stopBeforeVideo: true } : {}),
    ...(providerId ? { providerId, ...(model ? { model } : {}), ...(effort ? { effort } : {}) } : {}),
  };
}

/** One display row per stage of a run: its label, state and (when failed) the error. */
export function autonomousStageRows(run) {
  if (!run) return [];
  // Only a live run in this server process still waits out a hold (stop, cancel and a restart end it).
  const waits = run.status === 'running' && !run.interrupted;
  return AUTONOMOUS_STAGES.map((stage) => {
    const state = run.stages?.[stage.id] || {};
    const current = run.stage === stage.id;
    const step = state.step === AUTONOMOUS_MAINTENANCE_STEP && !waits ? null : state.step || null;
    return { id: stage.id, label: stage.label, status: state.status || 'pending', current, error: state.error || null, step };
  });
}

const ORCHESTRATOR_CHECKPOINT_LABELS = Object.fromEntries(ORCHESTRATOR_CHECKPOINTS.map((c) => [c.id, c.label]));

/** The orchestrator's decisions, newest first, as display rows. */
export function orchestratorReviewRows(run) {
  return (run?.orchestration?.reviews || []).slice().reverse().map((review) => ({
    id: review.id,
    checkpoint: ORCHESTRATOR_CHECKPOINT_LABELS[review.checkpoint] || review.checkpoint,
    verdict: review.verdict,
    verdictLabel: ORCHESTRATOR_VERDICT_LABELS[review.verdict] || review.verdict,
    score: Number.isFinite(review.score) ? review.score : null,
    notes: review.notes || '',
    changes: review.changes || [],
    issues: review.issues || [],
    measured: !review.route,
    at: review.at || null,
  }));
}

/** The stages whose output stays viewable on the run panel, in pipeline order. */
export const AUTONOMOUS_VIEWABLE_STAGES = Object.freeze(['brief', 'lyrics', 'style', 'song']);

/** What the Lyrics stage is doing right now when it reviews its draft (`stages.lyrics.step`). */
export const AUTONOMOUS_LYRICS_STEP_LABELS = Object.freeze({
  draft: 'Writing the lyric draft',
  review: 'Reviewing and revising the lyrics',
});

/** What the Song stage is doing right now (the server's `stages.song.step`). */
export const AUTONOMOUS_SONG_STEP_LABELS = Object.freeze({
  opening: 'Opening Suno in the PortOS Browser',
  generating: 'Generating the song on Suno',
  exporting: 'Exporting the WAV',
  validating: 'Validating the audio',
  importing: 'Importing into the music library',
  'pick-take': 'Waiting for you to pick the song to download',
});

/** What the Produce stage is doing once production is done (the server's `stages.produce.step`). */
export const AUTONOMOUS_PRODUCE_STEP_LABELS = Object.freeze({
  'text-check': 'Checking the overlay text',
  rendering: 'Rendering final video',
  'final-review': 'The orchestrator is watching the final video',
  'final-revision': 'Revising the sections the orchestrator flagged',
});

/**
 * What a completed stage produced, read-only: `[{ key, label, text?, href? }]`
 * (empty when the stage stored nothing). A text field carries `multiline` when
 * it should keep its line breaks (lyrics).
 */
export function autonomousStageOutput(run, stageId) {
  const out = run?.output || {};
  const fields = [];
  const add = (key, label, text, extra = {}) => {
    if (typeof text === 'string' && text.trim()) fields.push({ key, label, text, ...extra });
  };
  if (stageId === 'brief') {
    add('title', 'Title', out.title);
    add('musicalDescription', 'Musical description', out.musicalDescription);
    add('concept', 'Visual concept', out.concept?.prompt);
  } else if (stageId === 'lyrics') {
    add('lyrics', out.lyricsDraft ? 'Lyrics (revised)' : 'Lyrics', out.lyrics, { multiline: true });
    add('lyricsReviewNotes', 'Review notes', out.lyricsReviewNotes);
    add('lyricsDraft', 'First draft', out.lyricsDraft, { multiline: true });
  } else if (stageId === 'style') {
    add('sunoStyle', 'Suno style prompt', out.sunoStyle);
    add('conceptStyle', 'Visual style', out.concept?.style);
    if (out.moodBoardId) fields.push({ key: 'moodBoard', label: 'Mood board', href: `/mood-boards/${encodeURIComponent(out.moodBoardId)}`, text: out.moodBoard?.name || 'Open mood board' });
  } else if (stageId === 'song') {
    add('songSource', 'Source', out.songSource === 'reused' ? 'Existing song' : out.songSource ? AUTONOMOUS_SONG_SOURCE_LABELS[out.songSource] || out.songSource : null);
    add('songFallbackReason', 'Why Suno was skipped', out.songFallbackReason);
    add('sunoSongIds', 'Suno song ids', Array.isArray(out.sunoSongIds) ? out.sunoSongIds.join(', ') : null, { mono: true });
  }
  return fields;
}

/** True while the run can still move (or be nudged): the project page keeps its panel prominent. */
export const isAutonomousLive = (run) => !!run && AUTONOMOUS_LIVE_STATUSES.includes(run.status);

// A scheduled run in one of these states holds the schedule: every later fire declines until it is cleared.
const SCHEDULE_BLOCKING = new Set(['awaiting-approval', 'needs-human', 'stopped']);

/**
 * The project the Autonomous run schedule is parked on, as `{ projectId, name, status, link, summary }`,
 * or null. Reads a full project (socket event) or a list summary (`runStatus` / `runOrigin`).
 */
export function scheduledRunBlocker(project) {
  const run = project?.autonomousRun;
  const status = run?.status ?? project?.runStatus;
  const origin = run?.brief?.origin?.kind ?? project?.runOrigin;
  if (!project?.id || origin !== 'schedule' || !SCHEDULE_BLOCKING.has(status)) return null;
  const shown = run || { status };
  return { projectId: project.id, name: project.name, status, link: autonomousAttentionLink(project.id, shown), summary: describeAutonomousWait(project.name, shown) };
}

/** The Schedule-card form's draft for a saved `taskMetadata.musicVideoAutopilot` (the prompt comes from a Brain idea, so there is none). */
export function autopilotDraftFromParams(params) {
  const p = params && typeof params === 'object' ? params : {};
  const { prompt: _prompt, ...base } = emptyAutonomousDraft();
  return {
    ...base,
    mediaMode: musicVideoMediaMode(p),
    authoring: { ...base.authoring, ...(p.authoring || {}) },
    songSource: AUTONOMOUS_SONG_SOURCES.includes(p.songSource) ? p.songSource : base.songSource,
    localFallback: p.localFallback === true,
    localMusic: {
      type: p.localMusic?.type || 'model',
      engine: p.localMusic?.engine || '',
      language: p.localMusic?.language || 'strudel',
    },
    instrumental: p.instrumental === true,
    targetDurationSec: p.targetDurationSec != null ? String(p.targetDurationSec) : '',
    tools: Array.isArray(p.tools) ? [...p.tools] : base.tools,
    models: { ...(p.models || {}) },
    guidance: p.guidance || '',
    budget: p.budgetUsd != null ? String(p.budgetUsd) : '',
    maxGenerations: String(p.limits?.maxGenerations ?? AUTONOMOUS_DEFAULT_LIMITS.maxGenerations),
    checkpoints: Array.isArray(p.checkpoints) ? [...p.checkpoints] : [],
    autoApprove: p.standingGrant && Array.isArray(p.autoApprove) ? [...p.autoApprove] : [],
    orchestrator: { ...base.orchestrator, ...(p.standingGrant ? p.orchestrator : null) },
    moodBoardId: p.moodBoardId || '',
    llmStages: llmStagesDraftFrom(p.llmStages),
    lyricsReview: p.lyricsReview === true,
    transcribeMidi: p.transcribeMidi === true,
    ideaTags: (p.ideaTags || []).join(', '),
  };
}

/**
 * The `musicVideoAutopilot` params a draft saves. Starts from the saved params
 * so fields the form does not edit (such as review attempts) survive a save; the server re-normalizes it all on write.
 */
export function autopilotParamsFromDraft(draft, saved, { providerId, model, effort } = {}) {
  const { prompt: _prompt, ...request } = autonomousRequestFromDraft({ ...draft, prompt: '', runMode: 'checkpoints' });
  const { llm: _llm, standingGrant: _standingGrant, ...kept } = saved && typeof saved === 'object' ? saved : {};
  const llmStages = llmStagesFromDraft(draft.llmStages, saved?.llmStages);
  return {
    ...kept,
    ...request,
    autoApprove: draft.autoApprove,
    orchestrator: normalizeOrchestrator(draft.orchestrator),
    localMusic: request.localMusic || null,
    models: request.models || {},
    authoring: request.authoring || null,
    // The params are replaced whole on save, so an unpinned map and an off toggle are explicit.
    llmStages: llmStages || null,
    lyricsReview: request.lyricsReview === true,
    transcribeMidi: request.transcribeMidi === true,
    targetDurationSec: request.targetDurationSec ?? null,
    limits: { ...(kept.limits || {}), ...(request.limits || {}) },
    moodBoardId: draft.moodBoardId || null,
    ideaTags: String(draft.ideaTags || '').split(',').map((t) => t.trim()).filter(Boolean),
    ...(providerId ? { llm: { providerId, model: model || null, ...(effort ? { effort } : {}) } } : {}),
  };
}
