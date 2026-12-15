import { randomUUID } from 'node:crypto';
import { it, expect, afterAll } from 'vitest';
import { checkHealth, ensureSchema, query, close } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { read, save } from './db.js';

const health = await checkHealth();
const ready = requireDbOrSkip('Track audio intelligence', health.connected, health.error);
afterAll(close);
it.skipIf(!ready)('persists separate takes and replaces their hash and analysis together', async () => {
  await ensureSchema();
  const trackId = `track-${randomUUID()}`;
  await query('INSERT INTO tracks (id, title) VALUES ($1, $2)', [trackId, 'Synth fixture']);
  try {
    const record = { trackId, audioFilename: 'take.wav', audioSha256: 'a'.repeat(64), audioAnalysis: { bpm: 96 }, waveformPeaks: [], stems: null, midiTranscription: null, lyricCues: null };
    await save(record);
    expect(await read(trackId, record.audioFilename)).toEqual(record);
    expect(await read(trackId, 'other.wav')).toBeNull();
    const revised = { ...record, audioSha256: 'b'.repeat(64), audioAnalysis: { bpm: 120 } };
    await save(revised);
    expect(await read(trackId, record.audioFilename)).toEqual(revised);
  } finally {
    await query('DELETE FROM tracks WHERE id=$1', [trackId]);
  }
});
