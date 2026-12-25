/**
 * Save the auditioned WAV and its recipe alongside an immutable Voice Studio base take.
 *
 * Storage: `asset-file-db-indexed` — local voice_profiles rows and owner-only WAVs use
 * the existing backup, operator-only playback and profile withdrawal boundaries. Never federated.
 */
import { createHash, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { withTransaction } from '../../lib/db.js';
import { ServerError } from '../../lib/errorHandler.js';
import { atomicWrite } from '../../lib/fileCore.js';
import { toPgJson } from '../../lib/pgJson.js';
import { measureWavAudio } from '../../lib/wavAudioFile.js';
import { MAX_SAMPLE_FRAMES, MAX_SAMPLE_OUTPUTS, MIN_SAMPLE_FRAMES, SAMPLE_RATE } from '../../lib/voice/sampleControls.js';
import { getVoiceProfileRequired, withVoiceProfileAssignment, persistVoiceProfile, profileArtifactDirectory, queueVoiceProfileLifecycle, sanitizeVoiceProfile } from './profiles.js';

const store = (path, bytes) => atomicWrite(path, bytes, { mode: 0o600, dirMode: 0o700 });

// Accept exactly the browser encoder's mono PCM16 shape. General WAV readers tolerate
// truncated data chunks and alternate layouts that would invalidate saved frame offsets.
function recording(encoded) {
  const bytes = Buffer.from(encoded, 'base64');
  const info = measureWavAudio(bytes);
  if (!info?.peak || info.channels !== 1 || info.sampleRate !== SAMPLE_RATE || info.bitsPerSample !== 16 ||
    bytes.length !== 44 + info.frames * 2 || bytes.readUInt32LE(4) !== bytes.length - 8 ||
    bytes.readUInt32LE(40) !== bytes.length - 44 || bytes.readUInt32LE(28) !== SAMPLE_RATE * 2) {
    throw new ServerError('Expected audible 48 kHz mono PCM16 WAV audio.', { status: 400 });
  }
  return { bytes, frames: info.frames, sha256: createHash('sha256').update(bytes).digest('hex') };
}

function readOutput({ audioBase64, label, start, end, settings }, baseFrames) {
  const { bytes, frames, sha256 } = recording(audioBase64);
  if (end > baseFrames || end - start < MIN_SAMPLE_FRAMES || frames !== Math.round((end - start) / settings.pace)) {
    throw new ServerError('The clip length does not match the selection and pace.', { status: 400 });
  }
  const metadata = { id: randomUUID(), label, start, end, settings, frames, sha256, createdAt: new Date().toISOString() };
  return { bytes, metadata };
}

export async function createSampleVoice(request) {
  if (!request.from) return publishSample(request);
  return withVoiceProfileAssignment(async () => {
    const origin = await getVoiceProfileRequired(request.from);
    if (origin.engine !== 'auk' || !origin.sourceAssets.length) {
      throw new ServerError('Select a saved AuK preview.', { status: 400 });
    }
    return publishSample(request, origin.originProfileId || origin.id);
  });
}

async function publishSample({ label, baseBase64, output, generator }, originProfileId) {
  const base = recording(baseBase64);
  if (base.frames > MAX_SAMPLE_FRAMES) throw new ServerError('Base recording is too long.', { status: 413 });
  const { bytes, metadata } = readOutput(output, base.frames);
  const id = randomUUID();
  const directory = profileArtifactDirectory(id);
  const profile = sanitizeVoiceProfile({
    id, label, originProfileId, library: true, kind: 'sample', engine: 'sample', voiceId: `sample:${id}`, modelRevision: 'voice-editor-v1',
    sourceAssets: [{ filename: 'base.wav', sha256: base.sha256 }],
    sample: { frames: base.frames, generator, outputs: [metadata] },
  });
  return withBackupAssetPublication(async () => {
    try {
      await store(join(directory, 'source', 'base.wav'), base.bytes);
      await store(join(directory, 'source', `${metadata.id}.wav`), bytes);
      return await persistVoiceProfile(profile);
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  });
}

function editOutputs(id, change, afterCommit) {
  const edit = async client => {
    const { rows } = await client.query('SELECT data FROM voice_profiles WHERE id = $1 FOR UPDATE', [id]);
    const profile = sanitizeVoiceProfile(rows[0]?.data);
    if (!profile?.sample) throw new ServerError('Sample voice not found.', { status: 404 });
    const update = async outputs => {
      profile.sample.outputs = outputs;
      profile.version += 1;
      profile.updatedAt = new Date().toISOString();
      await client.query('UPDATE voice_profiles SET data = $2::jsonb, updated_at = $3 WHERE id = $1',
        [id, toPgJson(profile), profile.updatedAt]);
      return profile;
    };
    return change(profile.sample, update);
  };
  return queueVoiceProfileLifecycle(id, () => withBackupAssetPublication(async () => {
    const profile = await withTransaction(edit);
    // A rollback must leave the original WAV intact. Keep cleanup inside the backup lease.
    await afterCommit?.();
    return profile;
  }));
}

export async function addSampleOutput(id, output) {
  return editOutputs(id, async ({ frames, outputs }, update) => {
    if (outputs.length >= MAX_SAMPLE_OUTPUTS) throw new ServerError('Remove a clip to save another output.', { status: 409 });
    const { bytes, metadata } = readOutput(output, frames);
    const path = join(profileArtifactDirectory(id), 'source', `${metadata.id}.wav`);
    await store(path, bytes);
    try {
      return await update([metadata, ...outputs]);
    } catch (error) {
      await rm(path, { force: true });
      throw error;
    }
  });
}

export function renameSampleOutput(id, outputId, { label }) {
  return editOutputs(id, ({ outputs }, update) => {
    const clean = label.trim();
    const index = outputs.findIndex(output => output.id === outputId);
    if (index < 0) throw new ServerError('Voice output not found.', { status: 404 });
    const next = outputs.map((output, i) => (i === index ? { ...output, label: clean } : output));
    return update(next);
  });
}

export function deleteSampleOutput(id, outputId) {
  return editOutputs(id, ({ outputs }, update) => {
    const remaining = outputs.filter(output => output.id !== outputId);
    if (remaining.length === outputs.length) throw new ServerError('Voice output not found.', { status: 404 });
    return update(remaining);
  }, () => rm(join(profileArtifactDirectory(id), 'source', `${outputId}.wav`), { force: true }));
}
