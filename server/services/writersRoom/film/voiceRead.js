/** Speak one Film line with a local voice into the audio library (#25167). Nothing is bound: the editor offers the file as a take. */
import { randomUUID } from 'node:crypto';
import { measureWavAudio } from '../../../lib/wavAudioFile.js';
import { atomicWrite } from '../../../lib/fileCore.js';
import { voiceInstructions } from '../../../lib/voice/performance.js';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { ServerError } from '../../../lib/errorHandler.js';
import { PATHS, copyFileGuarded, ensureDir } from '../../../lib/fileUtils.js';
import { withBackupAssetPublication } from '../../../lib/backupSnapshotBoundary.js';
import { renderProjectVoices, unusedVoiceTake } from '../../pipeline/projectVoiceOver.js';

/** Resolves to the finished take. The same line and voice reuse one file unless `again` asks for a new read. */
export async function readFilmLine(input, signal) {
  if (input.engine) return directedTake(input, signal);
  const { text, voice, again } = input;
  const line = { id: 'read', text, voice, startSec: 0 };
  const [read] = await renderProjectVoices([line], again ? { takes: { read: unusedVoiceTake(line) } } : {});
  if (!read?.filename) throw new ServerError(read?.error ?? 'The voice returned no audio.', { status: 422, code: 'FILM_VOICE_READ' });
  const filename = read.filename.replace(/^dialogue-/, 'film-read-');
  const dest = join(PATHS.music, filename);
  if (!(await stat(dest).catch(() => null))?.isFile()) {
    // The copy publishes the take; a backup cut must not capture it half-written.
    await withBackupAssetPublication(async () => {
      await ensureDir(PATHS.music);
      await copyFileGuarded(join(PATHS.audio, read.filename), dest);
    });
  }
  return { filename, label: text.trim().replace(/\s+/g, ' ').slice(0, 80), origin: 'generated', durationSec: Math.round(read.durationSec * 1000) / 1000,
    generation: { provider: 'Local voice', model: voice, input: text } };
}

async function directedTake(input, signal) {
  const { renderPerformance } = await import('../../voice/performance.js');
  const { wav, modelRevision } = await renderPerformance(input, signal);
  signal?.throwIfAborted();
  const audio = measureWavAudio(wav);
  if (!audio?.peak || audio.nonFinite) throw new ServerError('No audible speech returned.', { status: 422 });
  const filename = `film-read-${randomUUID().replaceAll('-', '')}.wav`;
  await withBackupAssetPublication(() => atomicWrite(join(PATHS.music, filename), wav));
  // A film can travel to another instance. Keep reference files and local profile identifiers private.
  const details = [voiceInstructions(input), input.referenceId && 'Local voice reference', `Seed ${input.seed}`, input.text];
  return { filename, label: input.text.trim().slice(0, 80), origin: 'generated', durationSec: audio.durationMs / 1000,
    generation: { provider: 'Local voice', model: [input.engine, modelRevision].filter(Boolean).join(' · '), input: details.filter(Boolean).join('\n') } };
}
