/**
 * Film motion-reference take: a saved rehearsal clip supplies the motion and gallery or cast stills supply identity,
 * sent together through the connected Runway Creative workspace.
 *
 * This is separate from Refine clip's edit, which rewrites one source. Here the clip is only a guide, so the result
 * is a new performance. The preview uploads nothing and generates nothing. A submit refuses a draft, input file or
 * price that differs from that preview, then files the finished clip after the shot's existing takes, so the default
 * take and the soundtrack stay as they are.
 */
import { createHash, randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { createKeyCachedQueue } from '../../../lib/createKeyCachedQueue.js';
import { ServerError } from '../../../lib/errorHandler.js';
import { probeVideoDuration } from '../../../lib/ffmpeg.js';
import { sha256File } from '../../../lib/fileUtils.js';
import { generationFrame } from '../../../lib/film/filmFrame.js';
import { filmScript, insertFilmTake, stableFilmShotIds } from '../../../lib/film/filmScript.js';
import { matchShotCast } from '../../../lib/film/filmShotPrompt.js';
import { referenceLegend, referenceOmissions, tagReferences } from '../../../lib/film/reference/referenceTake.js';
import { resolveGalleryImage, resolveGalleryVideo, resolveImageRef } from '../../../lib/pathSafety.js';
import { listSheetPointers } from '../../../lib/sheetPointers.js';
import { filmContinuityContext } from '../../continuityAudit/ledger.js';
import { applyContinuityText, continuityForRender } from '../../continuityAudit/renderInputs.js';
import { withFilmHouseRules } from '../../productionRules/houseRules.js';
import { runwayCreativeStatus } from '../../runwayCreative/auth.js';
import { readCreativeImageReference } from '../../runwayCreative/imageReferences.js';
import { getRunwayCreativeTask, importRunwayCreativeTask } from '../../runwayCreative/media.js';
import { inspectMotionReference, previewMotionReference, submitMotionReference } from '../../runwayCreative/motionReference.js';
import { getHistoryItem } from '../../videoGen/history.js';
import { editDescendantDraftBody, onceDraftTextArrives } from '../drafts.js';
import { checkedFilmScript, composeFilmShot } from '../filmStills.js';
import { loadWorkCast } from '../workCast.js';
import { getWorkWithBody } from '../workManifest.js';
import { OPEN_STATUSES, patchReferenceRun, readReferenceRuns, releaseReferenceRun, reserveReferenceRun } from './referenceRuns.js';
import { filmSpendOwner } from '../../../lib/musicVideo/musicVideoSpend.js';

const fail = (message, status = 422, code = 'FILM_REFERENCE_TAKE') => new ServerError(message, { status, code });
const stale = (message) => fail(message, 409, 'FILM_REFERENCE_STALE');
const checkRun = createKeyCachedQueue();
const isMp4 = (filename) => extname(filename).toLowerCase() === '.mp4';
const guideFiles = (entry) => [...new Set([...listSheetPointers(entry).map((sheet) => sheet.filename), ...(entry.guideSheets ?? []).map((sheet) => sheet.filename), entry.primaryImageRef, ...(entry.imageRefs ?? [])].filter(Boolean))];

const locate = (filename) => {
  const gallery = resolveGalleryImage(filename);
  const path = gallery || resolveImageRef(filename);
  return path ? { path, url: `/data/${gallery ? 'images' : 'image-refs'}/${encodeURIComponent(filename)}` } : null;
};

/**
 * The stills PortOS can name for this shot: linked cast and set guides, continuity stills, then the picture takes of
 * this shot and the shots it cuts with. A file keeps its first, most specific meaning.
 */
function offeredGuides({ shot, scenes, characters, places, matched, chips }) {
  const guides = new Map();
  const offer = (filename, guide) => { if (!guides.has(filename)) guides.set(filename, { filename, ...guide, ...(locate(filename) ?? { path: null, url: null }) }); };
  const inShot = new Set([...matched.characters.map((entry) => entry.id), matched.place?.id].filter(Boolean));
  for (const [role, entries] of [['cast', characters], ['set', places]]) {
    for (const entry of entries) for (const filename of guideFiles(entry)) offer(filename, { role, name: entry.name || entry.slugline, inShot: inShot.has(entry.id) });
  }
  for (const chip of chips) for (const filename of chip.referenceImages) offer(filename, { role: 'continuity', name: chip.label, inShot: true });
  const at = scenes.indexOf(shot);
  for (const scene of [shot, scenes[at - 1], scenes[at + 1]].filter(Boolean)) {
    for (const take of scene.takes.filter((item) => !item.video && item.review !== 'rejected')) {
      offer(take.filename, { role: 'still', name: scene === shot ? 'this shot' : `shot ${scene.sceneId}`, detail: take.name, inShot: scene === shot });
    }
  }
  return guides;
}

async function shotContext(manifest, active, plan, stable, shotId) {
  const shot = plan.scenes.find((scene) => scene.sceneId === shotId);
  if (!shot || !stable.has(shotId)) throw fail('This shot is not a named [[SHOT]] in the saved script.', 404, 'NOT_FOUND');
  const context = manifest.kind === 'screenplay' ? filmContinuityContext(manifest, active.id, plan.scenes, stable) : null;
  const [cast, continuity] = await Promise.all([
    loadWorkCast(manifest.id), context && continuityForRender({ kind: 'film', id: manifest.id, draftId: active.id, shotId }, { context }),
  ]);
  const chips = continuity?.chips ?? [];
  const composed = composeFilmShot(manifest, active, shot, cast);
  const matched = matchShotCast(shot, active.finishing?.shots?.[shotId]?.prompt ?? '', cast);
  return { manifest, active, shot, chips, composed, matched, guides: offeredGuides({ shot, scenes: plan.scenes, ...cast, matched, chips }) };
}

function motionTake(shot, source) {
  const take = shot.takes.find((item) => item.video && item.filename === source);
  if (!take) throw fail('This clip is no longer a take on this shot.', 404, 'NOT_FOUND');
  return take;
}

const publicRun = ({ workId: _workId, ...run }) => run;
const openRuns = (runs, shotId) => runs.filter((run) => run.shotId === shotId && run.status !== 'dismissed').map(publicRun);

/** The editor's choices for one shot. Reads this machine only; `inspectFilmReferenceModels` asks Runway. */
export async function getFilmReferenceOptions(workId, shotId, { source }) {
  const { manifest, body } = await getWorkWithBody(workId);
  const active = manifest.drafts?.find((draft) => draft.id === manifest.activeDraftVersionId);
  if (!active) throw fail('This film has no saved draft.', 404, 'NOT_FOUND');
  const plan = filmScript(body);
  const context = await shotContext(manifest, active, plan, stableFilmShotIds(plan.scenes), shotId);
  motionTake(context.shot, source);
  const [{ connected }, runs] = await Promise.all([runwayCreativeStatus(), readReferenceRuns(workId)]);
  return {
    connected,
    draft: { draftVersionId: active.id, expectedContentHash: active.contentHash },
    seconds: Math.round((context.shot.endSec - context.shot.startSec) * 1000) / 1000,
    frameAspect: generationFrame(active.finishing?.frame).aspect,
    motionTakes: context.shot.takes.filter((take) => take.video).map((take) => ({
      filename: take.filename, label: take.name, blocked: isMp4(take.filename) ? null : 'Runway takes an MP4 motion reference.',
    })),
    guides: [...context.guides.values()].map(({ path, ...guide }) => ({ ...guide, blocked: path ? null : 'This file is not on this machine.' })),
    facts: context.chips.map(({ id, label, text }) => ({ id, label, text })),
    suggestedPrompt: context.composed.prompt,
    runs: openRuns(runs, shotId),
  };
}

export const inspectFilmReferenceModels = () => inspectMotionReference();

async function motionInput(shot, source) {
  const take = motionTake(shot, source);
  if (!isMp4(source)) throw fail(`Runway takes an MP4 motion reference; ${source} is not one.`);
  const path = resolveGalleryVideo(source);
  if (!path) throw fail('The motion take is not available on this machine.', 404, 'NOT_FOUND');
  const [{ size }, sha256, durationSeconds] = await Promise.all([stat(path), sha256File(path), probeVideoDuration(path)]);
  if (!Number.isFinite(durationSeconds)) throw fail('PortOS could not read the length of this take.');
  return { filename: source, label: take.name, path, size, sha256, durationSeconds };
}

const imageInputs = (guides, images) => Promise.all(images.map(async (item) => {
  const guide = guides.get(item.filename);
  // Only a guide linked to this shot may come from outside the gallery.
  const path = guide ? guide.path : resolveGalleryImage(item.filename);
  if (!path) throw stale(`${item.filename} is no longer available. Choose the references again.`);
  const file = await readCreativeImageReference(item.filename, path);
  return {
    ...file, sha256: await sha256File(path), url: guide?.url ?? `/data/images/${encodeURIComponent(item.filename)}`,
    role: item.role ?? guide?.role ?? 'still', name: item.name ?? guide?.name ?? 'the selected still',
  };
}));

const settingsOf = ({ duration, ratio, resolution, audio }) => ({
  duration, ...(ratio ? { ratio } : {}), ...(resolution ? { resolution } : {}), audio: audio === true,
});

/** Everything one request sends, checked against the saved draft and the live workspace. Nothing is uploaded. */
async function planReferenceTake(workId, shotId, input) {
  const { manifest, body } = await getWorkWithBody(workId);
  const { active, plan, stable } = checkedFilmScript(manifest, body, input);
  const context = await shotContext(manifest, active, plan, stable, shotId);
  const [motion, selected] = await Promise.all([motionInput(context.shot, input.source), imageInputs(context.guides, input.images)]);
  const images = tagReferences(selected);
  const files = images.map((item) => item.filename);
  const compose = async (tagged) => {
    const legend = referenceLegend(images, { tagged });
    const ruled = await withFilmHouseRules({ prompt: [input.prompt, legend.text].join('\n\n'), promptAdditions: [legend] },
      { kind: 'clip', filmShot: { workId, draftId: active.id, shotId, houseRules: input.houseRules } });
    return applyContinuityText(ruled, context.chips, files);
  };
  const [tagged, plain] = await Promise.all([compose(true), compose(false)]);
  const request = {
    model: input.model, prompts: { tagged: tagged.prompt, plain: plain.prompt }, ...settingsOf(input),
    video: { path: motion.path, size: motion.size, durationSeconds: motion.durationSeconds },
    images: images.map(({ filename, path, size, mimeType, tag }) => ({ filename, path, size, mimeType, tag })),
  };
  const live = await previewMotionReference(request);
  const sent = live.tagged ? tagged : plain;
  const inputs = {
    motion: { filename: motion.filename, sha256: motion.sha256, durationSeconds: motion.durationSeconds },
    images: images.map(({ filename, sha256, role, name, tag }) => ({ filename, sha256, role, name, ...(live.tagged ? { tag } : {}) })),
  };
  const revision = createHash('sha256').update(JSON.stringify([shotId, input.model, settingsOf(input), sent.prompt, inputs])).digest('hex');
  return { ...context, motion, images, inputs, sent, live, request, revision };
}

const sameOpenRun = (runs, shotId, revision) => runs.find((run) => run.shotId === shotId && run.revision === revision
  && (OPEN_STATUSES.includes(run.status) || run.status === 'unknown'));
const duplicate = (run) => (run.status === 'unknown'
  ? fail('Runway may already have charged for this request. Check its task history, then dismiss that entry before sending it again.', 409, 'FILM_REFERENCE_UNCONFIRMED')
  : fail('This request is already with Runway.', 409, 'FILM_REFERENCE_DUPLICATE'));

/** The dry run: the inputs and their roles, the facts, what is left out, the exact prompt and the workspace quote. */
export async function previewFilmReferenceTake(workId, shotId, input) {
  const plan = await planReferenceTake(workId, shotId, input);
  const { live, motion, images, sent, matched, chips, guides } = plan;
  const open = sameOpenRun(await readReferenceRuns(workId), shotId, plan.revision);
  const blockers = [];
  if (live.credits === null) blockers.push({ code: 'FILM_REFERENCE_QUOTE_UNAVAILABLE', message: 'Runway did not quote this combination, so it cannot be sent.' });
  if (open) { const { code, message } = duplicate(open); blockers.push({ code, message }); }
  const guidesOf = (role) => (entry) => ({ name: entry.name || entry.slugline, guides: guideFiles(entry).filter((file) => guides.get(file)?.role === role && guides.get(file).path) });
  return {
    dryRun: true, use: 'motion-reference', revision: plan.revision,
    source: { filename: motion.filename, label: motion.label, durationSec: motion.durationSeconds },
    backend: { id: 'runway-creative', label: `${live.label} · Runway Creative`, modelId: input.model },
    settings: settingsOf(input),
    attachments: [
      { kind: 'video', role: 'motion', name: 'Reference video', filename: motion.filename, label: motion.label },
      ...images.map((item, index) => ({ kind: 'image', role: item.role, name: live.tagged ? `@${item.tag}` : `Reference image ${index + 1}`, filename: item.filename, label: item.name, url: item.url })),
    ],
    facts: chips.map(({ id, label, text }) => ({ id, label, text })),
    omissions: referenceOmissions({
      cast: matched.characters.map(guidesOf('cast')), sets: matched.place ? [guidesOf('set')(matched.place)] : [], facts: chips, sent: images.map((item) => item.filename),
    }),
    prompt: input.prompt, promptAdditions: sent.promptAdditions, effectivePrompt: sent.prompt,
    cost: { credits: live.credits, basis: 'Runway workspace credits, quoted by Runway for these settings. The quote is checked again before the charge.' },
    blockers,
  };
}

/** Upload the previewed inputs, confirm the price and generate once. */
export async function submitFilmReferenceTake(workId, shotId, input) {
  const plan = await planReferenceTake(workId, shotId, input);
  if (plan.revision !== input.expectedRevision) throw stale('An input, continuity fact or the prompt changed since the preview. Preview again before submitting.');
  if (plan.live.credits === null || plan.live.credits !== input.expectedCredits) {
    throw fail('Runway’s quote changed since the preview. Nothing was sent; preview again.', 409, 'FILM_REFERENCE_QUOTE_CHANGED');
  }
  const now = new Date().toISOString();
  const run = {
    id: `frt-${randomUUID()}`, shotId, draftId: plan.active.id, status: 'uploading', revision: plan.revision, model: input.model, settings: settingsOf(input),
    credits: plan.live.credits, prompt: plan.sent.prompt, promptAdditions: plan.sent.promptAdditions, inputs: plan.inputs, createdAt: now, updatedAt: now,
  };
  await reserveReferenceRun(workId, run, (runs) => { const open = sameOpenRun(runs, shotId, run.revision); return open ? duplicate(open) : null; });
  let charging = false;
  try {
    const { id: taskId } = await submitMotionReference(plan.request, {
      expectedCredits: run.credits,
      owner: filmSpendOwner(workId),
      beforeCharge: async () => { await patchReferenceRun(workId, run.id, { status: 'submitting' }); charging = true; },
    });
    const running = await patchReferenceRun(workId, run.id, { status: 'running', taskId });
    console.log(`🎬 film reference take ${workId}/${shotId} sent model=${input.model} credits=${run.credits} images=${plan.images.length}`);
    return { draftId: plan.active.id, shotId, run: publicRun(running) };
  } catch (error) {
    // After the paid call starts, any failure is ambiguous: keep the record so it is never silently sent again.
    await patchReferenceRun(workId, run.id, charging
      ? { status: 'unknown', message: ['Runway did not confirm this request. Check its task history before sending it again.',
        error.code?.startsWith?.('RUNWAY_CREATIVE') && error.message].filter(Boolean).join(' ') }
      : { status: 'failed', message: error.message })
      .catch((err) => console.error(`❌ film reference take ${run.id} outcome not saved: ${err.message}`));
    throw error;
  } finally {
    releaseReferenceRun(run.id);
  }
}

async function fileTake(workId, run) {
  let shotGone = false;
  const result = await editDescendantDraftBody(workId, run.draftId, (body) => {
    const shot = filmScript(body).scenes.find((scene) => scene.sceneId === run.shotId);
    shotGone = !shot;
    const count = (shot?.takes ?? []).filter((take) => take.video).length + 1;
    return insertFilmTake(body, run.shotId, run.filename, `Clip ${count} · Motion reference · ${run.model}`);
  });
  if (result.status === 'saved') return patchReferenceRun(workId, run.id, { status: 'filed', message: null });
  if (result.status === 'text-pending') {
    onceDraftTextArrives(result.draftId, run.id, () => actOnFilmReferenceRun(workId, run.shotId, run.id, { action: 'check' }));
    return patchReferenceRun(workId, run.id, { message: 'The latest script text is not on this machine yet. The clip is in Media History and joins the shot when the text is here.' });
  }
  // Already listed by an earlier attempt whose status write was lost.
  if (result.status === 'unchanged' && !shotGone) return patchReferenceRun(workId, run.id, { status: 'filed', message: null });
  return patchReferenceRun(workId, run.id, { message: 'The shot or its draft is no longer in the film. The clip is in Media History.' });
}

async function advance(workId, run) {
  if (run.status === 'imported') return fileTake(workId, run);
  if (run.status !== 'running') return run;
  const { status, failure } = await getRunwayCreativeTask({ id: run.taskId, kind: 'video' });
  if (status === 'failed') {
    return patchReferenceRun(workId, run.id, { status: 'failed', message: failure?.message ?? 'Runway could not finish this clip.', ...(failure ? { failure } : {}) });
  }
  if (status !== 'ready') return run;
  const { ratio, duration, resolution, audio } = run.settings;
  const { key } = await importRunwayCreativeTask({
    id: run.taskId, kind: 'video', prompt: run.prompt, model: run.model, ratio, duration, resolution, audio,
    history: { motionReferenceFile: run.inputs.motion.filename, referenceImageFilenames: run.inputs.images.map((item) => item.filename) },
  });
  const videoId = key.slice('video:'.length);
  const filename = (await getHistoryItem(videoId))?.filename ?? `${videoId}.mp4`;
  return fileTake(workId, await patchReferenceRun(workId, run.id, { status: 'imported', videoId, filename }));
}

/** Read a run's progress and file a finished clip, or dismiss a settled entry. Neither can generate again. */
export function actOnFilmReferenceRun(workId, shotId, runId, { action }) {
  return checkRun(runId, async () => {
    const run = (await readReferenceRuns(workId)).find((item) => item.id === runId && item.shotId === shotId);
    if (!run) throw fail('That Runway take is not on this machine.', 404, 'NOT_FOUND');
    if (action === 'check') return publicRun(await advance(workId, run));
    if (OPEN_STATUSES.includes(run.status)) throw fail('Runway is still working on this take.', 409);
    if (run.status === 'filed') throw fail('This entry records what a take was made from, so it stays with the shot.', 409);
    return publicRun(await patchReferenceRun(workId, runId, { status: 'dismissed' }));
  });
}

/**
 * What a shot test of this request depends on: the motion take, every image's bytes and role, the prompt and the
 * settings. A missing or unlisted file reads as null, so losing an input makes the test stale too.
 */
export async function referenceTestBasis(shot, { source, images, prompt, ...settings }, hashFile = sha256File) {
  const listed = shot.takes.some((take) => take.video && take.filename === source && take.review !== 'rejected');
  const path = listed ? resolveGalleryVideo(source) : null;
  return {
    prompt, settings: settingsOf(settings), motion: [source, path ? await hashFile(path) : null],
    images: await Promise.all(images.map(async ({ filename, role, name }) => {
      const file = locate(filename);
      return [filename, role ?? null, name ?? null, file ? await hashFile(file.path) : null];
    })),
  };
}
