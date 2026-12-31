/**
 * Direct an AI agent to design the title over a Film shot: show the exact request, run it, check the code, file the version.
 *
 * Every run starts from a click. It goes on without the page that started it, and the finished version lands in the
 * shot's saved finishing like any other edit. The words are saved before the agent is asked, so a shot without text when
 * the design arrives means someone removed it, and the design is dropped rather than bringing it back. Runs in progress and failures live in memory: after a restart the shot
 * simply has the versions it had before.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ServerError } from '../../../lib/errorHandler.js';
import { findFfmpeg, runFfmpegProcess } from '../../../lib/ffmpeg.js';
import { PATHS } from '../../../lib/fileUtils.js';
import { resolveGalleryImage, resolveGalleryVideo } from '../../../lib/pathSafety.js';
import { frameRatio, frameSize, normalizeFrame } from '../../../lib/film/filmFrame.js';
import { describeFilmLook } from '../../../lib/film/filmLook.js';
import { filmDefaultTake, filmScript } from '../../../lib/film/filmScript.js';
import { normalizeShotText, SHOT_TEXT_DEFAULTS, shotTextWindow } from '../../../lib/film/shotText.js';
import { addTitleVersion } from '../../../lib/film/title/titleDesign.js';
import { canShowImagesToolFree } from '../../../lib/image/imageReviewProviders.js';
import { writersRoomEvents } from '../../writersRoomEvents.js';
import { runCancellablePrompt } from '../../cancellablePrompt.js';
import { assertProvider, resolveProviderAndModel, runPromptThroughProvider } from '../../promptRunner.js';
import { notFound } from '../_shared.js';
import { updateDraftShotFinishing } from '../drafts.js';
import { getWorkWithBody } from '../workManifest.js';
import { checkTitleDesign } from './check.js';
import { buildTitleDesignPrompt, extractTitleCode, titleRepairPrompt } from './prompt.js';

const refuse = (message, status = 422, code = 'FILM_TITLE') => new ServerError(message, { status, code });
const runs = new Map();
const keyOf = (workId, draftId, shotId) => `${workId}:${draftId}:${shotId}`;
const isCurrentRun = (run) => !run.controller.signal.aborted && runs.get(keyOf(run.workId, run.draftId, run.shotId)) === run;

const namedShot = (script, shotId) => filmScript(script).scenes.find((scene) => scene.sceneId === shotId && !scene.estimated);

/** This work's designs in progress and last failures: `[{ shotId, draftId, status, stage, startedAt, message? }]`. */
export const listTitleDesignRuns = (workId) => [...runs.values()].filter((run) => run.workId === workId).map(({ workId: _workId, controller: _controller, committed: _committed, ...run }) => run);

const announce = (workId) => writersRoomEvents.emit('film-title', { workId, runs: listTitleDesignRuns(workId) });

function setRun(run, patch) {
  if (!isCurrentRun(run)) return;
  Object.assign(run, patch);
  announce(run.workId);
}

/** A still from the shot's own picture while the title is on, for a model that can look at one. Null when there is none. */
async function shotStill(shot, finishing, startSec, dir, signal) {
  signal?.throwIfAborted();
  const take = filmDefaultTake(shot);
  if (!take) return null;
  if (!take.video) return resolveGalleryImage(take.filename);
  const path = resolveGalleryVideo(take.filename);
  const ffmpeg = path && await findFfmpeg();
  signal?.throwIfAborted();
  if (!ffmpeg) return null;
  const out = join(dir, 'shot.jpg');
  // A second past the title's start, so a picture that fades up from black is showing.
  const atSec = (finishing?.clipStartSec ?? 0) + startSec + Math.min(1, (shot.endSec - shot.startSec) / 2);
  const result = await runFfmpegProcess({ bin: ffmpeg, args: ['-y', '-hide_banner', '-loglevel', 'error', '-ss', String(atSec), '-i', path, '-frames:v', '1', '-vf', "scale='min(1280,iw)':-2", '-q:v', '3', out], signal });
  signal?.throwIfAborted();
  return result.ok ? out : null;
}

/** The shot's text with the words and window a request names, keeping its other settings and designs. Null without words. */
const wordsFor = (textEffect, input) => normalizeShotText({
  ...SHOT_TEXT_DEFAULTS, ...textEffect,
  ...Object.fromEntries(['text', 'subtitle', 'startSec', 'endSec'].filter((key) => input[key] !== undefined).map((key) => [key, input[key]])),
});

/** Everything one request needs, read from the saved film; nothing is sent. */
async function planDesign(workId, draftId, input) {
  const { shotId, brief, note, providerId, model } = input;
  const { manifest, body } = await getWorkWithBody(workId);
  const draft = manifest.drafts?.find((item) => item.id === draftId);
  if (!draft) throw notFound('Draft version');
  if (draftId !== manifest.activeDraftVersionId) throw refuse('Another version of this film is open now. Reload the film and try again.', 409, 'FILM_TITLE_STALE');
  const shot = namedShot(body, shotId);
  if (!shot) throw refuse(`Shot ${shotId} is not a named [[SHOT]] in the saved script. Save the script and try again.`, 404, 'NOT_FOUND');
  const saved = draft.finishing?.shots?.[shotId];
  const words = wordsFor(saved?.textEffect, input);
  if (!words) throw refuse('Write the title text first.');
  // A hidden title can still be revised and checked without putting it back in the cut.
  const window = shotTextWindow({ ...words, hidden: false }, shot.startSec, shot.endSec);
  if (!window) throw refuse(`The title would start after shot ${shotId} ends. Start it earlier.`);
  const design = saved?.textEffect?.design ?? null;
  const current = design?.versions.find(({ id }) => id === design.active)?.code ?? '';
  if (note && !current) throw refuse('There is no design to change yet. Design one first.');
  const { provider, selectedModel } = await resolveProviderAndModel({ providerId, model });
  assertProvider(provider, { message: 'Choose an AI model first.', code: 'PROVIDER_UNAVAILABLE', status: 400 });
  const frame = normalizeFrame(draft.finishing?.frame);
  const picture = canShowImagesToolFree(provider) && Boolean(filmDefaultTake(shot));
  const look = saved?.filmLook ?? draft.finishing?.filmLook;
  const request = (withPicture) => buildTitleDesignPrompt({
    filmTitle: manifest.title, words: { title: words.text, subtitle: words.subtitle ?? '' }, shot, windowSec: window.endSec - window.startSec,
    startSec: words.startSec ?? 0, frame: frameSize(frame), look: look ? describeFilmLook(look) : '', worldStyle: manifest.imageStyle?.prompt ?? '',
    brief, note, current, picture: withPicture,
  });
  return { shot, saved, words, provider, selectedModel, picture, request, aspect: frameRatio(frame.aspect) };
}

/** The exact text a run would send now, with its labelled additions. Calls no model. */
export async function previewTitleDesign(workId, draftId, input) {
  const plan = await planDesign(workId, draftId, input);
  return { ...plan.request(plan.picture), provider: plan.provider.name || plan.provider.id, model: plan.selectedModel };
}

async function askForCode(plan, prompt, { effort, still, signal }) {
  const result = await runCancellablePrompt(runPromptThroughProvider, {
    provider: plan.provider, model: plan.selectedModel || undefined, ...(effort ? { effort } : {}), prompt,
    source: 'writers-room-title-design', cwd: PATHS.data, toolFree: true,
    // Only the provider picked for its eyes gets the picture; a fallback could not open it.
    ...(still ? { screenshots: [still], allowFallback: false } : {}),
  }, signal);
  return { code: extractTitleCode(result.text), model: result.model || plan.selectedModel || result.provider?.name || plan.provider.name || plan.provider.id };
}

async function design(run, plan, { brief, note, effort }) {
  const { signal } = run.controller;
  const dir = await mkdtemp(join(tmpdir(), 'portos-title-'));
  try {
    const still = plan.picture ? await shotStill(plan.shot, plan.saved, plan.words.startSec ?? 0, dir, signal) : null;
    signal.throwIfAborted();
    const { prompt } = plan.request(Boolean(still));
    const checked = async (answer) => {
      if (!answer.code) return 'The answer had no code block that defines function render(ctx, env).';
      const effect = { ...plan.words, hidden: false, design: { active: 'new', versions: [{ id: 'new', code: answer.code }] } };
      return checkTitleDesign(effect, { durationSec: plan.shot.endSec - plan.shot.startSec, aspect: plan.aspect, signal });
    };
    let answer = await askForCode(plan, prompt, { effort, still, signal });
    setRun(run, { stage: 'checking' });
    let problem = await checked(answer);
    if (problem) {
      console.log(`🎬 Film title design sent back once: ${problem.slice(0, 160)}`);
      setRun(run, { stage: 'fixing' });
      answer = await askForCode(plan, titleRepairPrompt(prompt, answer.code, problem), { effort, still, signal });
      setRun(run, { stage: 'checking' });
      problem = await checked(answer);
    }
    signal.throwIfAborted();
    if (problem) throw refuse(`The design did not pass its check: ${problem}`);
    const version = { id: randomUUID(), code: answer.code, model: answer.model, createdAt: new Date().toISOString(), ...(note ? { note } : {}) };
    const filed = await updateDraftShotFinishing(run.workId, run.draftId, run.shotId, (entry, script) => {
      if (!isCurrentRun(run)) return undefined;
      const effect = entry?.textEffect;
      if (!effect || (script !== null && !namedShot(script, run.shotId))) return undefined;
      run.committed = true;
      // Words and timing edited while the agent worked are kept.
      return { ...entry, textEffect: { ...effect, design: addTitleVersion(effect.design, version, brief || undefined) } };
    });
    if (!filed) {
      if (!isCurrentRun(run)) return;
      throw refuse('The title was removed while it was being designed, so the design was not added.', 409, 'FILM_TITLE_REMOVED');
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Start a design (or, with `note`, a revision of the showing one). Resolves once the request is accepted. */
export async function startTitleDesign(workId, draftId, input) {
  const key = keyOf(workId, draftId, input.shotId);
  if (runs.get(key)?.status === 'running') throw refuse('A title for this shot is already being designed.', 409, 'FILM_TITLE_RUNNING');
  const controller = new AbortController();
  const run = { workId, draftId, shotId: input.shotId, status: 'running', stage: 'designing', startedAt: new Date().toISOString(), controller, committed: false };
  // Held before the first await, so a double tap starts one run.
  runs.set(key, run);
  let plan;
  try {
    plan = await planDesign(workId, draftId, input);
    if (!isCurrentRun(run)) return listTitleDesignRuns(workId);
    await updateDraftShotFinishing(workId, draftId, input.shotId, (entry) => {
      if (!isCurrentRun(run)) return undefined;
      const textEffect = wordsFor(entry?.textEffect, input);
      return isDeepStrictEqual(textEffect, entry?.textEffect) ? undefined : { ...entry, textEffect };
    });
  } catch (error) {
    if (runs.get(key) === run) runs.delete(key);
    throw error;
  }
  if (!isCurrentRun(run)) return listTitleDesignRuns(workId);
  announce(workId);
  console.log(`🎬 Designing a film title on ${plan.provider.id}${input.note ? ' (revision)' : ''}`);
  design(run, plan, input).then(() => {
    if (!isCurrentRun(run)) return;
    runs.delete(key);
    announce(workId);
    console.log('✅ Film title design saved');
  }, (error) => {
    if (!isCurrentRun(run)) return;
    console.warn(`⚠️ Film title design failed: ${error.message}`);
    setRun(run, { status: 'failed', stage: null, message: String(error.message).slice(0, 800) });
  }).catch((error) => console.error(`❌ Film title design could not be reported: ${error.message}`));
  return listTitleDesignRuns(workId);
}

/** Cancel an active title design run for a shot. Idempotent no-op if no run is active or its final write already committed. */
export function cancelTitleDesign(workId, draftId, shotId) {
  const key = keyOf(workId, draftId, shotId);
  const run = runs.get(key);
  if (run?.status === 'running' && !run.committed) {
    runs.delete(key);
    run.controller?.abort();
    announce(workId);
    console.log(`🛑 Film title design cancelled (${shotId})`);
  }
  return listTitleDesignRuns(workId);
}

/** Clear a shot's failure message. A run in progress stays. */
export function dismissTitleDesignFailure(workId, draftId, shotId) {
  const key = keyOf(workId, draftId, shotId);
  if (runs.get(key)?.status === 'failed') {
    runs.delete(key);
    announce(workId);
  }
  return listTitleDesignRuns(workId);
}
