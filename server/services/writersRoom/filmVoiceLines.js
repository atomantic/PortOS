/**
 * Speak a saved screenplay's lines with local voices and bind them as the draft's Dialogue track.
 *
 * The track is one WAV stem the length of the film. A direct user action; no
 * language model runs. Lines render through the shared content-addressed voice
 * cache, so unchanged lines are not synthesized again.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { PATHS, copyFileGuarded, ensureDir } from '../../lib/fileUtils.js';
import { runFfmpegProcess } from '../../lib/ffmpeg.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { filmScript, filmSpokenLines } from '../../lib/film/filmScript.js';
import { removeTrackTake, selectTrackTake, takeLimitReason } from '../../lib/film/soundtrack/takes.js';
import { FILM_DIALOGUE_LINES_MAX, FILM_LINE_OVER_SEC, filmCastVoices, filmVoicedLines, filmVoiceLinesStatus, filmVoiceMap, filmVoiceSource, filmVoiceTakes } from '../../lib/film/filmVoiceLines.js';
import { FILM_DIALOGUE_FILE_PREFIX } from '../../lib/musicFilename.js';
import { ffmpegMissingError } from '../../lib/ffmpeg/missing.js';

// A short breath between lines stacked in one shot.
const LINE_GAP_SEC = 0.25;
// Lines mixed per FFmpeg process; longer films mix in groups, then mix the groups.
const MIX_GROUP = 48;
// renderProjectVoices renders at most 64 lines per call.
const RENDER_BATCH = 64;
const SAMPLE_RATE = 48000;
const rendering = new Set();

const refuse = (message, code, status = 422, context) => new ServerError(message, { status, code, ...(context ? { context } : {}) });
const rounded = value => Math.round(value * 1000) / 1000;

async function mixStem(lines, out, samples, dir) {
  if (lines.length > MIX_GROUP) {
    const groups = [];
    for (let index = 0; index < lines.length; index += MIX_GROUP) {
      const path = join(dir, `group-${randomUUID()}.wav`);
      await mixStem(lines.slice(index, index + MIX_GROUP), path, samples, dir);
      groups.push({ path, offsetSec: 0 });
    }
    return mixStem(groups, out, samples, dir);
  }
  const { appendVoiceMix, audioPad, findVoiceMixFfmpeg } = await import('../pipeline/audioMux.js');
  const { bin, reason } = await findVoiceMixFfmpeg(lines, false);
  if (!bin) throw reason ? refuse(reason, 'FILM_VOICE_LINES_FFMPEG', 503) : ffmpegMissingError();
  const chains = [];
  appendVoiceMix(chains, lines, 0, [], { pad: audioPad(samples) });
  const result = await runFfmpegProcess({ bin, args: [
    ...lines.flatMap(line => ['-i', line.path]),
    '-filter_complex', chains.join(';'), '-map', '[aout]', '-c:a', 'pcm_s16le', '-f', 'wav', '-y', out,
  ] });
  if (!result.ok) throw refuse(`Could not mix voice lines: ${result.reason}`, 'FILM_VOICE_LINES_MIX', 500);
}

// Up, so that making room by the seconds shown is enough.
const upToTenth = sec => Math.ceil(Math.round(sec * 1000) / 100) / 10;

// A warning for each of the `stored` lines that starts while an earlier one still speaks. Speech that reaches a line only
// past the end of its own shot is left out: that shot's overrun names it. `shotEnds` are the ends of the lines' shots.
function overlapWarnings(stored, shotEnds) {
  const warnings = [];
  const lines = stored.map((line, index) => ({ ...line, endSec: line.startSec + line.durationSec, shotEndSec: shotEnds[index] }));
  lines.sort((a, b) => a.startSec - b.startSec).reduce((longest, line) => {
    const overSec = longest.endSec - line.startSec;
    if (overSec > FILM_LINE_OVER_SEC && line.startSec < longest.shotEndSec) {
      const whose = line.speaker === longest.speaker ? 'their own next' : `${line.speaker}'s`;
      warnings.push(`${longest.speaker} is still speaking for ${upToTenth(overSec).toFixed(1)} s after ${whose} line starts at ${line.startSec.toFixed(1)} s, in shot ${line.shotId}.`);
    }
    return line.endSec > longest.endSec ? line : longest;
  });
  return warnings;
}

/**
 * Render the active draft's spoken lines and bind the stem as its Dialogue track.
 * `contentHash` and `baseRevision` name the saved script and soundtrack the user saw.
 * `respeak` is the index of one stored line to speak again as a new take.
 */
export async function renderFilmVoiceLines(workId, draftId, { contentHash, baseRevision, respeak }) {
  const key = `${workId}\u0000${draftId}`;
  if (rendering.has(key)) throw refuse('Voice lines are already rendering for this draft.', 'FILM_VOICE_LINES_BUSY', 409);
  rendering.add(key);
  try {
    return await renderLines(workId, draftId, { contentHash, baseRevision, respeak });
  } finally {
    rendering.delete(key);
  }
}

async function renderLines(workId, draftId, { contentHash, baseRevision, respeak }) {
  const [{ getWorkWithBody, saveDraftSoundtrack }, { listAllVoices }, { renderProjectVoices, unusedVoiceTake }] = await Promise.all([
    import('./local.js'), import('../pipeline/audio.js'), import('../pipeline/projectVoiceOver.js'),
  ]);
  const { manifest, body } = await getWorkWithBody(workId);
  const draft = manifest.drafts.find(entry => entry.id === manifest.activeDraftVersionId);
  if (draft?.id !== draftId || draft.contentHash !== contentHash || createHash('sha256').update(body).digest('hex') !== contentHash
      || (draft.soundtrack?.revision ?? null) !== baseRevision) {
    throw refuse('The script or soundtrack changed. Reload the film before rendering voice lines.', 'FILM_VOICE_LINES_STALE', 409);
  }
  const tracks = draft.soundtrack?.tracks ?? [];
  const prior = tracks.find(track => track.role === 'dialogue');
  if (!prior) {
    const { checkAudioTrackGrowth } = await import('../videoTimeline/audioTrackLimit.js');
    await checkAudioTrackGrowth(tracks.length, tracks.length + 1);
  }
  // A recorded or imported Dialogue take stays as an alternative; an earlier render is replaced.
  const full = prior && !prior.source && takeLimitReason(prior);
  if (full) throw refuse(full, 'FILM_VOICE_LINES_TAKES');
  const plan = filmScript(body);
  if (plan.issues.length) throw refuse(plan.issues[0], 'FILM_VOICE_LINES_SCRIPT');
  const scripted = filmSpokenLines(plan.scenes);
  if (!scripted.length) throw refuse('Write spoken lines under a speaker name before rendering voice lines.', 'FILM_VOICE_LINES_EMPTY');
  const own = draft.soundtrack?.voices ?? {};
  // Lines of a speaker set to "Recorded, don't speak" are left to the user's own audio.
  const spoken = filmVoicedLines(plan.scenes, own);
  if (!spoken.length) {
    throw refuse("Every speaker is set to Recorded, don't speak, so there is nothing to speak.", 'FILM_VOICE_LINES_EMPTY');
  }
  if (spoken.length > FILM_DIALOGUE_LINES_MAX) {
    throw refuse(`Voice lines render up to ${FILM_DIALOGUE_LINES_MAX} spoken lines; this draft has ${spoken.length}.`, 'FILM_VOICE_LINES_LIMIT');
  }
  // A line without a start of its own follows one with a start, so it cannot be earlier.
  if (spoken.every(({ atSec }) => atSec === null || atSec >= plan.duration)) {
    throw refuse('Every line starts after the film ends. Make the film longer, or start the lines earlier under Lines.', 'FILM_VOICE_LINES_LATE');
  }
  const long = spoken.find(line => line.text.length > 2000);
  if (long) throw refuse(`Shot ${long.shot.sceneId}: a line by ${long.speaker} is longer than 2000 characters. Split it to render it.`, 'FILM_VOICE_LINES_TEXT');

  // Check every speaker before rendering anything, so a missing voice binds nothing.
  const speakers = [...new Set(spoken.map(line => line.speaker))];
  // A speaker without the film's own choice takes the cast member's voice.
  let characters = [];
  if (speakers.some(speaker => !own[speaker])) {
    const { loadWorkCast } = await import('./workCast.js');
    ({ characters } = await loadWorkCast(workId, { studioVoices: true }));
  }
  const allSpeakers = [...new Set(scripted.map(line => line.speaker))];
  const resolved = filmCastVoices(allSpeakers, own, characters);
  // The signature takes the whole map, so it knows which speakers are recorded.
  const voices = filmVoiceMap(resolved);
  const unvoiced = speakers.filter(speaker => !voices[speaker]);
  if (unvoiced.length) {
    throw refuse(`Choose a voice for ${unvoiced.join(', ')} in Voice lines.`, 'FILM_VOICE_MISSING', 422, { speakers: unvoiced });
  }
  const catalog = await listAllVoices();
  const isStudio = speaker => resolved[speaker].fromCast && resolved[speaker].cast.studio;
  const unavailable = speakers.filter(speaker => !isStudio(speaker) && !catalog.some(entry => entry.id === voices[speaker] && entry.downloaded !== false));
  if (unavailable.length) {
    throw refuse(`The voice for ${unavailable.join(', ')} is not installed. Install it in Settings → Voice or choose another voice.`,
      'FILM_VOICE_UNAVAILABLE', 422, { speakers: unavailable });
  }

  const lines = spoken.map((line, index) => ({ id: `line-${index + 1}`, text: line.text, voice: voices[line.speaker], startSec: 0 }));
  // The render's lines stay with it when a recording plays instead and holds the render as a take.
  const priorLines = [prior, ...prior?.takes ?? []].find(audio => audio?.source && audio.lines)?.lines;
  const chosen = filmVoiceTakes(spoken.map(({ shot, speaker, text }) => ({ shotId: shot.sceneId, speaker, text })), priorLines);
  if (respeak !== undefined) {
    if (filmVoiceLinesStatus(prior, plan.scenes, voices) !== 'current' || !lines[respeak]) {
      throw refuse('Render voice lines first, then speak one line again.', 'FILM_VOICE_LINES_STALE', 409);
    }
    chosen[respeak] = unusedVoiceTake(lines[respeak], chosen[respeak]);
  }
  const speak = async (batch) => {
    const takes = Object.fromEntries(lines.map((line, index) => [line.id, chosen[index]]));
    const results = [];
    for (let index = 0; index < batch.length; index += RENDER_BATCH) results.push(...await renderProjectVoices(batch.slice(index, index + RENDER_BATCH), { takes }));
    return results;
  };
  const rendered = await speak(lines);
  // A Studio voice that cannot speak here gives way to the character's catalog voice, for all that speaker's lines.
  const silent = [...new Set(spoken.filter((line, index) => !rendered[index].filename).map(line => line.speaker))]
    .filter(speaker => isStudio(speaker) && resolved[speaker].cast.catalogVoice);
  const warnings = [];
  if (silent.length) {
    const again = lines.flatMap((line, index) => {
      const { speaker } = spoken[index];
      if (!silent.includes(speaker)) return [];
      line.voice = resolved[speaker].cast.catalogVoice;
      if (index === respeak) chosen[index] = unusedVoiceTake(line, chosen[index] - 1);
      return [{ line, index }];
    });
    const results = await speak(again.map(entry => entry.line));
    again.forEach((entry, at) => { rendered[entry.index] = results[at]; });
    warnings.push(...silent.map(speaker => `The Voice Studio voice for ${speaker} cannot speak here, so the catalog voice was used.`));
  }
  const failed = rendered.findIndex(result => !result.filename);
  if (failed !== -1) {
    const { speaker, shot } = spoken[failed];
    throw refuse(`Shot ${shot.sceneId}: could not speak ${speaker}'s line. ${rendered[failed].error ?? ''}`.trim(), 'FILM_VOICE_LINES_RENDER', 422, { speakers: [speaker] });
  }

  // Each line starts where the script puts it, else after the line before it. Shot lengths never change.
  const placed = [];
  const stored = [];
  const overBy = new Map();
  let cursor = 0;
  for (const [index, { shot, atSec }] of spoken.entries()) {
    cursor = atSec ?? cursor + LINE_GAP_SEC;
    placed.push({ filename: rendered[index].filename, path: join(PATHS.audio, rendered[index].filename), offsetSec: rounded(cursor) });
    const { shot: lineShot, speaker, text } = spoken[index];
    stored.push({ shotId: lineShot.sceneId, speaker, text, startSec: rounded(cursor), durationSec: rounded(rendered[index].durationSec),
      ...(chosen[index] ? { take: chosen[index] } : {}) });
    cursor += rendered[index].durationSec;
    overBy.set(shot.sceneId, Math.max(overBy.get(shot.sceneId) ?? 0, cursor - shot.endSec));
  }
  const overruns = [...overBy].filter(([, over]) => over > FILM_LINE_OVER_SEC).map(([sceneId, over]) => ({ sceneId, overSec: upToTenth(over) }));
  warnings.push(...overlapWarnings(stored, spoken.map(({ shot }) => shot.endSec)));

  const samples = Math.round(plan.duration * SAMPLE_RATE);
  const audible = placed.filter(line => line.offsetSec < plan.duration);
  const filename = `${FILM_DIALOGUE_FILE_PREFIX}${createHash('sha256').update(JSON.stringify([samples, audible.map(line => [line.filename, line.offsetSec])])).digest('hex').slice(0, 32)}.wav`;
  const dest = join(PATHS.music, filename);
  if (!(await stat(dest).catch(() => null))?.isFile()) {
    const dir = await mkdtemp(join(tmpdir(), 'portos-film-voices-'));
    try {
      const out = join(dir, filename);
      await mixStem(audible, out, samples, dir);
      // The copy publishes the stem; a backup cut must not capture it half-written.
      await withBackupAssetPublication(async () => {
        await ensureDir(PATHS.music);
        await copyFileGuarded(out, dest);
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  const stem = { filename, label: 'Voice lines', origin: 'generated', durationSec: rounded(plan.duration), source: filmVoiceSource(plan.scenes, voices), lines: stored };
  const base = { role: 'dialogue', gain: 1, muted: false, ...prior, offsetSec: 0 };
  const keepsPrior = prior && !prior.source && prior.filename !== filename;
  const dialogue = keepsPrior ? selectTrackTake(base, stem) : { ...removeTrackTake(base, filename), ...stem };
  const soundtrack = await saveDraftSoundtrack(workId, draftId, { baseRevision, tracks: [...tracks.filter(track => track.role !== 'dialogue'), dialogue] });
  console.log(`🗣️ Film voice lines: ${spoken.length} lines for ${speakers.length} speakers bound as Dialogue on ${workId}`);
  return { soundtrack, filename, lineCount: spoken.length, overruns, warnings };
}
