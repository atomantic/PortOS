/**
 * `supersededStillsCheckpoint(project, readiness)` retires only an old stills checkpoint from
 * presentation once a current final render and approvals supersede it, preserving run history.
 */

import { MUSIC_VIDEO_MEDIA_MODES, musicVideoMediaMode } from './musicVideoMediaPolicy.js';
/**
 * Fully-autonomous Music Video — the pure vocabulary and transforms.
 *
 * A dependency-light leaf (the client's start drawer and the server's run
 * service import it directly, like musicVideoAutomation.js) so the stage list,
 * the brief shape and the Suno field limits cannot drift between the form, the
 * Zod schema and the orchestrator.
 *
 * One prompt drives the whole pipeline:
 *
 *   brief → lyrics → style → song → analyze → produce
 *
 *   brief    one LLM call turns the prompt into a title, a musical description,
 *            a Suno style line, a visual concept and a mood-board spec
 *   lyrics   original lyrics written against that description
 *   style    the mood board + visual concept are created from the prompt
 *   song     the PortOS Browser drives the Suno web UI, the song is downloaded
 *            into the music library and imported as a track — or, with
 *            `songSource: 'local'`, the on-device Music Designer engines render it
 *   analyze  beat / section analysis of the downloaded audio
 *   produce  the existing server-owned production run (footage tools) or the
 *            code-rendered video (code-only tools)
 *
 * Any of `lyrics` / `style` / `song` may be a CHECKPOINT: the run parks in
 * `awaiting-approval` until the director approves it. By default none are, so
 * the run is fully unattended.
 */

import { MUSIC_VIDEO_AUTOMATION_TOOL_IDS, normalizeMusicVideoEffort, normalizeMusicVideoLlm, normalizeMusicVideoLlmStages } from './musicVideoAutomation.js';
import { isStr, trimTo } from '../textUtils.js';
import { getMusicVideoCharacterStyle } from './musicVideoCharacterStyles.js';

export const AUTONOMOUS_STAGES = Object.freeze([
  Object.freeze({ id: 'brief', label: 'Creative brief' }),
  Object.freeze({ id: 'lyrics', label: 'Lyrics' }),
  Object.freeze({ id: 'style', label: 'Mood board & style' }),
  Object.freeze({ id: 'song', label: 'Song' }),
  Object.freeze({ id: 'analyze', label: 'Analyze song' }),
  Object.freeze({ id: 'produce', label: 'Produce video' }),
]);
export const AUTONOMOUS_STAGE_IDS = Object.freeze(AUTONOMOUS_STAGES.map((s) => s.id));

// The stages whose output the director may want to approve before the run
// spends anything further (Suno credits follow `lyrics`; image/video quota
// follows `song`). `cast` is the existing Cast & Sets check-in inside
// production — it is not a stage of this run, it flips that gate to review.
const AUTONOMOUS_STAGE_CHECKPOINT_IDS = Object.freeze(['lyrics', 'style', 'song']);
export const AUTONOMOUS_CHECKPOINT_IDS = Object.freeze([...AUTONOMOUS_STAGE_CHECKPOINT_IDS, 'cast']);

// Where the song comes from: the Suno web UI (needs a signed-in PortOS Browser
// and credits) or the on-device Music Designer engines (free, no browser).
export const AUTONOMOUS_SONG_SOURCES = Object.freeze(['suno', 'local']);

/** A failed or stopped Suno stage can adopt a take made outside Autopilot. */
export function canAdoptSunoSong(run) {
  return run.stage === 'song' && ['failed', 'stopped'].includes(run.status)
    && !run.brief?.songFrom && (run.output?.songSource || run.brief?.songSource) !== 'local'
    && !run.output?.trackId && !run.output?.sunoSongIds?.length;
}

// Local Music Studio options: audio models or generative code.
export const LOCAL_MUSIC_TYPES = Object.freeze(['model', 'code']);
export const LOCAL_MUSIC_TYPE_LABELS = Object.freeze({
  model: 'Audio model',
  code: 'Code',
});
export const LOCAL_MUSIC_CODE_LANGUAGES = Object.freeze(['strudel', 'tonejs', 'supercollider']);
export const LOCAL_MUSIC_CODE_LANGUAGE_LABELS = Object.freeze({
  strudel: 'Strudel',
  tonejs: 'Tone.js',
  supercollider: 'SuperCollider',
});

/**
 * The brief's local Music Studio options: model (with optional engine pin) or
 * code (with chosen language). Returns null when no option is configured.
 */
export function normalizeLocalMusicOptions(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const hasType = LOCAL_MUSIC_TYPES.includes(raw.type);
  const type = hasType ? raw.type : (raw.language ? 'code' : 'model');
  const engine = isStr(raw.engine) ? clean(raw.engine, 64) || null : null;
  const language = isStr(raw.language) && LOCAL_MUSIC_CODE_LANGUAGES.includes(raw.language) ? raw.language : null;
  if (!hasType && !engine && !language) return null;
  return {
    type,
    ...(engine ? { engine } : {}),
    ...(type === 'code' ? { language: language || 'strudel' } : {}),
  };
}

// `stages[id].step` of a running stage whose work a maintenance hold refused; it runs when the hold ends.
export const AUTONOMOUS_MAINTENANCE_STEP = 'maintenance';

// A run in one of these states can still be resumed / approved.
export const AUTONOMOUS_LIVE_STATUSES = Object.freeze(['running', 'awaiting-approval', 'needs-human', 'stopped']);

/** Does a run in this state keep the idea it started from? One that failed, was stopped or was canceled made nothing, so its idea is open again. */
export const autonomousRunHoldsIdea = (status) => status === 'completed' || (status !== 'stopped' && AUTONOMOUS_LIVE_STATUSES.includes(status));

/**
 * Presentation only: a current finished video supersedes its old stills-only
 * checkpoint. Keep the run and its child unchanged as historical evidence;
 * failures, interruptions and unverified/stale renders still need attention.
 */
export function supersededStillsCheckpoint(project, readiness = project?.productionReadiness) {
  const auto = project?.autonomousRun;
  if (project?.status !== 'complete' || !isStr(project.renderHistoryId) || !project.renderHistoryId.trim()
    || project.renderDependencyState?.status !== 'current'
    || !readiness?.art?.approved || readiness.art.stale
    || !readiness?.storyboard?.approved || readiness.storyboard.stale
    || auto?.status !== 'awaiting-approval' || auto.awaiting !== 'stills' || auto.interrupted
    || !auto.output?.productionRunId) return false;
  const child = (project.productionRuns || []).find((run) => run.id === auto.output.productionRunId);
  if (child?.status !== 'awaiting-video' || child.interrupted) return false;
  // Summary cards carry only coarse run flags. Keep their warning when other
  // work still needs attention, even if this particular checkpoint is obsolete.
  return !project.castAndSets?.interrupted
    && !(project.revisions || []).some((revision) => ['open', 'rendering'].includes(revision.status))
    && !(project.autoReviews || []).some((run) => ['running', 'needs-human', 'limit-reached', 'stopped', 'failed'].includes(run.status))
    && !(project.productionRuns || []).some((run) => run.id !== child.id
      && (run.interrupted || ['running', 'stopped', 'limit-reached', 'blocked', 'needs-replan', 'awaiting-video', 'needs-human', 'failed'].includes(run.status)));
}

export const AUTONOMOUS_PROMPT_MAX = 4000;
export const AUTONOMOUS_NAME_MAX = 200;
export const AUTONOMOUS_ORIGINS = Object.freeze(['manual', 'schedule']);

// The Production review stages a run may approve by itself once the operator
// grants it (`brief.autoApprove`, set by an authenticated browser or agent
// session on start/resume). In review order; readiness checks still gate every one.
export const AUTONOMOUS_AUTO_APPROVE_STAGES = Object.freeze(['art', 'storyboard', 'proof']);

/** Known auto-approve stages, de-duplicated, in review order. */
export const normalizeAutoApprove = (list) => AUTONOMOUS_AUTO_APPROVE_STAGES
  .filter((stage) => Array.isArray(list) && list.includes(stage));

// ---- orchestrated mode --------------------------------------------------------
// An orchestrated run names an ORCHESTRATOR — a provider/model/effort that
// stands in for the director at every review point a human would otherwise
// clear: it judges each output, approves it, or sends it back for revision
// (bounded by `limits.maxReviewAttempts`). It replaces the human checkpoints,
// so an orchestrated brief carries none, and it is approval authority, so the
// route grants it only to an authenticated session (like `autoApprove`).
export const ORCHESTRATOR_CHECKPOINTS = Object.freeze([
  Object.freeze({ id: 'lyrics', label: 'Lyrics' }),
  Object.freeze({ id: 'style', label: 'Sound & look' }),
  Object.freeze({ id: 'song', label: 'Song' }),
  Object.freeze({ id: 'art', label: 'Art direction' }),
  Object.freeze({ id: 'alignment', label: 'Lyric timing' }),
  Object.freeze({ id: 'storyboard', label: 'Storyboard' }),
  // Measured, not judged: the overlay text check before the final render (overlayTextService.js).
  Object.freeze({ id: 'text', label: 'Overlay text' }),
  Object.freeze({ id: 'final', label: 'Final video' }),
]);
// How many review entries a run keeps (oldest dropped first).
export const ORCHESTRATOR_REVIEW_LOG_MAX = 60;

/** The orchestrator pin `{ providerId, model, effort }`, or null when no provider is named. */
export const normalizeOrchestrator = (raw) => normalizeMusicVideoLlm(raw);

// An explicit production reviewer leaves the orchestrator's approval role intact.
export function autonomousProductionReviewer(brief) {
  const pin = brief.llmStages?.review || brief.orchestrator || brief.llm;
  return { providerId: pin?.providerId || null, model: pin?.model || null };
}

/** True when a run (or its brief) is orchestrated. */
export const isOrchestratedRun = (runOrBrief) => !!(runOrBrief?.brief || runOrBrief)?.orchestrator?.providerId;

export const AUTONOMOUS_TARGET_DURATION = Object.freeze({ min: 15, max: 300 });

export const AUTONOMOUS_DEFAULT_LIMITS = Object.freeze({ maxGenerations: 40, maxReviewAttempts: 3 });
export const AUTONOMOUS_LIMIT_BOUNDS = Object.freeze({
  maxGenerations: Object.freeze({ min: 1, max: 500 }),
  maxReviewAttempts: Object.freeze({ min: 1, max: 10 }),
});

// Suno's custom-song form fields (v4.5+). Shaping text to these keeps a long
// LLM caption from being silently truncated — or rejected — by the page.
export const SUNO_LIMITS = Object.freeze({ title: 80, style: 1000, lyrics: 5000, excludeStyles: 500 });

// The Advanced form's optional controls a brief may set (`brief.suno`): the
// "Exclude styles" field, the vocal gender buttons and the model version menu.
export const SUNO_VOCAL_GENDERS = Object.freeze(['male', 'female']);
export const SUNO_MODEL_PATTERN = /^v\d+(\.\d+)?(-[a-z]+)?$/i;

// Free (local, un-metered) tools only, the same default a hand-made autopilot
// brief starts from — nothing paid is spent unless the operator opts in.
export const AUTONOMOUS_DEFAULT_TOOLS = Object.freeze(['image:local', 'video:local']);

// Normalize line endings, then trim and cap (non-strings become '').
const clean = (v, max) => trimTo(isStr(v) ? v.replace(/\r\n?/g, '\n') : v, max);
const int = (v, { min, max }, fallback) => (Number.isInteger(v) && v >= min && v <= max ? v : fallback);

/**
 * The brief's Suno form options, or null when none is set. `excludeStyles` keeps
 * an explicit '' (a director clearing the field Suno remembers from its last
 * draft) apart from absent (null = leave the field alone).
 */
export function normalizeSunoOptions(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const excludeStyles = isStr(raw.excludeStyles) ? clean(raw.excludeStyles, SUNO_LIMITS.excludeStyles) : null;
  const vocalGender = SUNO_VOCAL_GENDERS.includes(raw.vocalGender) ? raw.vocalGender : null;
  const model = isStr(raw.model) && SUNO_MODEL_PATTERN.test(raw.model.trim()) ? raw.model.trim() : null;
  // Max Mode is Suno's higher-quality (more credits) render tier: true/false, or null to leave the form's default.
  const maxMode = typeof raw.maxMode === 'boolean' ? raw.maxMode : null;
  return excludeStyles === null && !vocalGender && !model && maxMode === null ? null : { excludeStyles, vocalGender, model, maxMode };
}

/**
 * How the video is produced, derived from the tool picks:
 *   `footage` — any image/video tool: the server-owned production run;
 *   `code`    — only `code:render`: a code-rendered video, no media generation.
 */
export const autonomousMedium = (tools) => (autonomousPool(tools).length ? 'footage' : 'code');

/** The production-run route pool for a tool list (+ optional per-tool model pins). */
export function autonomousPool(tools, models = {}) {
  return (Array.isArray(tools) ? tools : [])
    .filter((id) => isStr(id) && (id.startsWith('image:') || id.startsWith('video:')))
    .map((id) => {
      const [kind, mode] = id.split(':');
      const model = models?.[id]; // already trimmed by normalizeAutonomousSettings
      return { kind, mode, ...(model ? { model } : {}) };
    });
}

/**
 * The run settings a start request and the scheduled task share: everything
 * except the prompt itself. Unknown tool ids and checkpoint ids are dropped;
 * blank optional strings collapse to absent. Throws nothing — the route's Zod
 * schema owns rejection, this owns shape.
 */
function normalizeAutonomousSettings(raw = {}) {
  const picked = new Set(Array.isArray(raw.tools) ? raw.tools : AUTONOMOUS_DEFAULT_TOOLS);
  const tools = MUSIC_VIDEO_AUTOMATION_TOOL_IDS.filter((id) => picked.has(id));
  const models = {};
  for (const [id, model] of Object.entries(raw.models && typeof raw.models === 'object' ? raw.models : {})) {
    if (tools.includes(id) && isStr(model) && model.trim()) models[id] = model.trim().slice(0, 200);
  }
  const checkpoints = AUTONOMOUS_CHECKPOINT_IDS.filter((id) => Array.isArray(raw.checkpoints) && raw.checkpoints.includes(id));
  const budget = Number(raw.budgetUsd);
  // The direction LLM is a top-level providerId/model/effort on a start request but a
  // nested `llm` on a stored brief or the scheduled task's params (#9545 added effort).
  const llm = normalizeMusicVideoLlm(raw.providerId ? raw : raw.llm);
  const authoringProvider = clean(raw.authoring?.providerId, 200);
  const authoringModel = clean(raw.authoring?.model, 200);
  const authoringEffort = normalizeMusicVideoEffort(raw.authoring?.effort);
  return {
    mediaMode: MUSIC_VIDEO_MEDIA_MODES.includes(raw.mediaMode) ? raw.mediaMode : musicVideoMediaMode({ tools }),
    songSource: AUTONOMOUS_SONG_SOURCES.includes(raw.songSource) ? raw.songSource : AUTONOMOUS_SONG_SOURCES[0],
    // Suno only: when it cannot even take the request (signed out, no credits,
    // page changed), render the song locally instead of parking the run.
    localFallback: raw.localFallback === true,
    localMusic: normalizeLocalMusicOptions(raw.localMusic),
    instrumental: raw.instrumental === true,
    guidance: clean(raw.guidance, 4000),
    tools,
    models,
    budgetUsd: raw.budgetUsd != null && Number.isFinite(budget) && budget >= 0 ? Math.min(budget, 100000) : null,
    limits: {
      maxGenerations: int(raw.limits?.maxGenerations, AUTONOMOUS_LIMIT_BOUNDS.maxGenerations, AUTONOMOUS_DEFAULT_LIMITS.maxGenerations),
      maxReviewAttempts: int(raw.limits?.maxReviewAttempts, AUTONOMOUS_LIMIT_BOUNDS.maxReviewAttempts, AUTONOMOUS_DEFAULT_LIMITS.maxReviewAttempts),
    },
    // No generation limit was chosen, so production sizes the default to the planned shots.
    ...(raw.limits?.maxGenerations == null || raw.sizedGenerations === true ? { sizedGenerations: true } : {}),
    checkpoints,
    // An existing mood board to reuse instead of generating one (blank = generate).
    moodBoardId: clean(raw.moodBoardId, 64) || null,
    // A built-in character style cast as protagonist (null = none).
    characterStyleId: getMusicVideoCharacterStyle(raw.characterStyleId)?.id || null,
    llm: llm ? { providerId: llm.providerId, model: llm.model, ...(llm.effort ? { effort: llm.effort } : {}) } : null,
    authoring: authoringProvider && authoringModel
      ? { providerId: authoringProvider, model: authoringModel, ...(authoringEffort ? { effort: authoringEffort } : {}) } : null,
    suno: normalizeSunoOptions(raw.suno),
    // A provider/model/effort per LLM stage (null = every stage uses `llm`).
    llmStages: normalizeMusicVideoLlmStages(raw.llmStages),
    // Review and revise the lyric draft in a second pass. A `llmStages.lyricsReview`
    // pin turns the pass on by itself; this asks for it on the direction LLM.
    lyricsReview: raw.lyricsReview === true,
    // After analysis, transcribe the song to MIDI so planning reads its parts, hits and chords.
    transcribeMidi: raw.transcribeMidi === true,
  };
}

/** True when a run brief asks for the lyric review & revise pass. */
export const autonomousLyricsReviewEnabled = (brief) => brief?.lyricsReview === true || !!brief?.llmStages?.lyricsReview;

/**
 * Normalize a start request into the brief a run stores: the settings plus
 * prompt, name, origin and the orchestrator pin. The start service requires
 * verified operator authority for review grants.
 */
export function normalizeAutonomousBrief(raw = {}) {
  const origin = raw.origin && typeof raw.origin === 'object' ? raw.origin : {};
  const settings = normalizeAutonomousSettings(raw);
  const orchestrator = normalizeOrchestrator(raw.orchestrator);
  const target = raw.targetDurationSec;
  return {
    prompt: clean(raw.prompt, AUTONOMOUS_PROMPT_MAX),
    name: clean(raw.name, AUTONOMOUS_NAME_MAX) || null,
    ...settings,
    ...(Number.isFinite(target) && target >= AUTONOMOUS_TARGET_DURATION.min && target <= AUTONOMOUS_TARGET_DURATION.max
      ? { targetDurationSec: target } : {}),
    // The orchestrator clears every review point itself, so it parks at none.
    ...(orchestrator ? { checkpoints: [] } : {}),
    orchestrator,
    // Production makes every still, then the run waits on `stills` before any clip.
    stopBeforeVideo: raw.stopBeforeVideo === true,
    origin: {
      kind: AUTONOMOUS_ORIGINS.includes(origin.kind) ? origin.kind : 'manual',
      ideaId: clean(origin.ideaId, 80) || null,
      ideaTitle: clean(origin.ideaTitle, 200) || null,
    },
  };
}

/**
 * The scheduled task's saved configuration (`taskMetadata.musicVideoAutopilot`):
 * the run settings plus which brain ideas it may draw from. Returns null for a
 * non-object so the task-metadata sanitizer can drop it.
 */
export function normalizeAutopilotParams(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const tags = (Array.isArray(raw.ideaTags) ? raw.ideaTags : [])
    .map((t) => clean(t, 50)).filter(Boolean).slice(0, 20);
  const orchestrator = normalizeOrchestrator(raw.orchestrator);
  const targetDuration = Number(raw.targetDurationSec);
  return {
    ...normalizeAutonomousSettings(raw),
    ...(Number.isFinite(targetDuration) && targetDuration >= AUTONOMOUS_TARGET_DURATION.min && targetDuration <= AUTONOMOUS_TARGET_DURATION.max
      ? { targetDurationSec: targetDuration } : {}),
    ideaTags: [...new Set(tags)],
    autoApprove: normalizeAutoApprove(raw.autoApprove),
    ...(orchestrator ? { orchestrator } : {}),
  };
}

/** The stage a run goes to after `stage`, or null after the last. */
export function nextAutonomousStage(stage) {
  const i = AUTONOMOUS_STAGE_IDS.indexOf(stage);
  return i >= 0 && i < AUTONOMOUS_STAGE_IDS.length - 1 ? AUTONOMOUS_STAGE_IDS[i + 1] : null;
}

/**
 * Shape the generated text into what the Suno form accepts. Section tags in
 * the lyrics pass through unchanged (Suno reads `[Verse]` style tags); an
 * instrumental song sends no lyrics at all, and no vocal gender. The brief's
 * `suno` options ride along; null means "leave that control alone".
 */
export function sunoSongFields({ title, style, lyrics, instrumental = false, suno = null } = {}) {
  const options = normalizeSunoOptions(suno);
  return {
    title: clean(title, SUNO_LIMITS.title) || 'Untitled',
    style: clean(style, SUNO_LIMITS.style),
    lyrics: instrumental ? '' : clean(lyrics, SUNO_LIMITS.lyrics),
    instrumental,
    excludeStyles: options?.excludeStyles ?? null,
    vocalGender: instrumental ? null : options?.vocalGender ?? null,
    model: options?.model ?? null,
    maxMode: options?.maxMode ?? null,
  };
}

/** Suno song ids carried by `/song/<uuid>` links, de-duplicated in page order. */
const SUNO_SONG_ID = /\/song\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
export function sunoSongIdsFromHrefs(hrefs) {
  const ids = [];
  for (const href of Array.isArray(hrefs) ? hrefs : []) {
    const m = isStr(href) ? SUNO_SONG_ID.exec(href) : null;
    if (m && !ids.includes(m[1].toLowerCase())) ids.push(m[1].toLowerCase());
  }
  return ids;
}

// One URL builder, shared with the track cards. Re-exported so this module's callers keep the same import.
export { sunoSongUrl } from '../sunoSong.js';

/**
 * Choose the next brain idea to turn into a video: the OLDEST active idea no
 * earlier run used (a stable, drain-the-backlog order), optionally limited to
 * ideas carrying one of `tags`. Returns null when nothing is eligible.
 */
export function pickBrainIdea(ideas, { usedIdeaIds = [], tags = [] } = {}) {
  const used = new Set(usedIdeaIds);
  const wanted = new Set((Array.isArray(tags) ? tags : []).map((t) => String(t).trim().toLowerCase()).filter(Boolean));
  const eligible = (Array.isArray(ideas) ? ideas : []).filter((idea) => {
    if (!idea?.id || used.has(idea.id) || idea.status === 'done') return false;
    if (!wanted.size) return true;
    return (idea.tags || []).some((t) => wanted.has(String(t).trim().toLowerCase()));
  });
  eligible.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')) || String(a.id).localeCompare(String(b.id)));
  return eligible[0] || null;
}

/** A brain idea as the free-text prompt a run starts from. */
export function ideaToPrompt(idea) {
  return [idea?.title, idea?.oneLiner, idea?.notes].map((v) => clean(v, 2000)).filter(Boolean).join('\n\n').slice(0, AUTONOMOUS_PROMPT_MAX);
}

// ---- "needs the director" (#10156) ------------------------------------------------

/** Autonomous-run statuses that raise a PortOS notification: the run needs the director or has finished. */
export const AUTONOMOUS_ATTENTION_STATUSES = Object.freeze(['awaiting-approval', 'needs-human', 'failed', 'completed']);

const STAGE_TAB = Object.freeze({ brief: 'setup', lyrics: 'setup', style: 'setup', song: 'setup', analyze: 'setup', produce: 'produce' });

/** The Music Video route a parked autonomous run is cleared from: the checkpoint editor, the failed stage's tab, or the finished video. */
export function autonomousAttentionLink(projectId, run) {
  const base = `/music-video/${encodeURIComponent(projectId)}`;
  if (run?.status === 'awaiting-approval') return `${base}/setup#mv-auto-edit`;
  if (run?.status === 'completed') return `${base}/review`;
  return `${base}/${STAGE_TAB[run?.stage] || 'setup'}`;
}

/** One line naming a parked run and why it is waiting — the scheduled task's result and notification text. */
export function describeAutonomousWait(name, run) {
  const label = AUTONOMOUS_STAGES.find((s) => s.id === (run?.awaiting || run?.stage))?.label || 'a step';
  const detail = run?.error ? `: ${trimTo(run.error, 200)}` : '';
  switch (run?.status) {
    case 'awaiting-approval': return `"${name}" is waiting for your approval of ${label.toLowerCase()}`;
    case 'needs-human': return `"${name}" needs you${detail}`;
    case 'stopped': return `"${name}" was stopped at ${label.toLowerCase()}`;
    case 'failed': return `"${name}" failed at ${label.toLowerCase()}${detail}`;
    default: return `"${name}" is still in progress`;
  }
}
