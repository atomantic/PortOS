/** Persist and audition one Runway audio candidate per Film draft, across requests and restarts. */
import { randomUUID } from 'node:crypto';
import { ServerError } from '../../../lib/errorHandler.js';
import { createRecordWriteQueue } from '../../../lib/fileWriteQueue.js';
import { filmScript } from '../../../lib/film/filmScript.js';
import { filmCuePicture, filmCuePictureStale, filmShotRange } from '../../../lib/film/soundtrack/cuePicture.js';
import { keepTrackTake, selectTrackTake, takeLimitReason, trackTakesRole } from '../../../lib/film/soundtrack/takes.js';
import { soundtrackTrackKey } from '../../../lib/film/soundtrack/cues.js';
import { filmCueSourceSchema } from '../../../lib/film/soundtrack/cueGenerationValidation.js';
import { RUNWAY_VIDEO_AUDIO_SECONDS } from '../../../lib/runwayCreativeValidation.js';
import { writersRoomSoundtrackSchema } from '../../../lib/writersRoomValidation.js';
import { ensureInstanceId } from '../../instanceIdentity.js';
import { inspectRunwayCreative, previewRunwayCreative, submitRunwayCreative, getRunwayCreativeTask, importRunwayCreativeTask } from '../../runwayCreative/media.js';
import { queueWorkWrite, notFound } from '../_shared.js';
import { getWork, readDraftFile, saveManifest, announceWorkChanged } from '../workManifest.js';
import { contentHash } from '../textIndex.js';
import { saveDraftSoundtrackNow } from '../drafts.js';
import { withFilmCueReference } from './audioCueReference.js';
import { filmSpendOwner } from '../../../lib/musicVideo/musicVideoSpend.js';

const operations = createRecordWriteQueue();
const invalid = (message, status = 422) => new ServerError(message, { status, code: 'FILM_AUDIO_CUE' });
const snapshotOf = draft => ({ contentHash: draft.contentHash, finishingRevision: draft.finishing?.revision ?? null,
  soundtrackRevision: draft.soundtrack?.revision ?? null });

async function readDraft(workId, draftId, snapshot) {
  const work = await getWork(workId);
  const draft = work.drafts.find(item => item.id === draftId);
  if (!draft) throw notFound('Draft version');
  const body = await readDraftFile(workId, draftId);
  const plan = filmScript(body);
  if (snapshot && (work.activeDraftVersionId !== draftId || contentHash(body) !== snapshot.contentHash
    || Object.entries(snapshotOf(draft)).some(([key, value]) => value !== snapshot[key]))) {
    throw invalid('The saved draft, finishing or soundtrack changed. Reload and preview again.', 409);
  }
  if (snapshot && plan.issues.length) throw invalid(plan.issues[0]);
  return { work, draft, plan };
}

function candidateResponse(draft) {
  const { revision = null, candidate = null } = draft.audioCue ?? {};
  return { candidate, candidateRevision: revision };
}

function changeCandidate(draft, candidate) {
  const previousCandidateRevision = draft.audioCue?.revision ?? null;
  draft.audioCue = { revision: randomUUID(), candidate };
  return { ...candidateResponse(draft), previousCandidateRevision };
}

async function writeCandidate(work, draft, candidate) {
  const result = changeCandidate(draft, candidate);
  // Candidate execution state is machine-local; leave the federated record clock alone.
  await saveManifest(work.id, work, { announce: false });
  announceWorkChanged(work.id, draft.id, 'audioCue');
  return result;
}

function assertCandidate(draft, id) {
  if (draft.audioCue?.candidate?.id !== id) throw invalid('This audio candidate changed. Reload the draft.', 409);
  return draft.audioCue.candidate;
}

// Candidates saved before the dedicated tools existed carry no tool or flag: they are picture-synced Seed Audio.
const TOOL_BY_SOURCE = { voice: 'generate_speech', seed: 'generate_speech', effects: 'generate_sound_effect', music: 'generate_music' };
const pictureDependent = candidate => candidate.pictureDependent !== false;
const creativeRequest = candidate => ({ kind: 'audio', model: candidate.model, prompt: candidate.prompt,
  ...(candidate.tool ? { audioTool: candidate.tool } : {}), ...(candidate.generatedSeconds ? { audioSeconds: candidate.generatedSeconds } : {}),
  ...(pictureDependent(candidate) ? { uploadedReference: true } : {}) });
const rangeOf = candidate => ({ startShotId: candidate.picture[0].shotId, endShotId: candidate.picture.at(-1).shotId });
const cutSnapshot = (draftId, snapshot) => ({ draftId, ...snapshot, target: 'film' });

const PROMPT_ADDITION = {
  seed: { effects: 'Generate isolated sound effects and ambience synced to the picture. Avoid music, speech and dialogue.', score: 'Generate a score synced to the picture. Avoid speech and dialogue.' },
  effects: { sync: 'Generate isolated sound effects and ambience synced to the picture. No speech, dialogue or music.', text: 'Generate isolated sound effects and ambience for this passage. No speech, dialogue or music.' },
  music: { score: 'Generate an instrumental score for this passage. No vocals, lyrics, speech or sound effects.' },
};

export function previewFilmCue(workId, draftId, input) {
  return operations(`${workId}:${draftId}`, async () => {
    const { draft, plan } = await readDraft(workId, draftId, input);
    if (draft.audioCue?.candidate) throw invalid('Finish or discard the current audio candidate first.', 409);
    const { source = 'seed' } = input;
    // Picture goes to Runway only for Seed Audio and for an explicitly synced effects pass; music, speech and text-only effects never stage video.
    const sync = source === 'seed' || (source === 'effects' && input.syncPicture !== false);
    const range = filmShotRange(plan.scenes, input.startShotId, input.endShotId);
    if (!range.length) throw invalid('Choose a start and end shot in script order.');
    const picture = filmCuePicture(plan.scenes, draft.finishing, input.startShotId, input.endShotId);
    const durationSec = Math.round((range.at(-1).endSec - range[0].startSec) * 1000) / 1000;
    // Whole seconds that cover the cut; playback is trimmed back to durationSec when attached.
    const generatedSeconds = Math.ceil(durationSec);
    if (sync) {
      const { min, max } = RUNWAY_VIDEO_AUDIO_SECONDS;
      if (durationSec < min) throw invalid(`This range is ${durationSec} seconds. Extend it to at least ${min} seconds for Runway.`);
      if (durationSec > max) throw invalid(`Shorten the range to ${max} seconds or less for Runway.`);
      const absent = picture.filter(shot => !shot.take);
      if (absent.length) throw invalid(`Shots without a usable take: ${absent.map(shot => shot.shotId).join(', ')}.`);
    }
    // A spoken line is the prompt itself, so nothing is added to it.
    const lead = source === 'voice' ? null : source === 'effects' ? PROMPT_ADDITION.effects[sync ? 'sync' : 'text'] : source === 'music' ? PROMPT_ADDITION.music.score : PROMPT_ADDITION.seed[input.role];
    const additions = [...(lead ? [lead] : []), ...(input.includeSoundNotes ? range.filter(shot => shot.sound).map(shot => `Shot ${shot.sceneId}: ${shot.sound}`) : [])];
    const prompt = [input.prompt, ...additions].join('\n\n').trim();
    if (prompt.length > 8000) throw invalid('The prompt with its additions exceeds 8000 characters. Shorten it.');
    const catalog = await inspectRunwayCreative();
    const model = catalog.models.audio.find(item => item.id === input.model && (item.source ?? 'seed') === (source === 'voice' ? 'seed' : source)
      && (!sync || item.videoReference?.localUpload) && (source !== 'music' || item.instrumental === true));
    if (!model) throw invalid(sync ? 'Runway did not confirm a model that accepts a local video reference. Refresh its models.'
      : 'Runway did not confirm this model for a text-only audio pass. Refresh its models.');
    const bounds = sync ? model.videoReference : model.seconds;
    if (bounds && (sync ? durationSec : generatedSeconds) < bounds.min) throw invalid(`Extend this range to at least ${bounds.min} seconds for this model.`);
    if (bounds && generatedSeconds > bounds.max) throw invalid(`Shorten this range to ${bounds.max} seconds or less for this model.`);
    if (prompt.length > model.promptLimit || prompt.includes('\0') || !prompt.isWellFormed()) throw invalid('The prompt and its additions exceed the model limit or contain invalid text.');
    const snapshot = snapshotOf(draft);
    const candidate = { id: randomUUID(), instanceId: await ensureInstanceId(), workId, draftId, status: 'preview',
      ...snapshot, picture, durationSec, role: input.role, model: input.model, prompt, additions,
      source, tool: TOOL_BY_SOURCE[source], pictureDependent: sync, ...(['seed', 'voice'].includes(source) ? {} : { generatedSeconds }) };
    // The estimate comes from Runway's estimator for these exact arguments; a missing or failed estimate stays unknown.
    const estimate = () => previewRunwayCreative(creativeRequest(candidate))
      .then(result => result?.credits ?? null).catch(() => null);
    const save = async (extra) => {
      // Read before the queue: every save of this film waits behind it, and Runway can take its time to answer.
      const credits = await estimate();
      return queueWorkWrite(workId, async () => {
        const { work, draft: latest } = await readDraft(workId, draftId, snapshot);
        if (latest.audioCue?.candidate) throw invalid('Another audio candidate already exists.', 409);
        return writeCandidate(work, latest, { ...candidate, credits, ...extra });
      });
    };
    if (!sync) return save({});
    return withFilmCueReference(workId, cutSnapshot(draftId, snapshot), rangeOf(candidate), draft.finishing?.frame, candidate.picture, async referenceFile => {
      if (referenceFile.size > bounds.maxBytes) throw invalid('The prepared reference exceeds the model upload limit. Shorten the range.');
      if (referenceFile.durationSeconds < bounds.min || referenceFile.durationSeconds > bounds.max) throw invalid(`The encoded range must be ${bounds.min}–${bounds.max} seconds. Adjust the range.`);
      return save({ limits: { min: bounds.min, max: bounds.max, maxBytes: bounds.maxBytes }, size: referenceFile.size, referenceHash: referenceFile.sha256, referenceDuration: referenceFile.durationSeconds });
    });
  });
}

// Every paid submission consumes its durable preview before the network call. An ambiguous response (including
// interruption at this boundary) can be investigated in Runway, but replaying its ID can never bill again.
async function generate(workId, draftId, candidate) {
  const { draft, plan } = await readDraft(workId, draftId, candidate);
  if (filmCuePictureStale(candidate, plan.scenes, draft.finishing)) throw invalid(pictureDependent(candidate) ? 'The reference picture changed. Preview again.' : 'The shots anchoring this cue changed. Preview again.', 409);
  const persist = patch => queueWorkWrite(workId, async () => {
    const { work, draft: latest } = await readDraft(workId, draftId, patch.status === 'submitting' ? candidate : undefined);
    const current = assertCandidate(latest, candidate.id);
    return writeCandidate(work, latest, { ...current, ...patch });
  });
  const submit = async referenceFile => {
    await persist({ status: 'submitting' });
    const result = await submitRunwayCreative({ ...creativeRequest(candidate), ...(referenceFile ? { referenceFile } : {}) }, { owner: filmSpendOwner(workId) })
      .catch((error) => ({ error }));
    if (!result.error) return persist({ status: 'running', taskId: result.id });
    return persist({ status: 'unknown', ...(result.error.code?.startsWith?.('RUNWAY_CREATIVE') ? { message: result.error.message } : {}) });
  };
  // Text-only passes never render or stage picture.
  if (!pictureDependent(candidate)) return submit(null);
  return withFilmCueReference(workId, cutSnapshot(draftId, snapshotOf(draft)), rangeOf(candidate), draft.finishing?.frame, candidate.picture, async referenceFile => {
    if (referenceFile.durationSeconds !== candidate.referenceDuration || referenceFile.size !== candidate.size || referenceFile.sha256 !== candidate.referenceHash) {
      throw invalid('The prepared reference changed. Discard this preview and preview again.', 409);
    }
    return submit(referenceFile);
  });
}

async function attach(workId, draftId, candidate, input) {
  return queueWorkWrite(workId, async () => {
    const { work, draft, plan } = await readDraft(workId, draftId, input);
    const current = assertCandidate(draft, candidate.id);
    if (current.status !== 'imported') throw invalid('Import the candidate before attaching it.');
    if (filmCuePictureStale(current, plan.scenes, draft.finishing)) throw invalid('The picture in this range changed. Generate against the new picture or keep the audio in the library.', 409);
    const tracks = draft.soundtrack?.tracks ?? [];
    const spoken = current.role === 'voiceover';
    const target = input.trackKey ? tracks.find(track => soundtrackTrackKey(track) === input.trackKey) : null;
    // Only a score or effect placed at a shot can go stale against its picture. Speech and film-wide tracks keep plain provenance.
    const anchored = !spoken && (!input.trackKey || (target?.id && target.anchorShotId));
    const made = anchored ? { runwayCue: filmCueSourceSchema.parse({ model: current.model, prompt: current.prompt, picture: current.picture,
      durationSec: current.durationSec, taskId: current.taskId, tool: current.tool, pictureDependent: current.pictureDependent,
      generatedSeconds: current.generatedSeconds }) } : { generation: { provider: 'Runway Creative', model: current.model, input: current.prompt } };
    const take = { filename: current.filename, label: input.label, origin: 'generated', ...(current.mediaSec ? { durationSec: current.mediaSec } : {}), ...made };
    let nextTracks;
    if (input.trackKey) {
      if (!target || !trackTakesRole(target, current.role)) throw invalid('Choose a track of the same kind for this audio.', 409);
      const full = takeLimitReason(target, current.filename);
      if (full) throw invalid(full);
      nextTracks = tracks.map(track => (track !== target ? track : input.keep ? keepTrackTake(track, take) : selectTrackTake(track, take)));
    } else {
      if (!spoken && tracks.some(track => track.role === 'master')) throw invalid('Remove the master before attaching a score or effects cue.');
      const shot = plan.scenes.find(item => item.sceneId === current.picture[0].shotId);
      nextTracks = [...tracks, { ...take, id: `cue-${current.id}`, role: current.role, gain: input.gain, offsetSec: 0, muted: false,
        anchorShotId: shot.sceneId, anchorAtSec: shot.startSec,
        // Speech plays to its end; a score or effect stops with the shots it was made for.
        ...(spoken ? {} : { endSec: current.durationSec }) }];
    }
    const next = writersRoomSoundtrackSchema.parse({ baseRevision: input.soundtrackRevision, tracks: nextTracks });
    const result = changeCandidate(draft, null);
    const soundtrack = await saveDraftSoundtrackNow(work, draft, next);
    announceWorkChanged(workId, draftId, 'audioCue');
    return { ...result, soundtrack };
  });
}

export function actOnFilmCue(workId, draftId, input) {
  return operations(`${workId}:${draftId}`, async () => {
    const { draft } = await readDraft(workId, draftId);
    const candidate = assertCandidate(draft, input.id);
    if (input.action !== 'discard' && (candidate.instanceId !== await ensureInstanceId() || candidate.workId !== workId || candidate.draftId !== draftId)) {
      throw invalid('This candidate belongs to another install or draft. Open it there, or discard it here.', 409);
    }
    if (input.action === 'generate') return candidate.status === 'preview' ? generate(workId, draftId, candidate) : candidateResponse(draft);
    if (input.action === 'attach') return attach(workId, draftId, candidate, input);
    let next = null;
    if (input.action === 'refresh') {
      if (candidate.status !== 'running') return candidateResponse(draft);
      const result = await getRunwayCreativeTask({ id: candidate.taskId, kind: 'audio' });
      next = { ...candidate, status: result.status, ...(result.outputs ? { outputs: result.outputs } : {}), ...(result.failure ? { failure: result.failure } : {}) };
    }
    if (input.action === 'import') {
      if (candidate.status === 'imported') return candidateResponse(draft);
      if (candidate.status !== 'ready' || !candidate.outputs?.some(output => output.index === input.outputIndex)) throw invalid('Choose an available audio output.');
      const result = await importRunwayCreativeTask({ ...creativeRequest(candidate), id: candidate.taskId, outputIndex: input.outputIndex });
      next = { ...candidate, ...result, status: 'imported' };
    }
    return queueWorkWrite(workId, async () => {
      const { work, draft: latest } = await readDraft(workId, draftId);
      assertCandidate(latest, candidate.id);
      return writeCandidate(work, latest, next);
    });
  });
}
