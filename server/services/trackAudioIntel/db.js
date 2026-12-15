/** Read and upsert render-keyed intelligence in the install-local PostgreSQL store. */
import { query } from '../../lib/db.js';
import { toPgJson } from '../../lib/pgJson.js';

export async function read(trackId, audioFilename) {
  const { rows } = await query('SELECT audio_sha256, data FROM track_audio_intel WHERE track_id=$1 AND audio_filename=$2', [trackId, audioFilename]);
  return rows.length ? { trackId, audioFilename, audioSha256: rows[0].audio_sha256, ...rows[0].data } : null;
}

export async function save(record) {
  const { trackId, audioFilename, audioSha256, ...data } = record;
  await query(`INSERT INTO track_audio_intel (track_id, audio_filename, audio_sha256, data)
    VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT (track_id, audio_filename)
    DO UPDATE SET audio_sha256=EXCLUDED.audio_sha256, data=EXCLUDED.data`,
  [trackId, audioFilename, audioSha256, toPgJson(data)]);
  return record;
}
