// Film and Pipeline speech ignores the voice assistant's speed (#28659). Real tts.js; only the engine is stubbed.
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../../lib/mockPathsDataRoot.js';
import { pcmToWavBuffer } from '../../lib/chiptuneRender.js';

const isolated = { dataRoot: () => lazyTempDataRoot('portos-voice-speed-') };
vi.mock('../../lib/paths.js', async importOriginal => makePathsProxy(await importOriginal(), isolated));
vi.mock('../../lib/fileUtils.js', async importOriginal => makePathsProxy(await importOriginal(), isolated));
const speeds = [];
vi.mock('../voice/tts-piper.js', () => ({
  synthesizePiper: async (_text, cfg) => {
    speeds.push(cfg.rate);
    return { wav: pcmToWavBuffer(new Float32Array(2400), { sampleRate: 24000 }), latencyMs: 1 };
  },
  listPiperVoices: async () => [{ voice: 'en_GB-alba-medium' }],
}));
vi.mock('../voice/config.js', async importOriginal => ({
  ...await importOriginal(),
  getVoiceConfig: async () => ({ tts: { engine: 'piper', rate: 1.5, piper: {} } }),
}));
vi.mock('../voice/profiles.js', () => ({
  getProfileForSynthesis: async () => ({ id: 'voice-profile-1', version: 1, engine: 'piper', delivery: { rate: 0.8 } }),
  profileArtifactDirectory: () => '/nonexistent',
}));
vi.mock('../voice/stt.js', () => ({ transcribe: async () => ({ text: '' }) }));

const { renderProjectVoices } = await import('./projectVoiceOver.js');
const { synthesizeToFile } = await import('./audio.js');
const voiceId = 'piper:en_GB-alba-medium';

beforeEach(() => { speeds.length = 0; });
afterAll(cleanupTempDataRoots);

it('speaks a film line and a Pipeline line at 1x while the assistant is at 1.5x', async () => {
  const [film] = await renderProjectVoices([{ id: 'a', text: 'Hello there.', voice: voiceId, startSec: 0 }]);
  expect(film.filename).toBeTruthy();
  await synthesizeToFile({ text: 'Hello there.', voiceId });
  expect(speeds).toEqual([1, 1]);
});

it('keeps the speed an approved voice profile saved', async () => {
  await synthesizeToFile({ text: 'Hello there.', voiceId, profileId: 'voice-profile-1' });
  expect(speeds).toEqual([0.8]);
});
