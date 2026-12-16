import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';
import { ANALYSIS_VERSION } from '../../lib/audioAnalysis.js';

vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-track-intel-') }));
vi.mock('../tracks/index.js', () => ({ getTrack: vi.fn(async (id) => ({ id, audioFilename: 'take.wav', renders: [] })) }));
vi.mock('../sharing/recordEvents.js', () => ({ emitRecordInvalidated: vi.fn() }));
afterAll(cleanupTempDataRoots);

const { PATHS } = await import('../../lib/fileUtils.js');
const { getTrackIntel, resolveTrackAudio, setTrackMidiTranscription } = await import('./index.js');

describe('track audio intelligence MIDI pointer', () => {
  it('adds the transcription to a measured take without remeasuring it', async () => {
    const bytes = Buffer.from('fixture audio bytes');
    await mkdir(PATHS.music, { recursive: true });
    await writeFile(join(PATHS.music, 'take.wav'), bytes);
    const row = {
      trackId: 'track-1', audioFilename: 'take.wav', audioSha256: createHash('sha256').update(bytes).digest('hex'),
      audioAnalysis: { version: ANALYSIS_VERSION, bpm: 96 }, waveformPeaks: [], stems: null, midiTranscription: null, lyricCues: null,
    };
    await writeFile(join(PATHS.data, 'track-audio-intel.json'), JSON.stringify([row]));

    const midiTranscription = { filename: 'take-midi.mid', model: 'small', beatGrid: null, bpm: null, createdAt: '2026-01-01T00:00:00.000Z' };
    await setTrackMidiTranscription(await resolveTrackAudio('track-1'), midiTranscription);
    expect(await getTrackIntel('track-1')).toEqual({ ...row, midiTranscription });
    expect(JSON.parse(await readFile(join(PATHS.data, 'track-audio-intel.json'), 'utf8'))).toHaveLength(1);
  });
});
