/**
 * Run a commission's sketch set: one text call writes every idea, then each image, clip or tune is
 * made by the queue or renderer that already makes that kind. No Creative Director project, no agent.
 */
import { randomUUID } from 'node:crypto';
import { ServerError } from '../../lib/errorHandler.js';
import { isLocalOnlyModel, LOCAL_ONLY_RUN } from '../../lib/provider/localOnlyModel.js';
import { resolveAspectDimensions } from '../../lib/creative/creativeDirectorPresets.js';
import { fitLocalImageSize } from '../../lib/localImageInputRules.js';
import { STORYBOARD_RENDER_SIZES } from '../../lib/storyboard/storyboardRecipe.js';
import { GENERATION_MODE_LABELS } from '../../lib/generationModes.js';
import { insertSketches, listEarlierSketches, listSeedHistory, listSketches, readSketch, requeueSketch, setSketchCodePrompts, setSketchJob, settleSketch } from './store.js';
import { pickSeeds } from './seeds.js';
import { readSeedCandidates } from './seedSources.js';
import { buildSketchSetPrompt, parseSketchSet, sketchKinds } from './sketchPrompt.js';
import { NO_LOCAL_WRITER, resolveSketchWriter } from './sketchWriter.js';
import { surfaceCommissionSetFailed } from '../creativeCommissions/surface.js';

const running = new Set();

// Commission id → how often it was stopped, so a set that is still being made sees a stop and a later set does not.
const stops = new Map();
const watchStops = (commissionId) => {
  const before = stops.get(commissionId);
  return () => stops.get(commissionId) !== before;
};

const imageParams = async (settings, commission, common) => {
  const [{ resolveQueueableImage, imageJob }, { selectLocalImageModelFromSettings }] = await Promise.all([
    import('../imageGen/queueableParams.js'), import('../imageGen/prepareParams.js'),
  ]);
  const target = await resolveQueueableImage(settings, {
    mode: commission.sketchSet.imageMode, needsInputImages: false,
    pickLocalModel: (inherited) => selectLocalImageModelFromSettings(settings, undefined, undefined, inherited),
  }, { what: 'sketches here. Set it up in Media Gen Settings, or choose another one for this commission', code: 'SKETCH_RENDERER' });
  // A local model with a size limit gets the frame fitted to it; the sketch prompt keeps naming the commission's aspect.
  const frame = frameOf(commission);
  return (await imageJob(target, { ...common, ...(target.localModel ? fitLocalImageSize(target.localModel, frame) : frame) })).params;
};

async function assertClipBackend(settings, { sketchSet: { clipMode: mode }, generation }) {
  const [{ isVideoModeUsable }, { videoFormatIssue }] = await Promise.all([import('../videoGen/modes.js'), import('../../lib/video/videoFormats.js')]);
  const issue = isVideoModeUsable(settings, mode)
    ? videoFormatIssue(mode, generation?.aspectRatio || '16:9', { textOnly: true })
    : `The ${GENERATION_MODE_LABELS[mode]} video backend is not set up. Set it up in Media Gen Settings, or choose another one for this commission.`;
  if (issue) throw new ServerError(issue, { status: 409, code: 'SKETCH_RENDERER' });
}

const frameOf = ({ generation }) => STORYBOARD_RENDER_SIZES[generation?.aspectRatio] ?? STORYBOARD_RENDER_SIZES['16:9'];

async function queueImage({ sketch, commission, settings }) {
  const { enqueueJob } = await import('../mediaJobQueue/index.js');
  const params = await imageParams(settings, commission, { prompt: sketch.request.prompt, creativeSketch: { sketchId: sketch.id } });
  return enqueueJob({ kind: 'image', params, owner: `creative-sketch:${commission.id}` });
}

async function queueClip({ sketch, commission, settings }) {
  const [{ submitVideoGenJob }, { generateBodySchema }, { localDraftClip }] = await Promise.all([
    import('../videoGen/submitJob.js'), import('../../lib/video/videoGenValidation.js'), import('../videoGen/localDraftClip.js'),
  ]);
  const backend = commission.sketchSet.clipMode;
  await assertClipBackend(settings, commission);
  // A hosted backend renders its own default length.
  const body = generateBodySchema.parse({ backend, mode: 'text', prompt: sketch.request.prompt,
    ...resolveAspectDimensions(commission.generation?.aspectRatio, resolveAspectDimensions('16:9')), ...(backend === 'local' && await localDraftClip()) });
  return submitVideoGenJob({ ...body, creativeSketch: { sketchId: sketch.id } }, {});
}

const failSketch = (sketch, err) => {
  console.log(`⏭️ Creative sketch ${sketch.id.slice(0, 8)} not made: ${err.message}`);
  return settleSketch(sketch.id, { status: 'failed', failureReason: err.message });
};

async function queueRender(context) {
  const { sketch } = context;
  try {
    const { jobId } = await (sketch.kind === 'image' ? queueImage(context) : queueClip(context));
    await setSketchJob(sketch.id, jobId);
    return true;
  } catch (err) {
    await failSketch(sketch, err);
    return false;
  }
}

const cancelSketch = ({ id }) => settleSketch(id, { status: 'failed', failureReason: 'The render was canceled.' });

/**
 * Cancel the renders of a commission's sketches that have not started. The render hook writes the reason on each sketch.
 * A sketch in any state can have one: the user parked it, or tried a failed one again in the Render Queue.
 */
async function cancelWaitingRenders(commissionId) {
  const [sketches, { cancelQueuedJobs }] = await Promise.all([
    listSketches({ source: 'commission', sourceId: commissionId, limit: 1000 }), import('../mediaJobQueue/index.js'),
  ]);
  const ids = new Set(sketches.map(({ id }) => id));
  const { canceled } = await cancelQueuedJobs({ match: (job) => ids.has(job.params?.creativeSketch?.sketchId) });
  if (canceled) console.log(`🛑 Creative commission ${commissionId} canceled ${canceled} sketch render(s) that had not started`);
}

/** The commission was paused or deleted: nothing more of its sets is started. What already started finishes. */
export async function stopSketchSet(commissionId) {
  stops.set(commissionId, (stops.get(commissionId) ?? 0) + 1);
  await cancelWaitingRenders(commissionId);
}

const nothingToRenderWith = () => new ServerError('The commission of this idea was deleted or makes something else now, so nothing says how to render it.', { status: 409, code: 'SKETCH_COMMISSION' });

/** A tune has no queue job: this process writes it with the commission's writer, and nothing waits for it. */
async function retryTune(id, { assignment }) {
  const writer = await resolveSketchWriter(assignment);
  const sketch = await requeueSketch(id);
  makeTune(sketch, writer, { enforce: false }).catch(err => console.error(`❌ Creative sketch ${id.slice(0, 8)} could not be settled: ${err.message}`));
  return readSketch(id);
}

/**
 * Try a failed image, clip or tune of a commission again from its saved prompt. A picture or clip is rendered on the
 * renderer the commission has now, with no text model: `queued`, or `failed` when that renderer still cannot run.
 * A tune's code is written again: `running`.
 */
export async function retrySketch(id) {
  const [{ getCommission, ERR_NOT_FOUND }, { getSettings }, { canCheckAgain, checkRemoteRequestAgain, listJobs }] = await Promise.all([
    import('../creativeCommissions/store.js'), import('../settings.js'), import('../mediaJobQueue/index.js'),
  ]);
  const { source_id: commissionId, kind } = await readSketch(id);
  const commission = await getCommission(commissionId).catch(err => { throw err.code === ERR_NOT_FOUND ? nothingToRenderWith() : err; });
  if (!commission.sketchSet) throw nothingToRenderWith();
  if (kind === 'synth') return retryTune(id, commission);
  const settings = await getSettings();
  const sketch = await requeueSketch(id);
  // The Render Queue can already hold a render of this sketch. Wait for that one instead of paying for another.
  const jobs = listJobs().filter(job => job.params?.creativeSketch?.sketchId === id);
  // A clip that its provider accepted is checked again under its own job. Another renderer makes a new one.
  const waiting = jobs.find(job => ['queued', 'running'].includes(job.status))
    ?? jobs.findLast(job => canCheckAgain(job) && job.params.mode === commission.sketchSet.clipMode);
  if (waiting) {
    await setSketchJob(id, waiting.id);
    if (canCheckAgain(waiting)) await checkRemoteRequestAgain(waiting.id);
  }
  else await queueRender({ sketch, commission, settings });
  return readSketch(id);
}

const TUNE_RULES = 'Write an original instrumental of 32 bars at 100 to 120 BPM, about 64 to 77 seconds, with a clear beginning and ending. Use named imports from portos-synth, const declarations and one final export default song(...). Use DSL calls and method chains, literals, arrays, plain objects and simple numeric arithmetic. No callbacks (including each), functions, spread, computed keys or other JavaScript.';

// Each call to the writer is one AI action of the day. The budget guards unattended spending: with `enforce` it
// answers false, and charges nothing, once none is left. The owner's own click is recorded and never refused.
async function chargeTuneCall({ enforce }) {
  const { getDomainBudgetStatus, recordDomainUsage } = await import('../domainUsage.js');
  if (enforce && !(await getDomainBudgetStatus('cos')).withinBudget) return false;
  await recordDomainUsage('cos', { actions: 1 });
  return true;
}

async function makeTune(sketch, { provider, model, effort }, { enforce = true } = {}) {
  try {
    const [{ previewMusicCodePrompt, saveCodeTakeToTrack, writeMusicCode }, { renderLocalSongSynth }, tracks] = await Promise.all([
      import('../musicCode.js'), import('../../lib/songSynth/songSynthLocalRenderer.js'), import('../tracks/index.js'),
    ]);
    const codePrompts = [];
    // Each call's exact input is saved on the sketch before it is sent.
    const writeCode = async (revision) => {
      const brief = { language: 'synth', description: sketch.request.prompt, guidance: TUNE_RULES, ...revision };
      codePrompts.push(previewMusicCodePrompt(brief));
      await setSketchCodePrompts(sketch.id, codePrompts);
      const { code } = await writeMusicCode({ ...brief, providerId: provider.id, model, effort, unattended: true, localOnly: isLocalOnlyModel(provider, model) });
      return code;
    };
    const render = async (code) => {
      const { wav, durationSeconds } = await renderLocalSongSynth(code);
      if (durationSeconds < 60 || durationSeconds > 90) throw new ServerError(`The tune plays for ${Math.round(durationSeconds)} seconds. It must play for 60 to 90.`, { status: 502, code: 'SKETCH_TUNE_LENGTH' });
      return { code, wav };
    };
    if (!await chargeTuneCall({ enforce })) throw new ServerError('The daily AI action budget was used before this tune was written.', { status: 409, code: 'SKETCH_BUDGET' });
    const first = await writeCode();
    // One correction: the writer gets its code and what was wrong with it. With the budget used up, the first reason stands.
    const { code, wav } = await render(first).catch(async (err) => {
      if (!await chargeTuneCall({ enforce })) throw err;
      return render(await writeCode({ current: first, compileError: err.message }));
    });
    const track = await tracks.createTrack({ title: sketch.title });
    try {
      await saveCodeTakeToTrack({ trackId: track.id, wav, prompt: sketch.request.prompt, codeLanguage: 'synth', codeSource: code });
    } catch (err) {
      await tracks.deleteTrack(track.id).catch(() => {});
      throw err;
    }
    await settleSketch(sketch.id, { status: 'ready', mediaKey: `track:${track.id}` });
    console.log(`🎹 Creative sketch ${sketch.id.slice(0, 8)} ready ← track:${track.id}`);
    return true;
  } catch (err) {
    await failSketch(sketch, err);
    return false;
  }
}

// One at a time: a local model and the synth renderer share this machine.
async function makeTunes(sketches, writer, stopped) {
  let made = 0;
  for (const sketch of sketches) {
    if (stopped()) await cancelSketch(sketch);
    else if (await makeTune(sketch, writer)) made += 1;
  }
  if (made < sketches.length && !stopped()) await surfaceCommissionSetFailed(sketches[0]);
  return made;
}

const chooseSeeds = async ({ counts, sources, explorePercent }) => {
  const [candidates, recent] = await Promise.all([readSeedCandidates(), listSeedHistory()]);
  return pickSeeds({ ...candidates, recent, sources, explorePercent, count: sketchKinds(counts).length });
};

const saveIdeas = (items, { commission, runId, writer, seeds, sentPrompt, promptAdditions }) => insertSketches(
  items.map((item, i) => ({ item, seed: seeds[i] })).filter(({ item }) => item).map(({ item: { kind, title, premise, prompt }, seed }) => ({
    kind, title, source: 'commission', sourceId: commission.id, runId, sentPrompt,
    seed: seed && { type: seed.type, refs: seed.refs },
    status: { text: 'ready', synth: 'running' }[kind] ?? 'queued', output: kind === 'text' ? prompt : null,
    request: { premise, ...(kind === 'text' ? {} : { prompt }), promptAdditions, providerId: writer.provider.id, model: writer.model },
  })),
);

async function writeSet({ commission, charge }) {
  const { sketchSet, assignment } = commission;
  const { counts, notes: [note] } = sketchSet;
  const stopped = watchStops(commission.id);
  const { getSettings } = await import('../settings.js');
  const settings = await getSettings();
  // Refuse a renderer or a writer that cannot run before the text call is spent.
  if (counts.image) await imageParams(settings, commission, {});
  if (counts.clip) await assertClipBackend(settings, commission);
  const writer = await resolveSketchWriter(assignment);

  const [{ missingLookNote, resolveCommissionStyleSource }, { getActiveTwinBriefing }, { runPromptThroughProvider }, { assertTextFitsKnownWindow }] = await Promise.all([
    import('../creativeCommissions/styleSource.js'), import('../digitalTwin/digital-twin-context.js'), import('../promptRunner.js'), import('../promptRunner/windowCheck.js'),
  ]);
  const [style, twinBriefing, earlier, seeds] = await Promise.all([
    resolveCommissionStyleSource(commission, { lookOnly: true }),
    getActiveTwinBriefing({ creative: true }),
    listEarlierSketches(commission.id, commission.feedbackWindow),
    note ? [] : chooseSeeds(sketchSet),
  ]);
  const { prompt, promptAdditions } = buildSketchSetPrompt({ commission, frame: frameOf(commission), note, seeds, look: style?.text, twinBriefing, earlier });
  await assertTextFitsKnownWindow(writer.provider, writer.model, prompt, 'The sketch prompt');
  await charge();
  const { text } = await runPromptThroughProvider({ provider: writer.provider, model: writer.model, effort: writer.effort, prompt,
    source: 'creative-sketch-set', ...(isLocalOnlyModel(writer.provider, writer.model) ? LOCAL_ONLY_RUN : { toolFree: true, allowFallback: false }) });
  const items = parseSketchSet(text, counts);

  const runId = `run-${randomUUID()}`;
  const sketches = await saveIdeas(items, { commission, runId, writer, seeds, sentPrompt: prompt, promptAdditions });
  const renders = sketches.filter(({ kind }) => kind === 'image' || kind === 'clip');
  const tunes = sketches.filter(({ kind }) => kind === 'synth');
  let queued = 0;
  for (const sketch of renders) {
    if (stopped()) await cancelSketch(sketch);
    else if (await queueRender({ sketch, commission, settings })) queued += 1;
  }
  const paused = stopped() && renders.length > 0;
  // The render that was being queued during the stop.
  if (stopped()) await cancelWaitingRenders(commission.id);
  console.log(`🎨 Creative commission ${commission.id} wrote ${sketches.length} sketches, ${queued} render(s) queued`);
  const useNote = async () => {
    const { removeSketchNote } = await import('../creativeCommissions/store.js');
    await removeSketchNote(commission.id, note);
  };
  // A set of nothing but tunes has used its note only when one of them plays.
  const onlyTunes = tunes.length === sketches.length;
  if (note && (queued || sketches.some(({ kind }) => kind === 'text'))) await useNote();
  const nothingQueued = renders.length === sketches.length && !queued;
  const shortfall = [
    sketches.length < items.length && `The model wrote ${sketches.length} of ${items.length} sketches.`,
    queued < renders.length && `${renders.length - queued} of ${renders.length} renders could not be queued. Each of those sketches shows its reason.`,
  ].filter(Boolean).join(' ') || null;
  return {
    runId, sketchIds: sketches.map(({ id }) => id), onlyTunes, note: missingLookNote(style),
    // Whether anything is still being made after this answer.
    rendering: !stopped() && queued + tunes.length > 0,
    ...(paused
      ? { status: 'completed', reason: queued
        ? 'The commission was paused while its renders were being queued. Those that had not started were canceled. You can try each of them again.'
        : 'The commission was paused before its renders started. You can try each of them again.' }
      : nothingQueued ? { status: 'failed', reason: 'No render could be queued. Each sketch shows its reason.' }
      : { status: 'completed', reason: shortfall }),
    // Writing a tune can take a local model an hour, so nothing waits for it.
    tunes: makeTunes(tunes, writer, stopped).then(made => (note && onlyTunes && made ? useNote() : null))
      .catch(err => console.error(`❌ Creative commission ${commission.id} could not finish its tunes: ${err.message}`)),
  };
}

/**
 * Make one set. Skipped, with the reason, without a local model for a commission that chose none, or
 * `busy` while an earlier set of it is being written. Throws the reason for every other set it could not make.
 */
export async function runSketchSet({ commission, charge }) {
  if (running.has(commission.id)) return { status: 'skipped', reason: 'A sketch set is already being written', busy: true };
  running.add(commission.id);
  const release = () => running.delete(commission.id);
  try {
    const { onlyTunes, tunes, ...set } = await writeSet({ commission, charge });
    // Until its tunes play, a set of nothing but tunes is still being made, and a second one would take the same note.
    if (onlyTunes) tunes.then(release);
    else release();
    return { ...set, tunes };
  } catch (err) {
    release();
    if (err.code === NO_LOCAL_WRITER) return { status: 'skipped', reason: err.message };
    throw err;
  }
}
