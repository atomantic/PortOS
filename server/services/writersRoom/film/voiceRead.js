/** Speak one Film line with a local voice into the audio library (#25167). Nothing is bound: the editor offers the file as a take. */
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { ServerError } from '../../../lib/errorHandler.js';
import { PATHS, copyFileGuarded, ensureDir } from '../../../lib/fileUtils.js';
import { withBackupAssetPublication } from '../../../lib/backupSnapshotBoundary.js';
import { renderProjectVoices } from '../../pipeline/projectVoiceOver.js';

/** Resolves to the finished take. The same line and voice reuse one file. */
export async function readFilmLine({ text, voice }) {
  const [read] = await renderProjectVoices([{ id: 'read', text, voice, startSec: 0 }]);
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
