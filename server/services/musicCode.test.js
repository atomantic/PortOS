import { createHash } from 'node:crypto';
import { describe, it, expect, vi } from 'vitest';

const publishMusicTake = vi.hoisted(() => vi.fn(async ({ take }) => ({
  track: { id: 'track-1', renders: [take] },
  filename: 'music-test.wav',
})));
const getTrack = vi.hoisted(() => vi.fn(async () => ({ id: 'track-1', prompt: 'saved prompt' })));

vi.mock('./musicTakePublication.js', () => ({ publishMusicTake }));
vi.mock('./tracks/index.js', () => ({ getTrack }));
vi.mock('./promptRunner.js', async (importOriginal) => ({
  ...(await importOriginal()),
  resolveProviderAndModel: vi.fn(),
  runPromptThroughProvider: vi.fn(),
}));

import { SONG_SYNTH_VERSION } from '../lib/songSynth/songSynthLanguage.js';
import { SONG_SYNTH_REFERENCE } from '../lib/songSynth/songSynthReference.js';
import { SPLASH_ORIGIN } from '../lib/splashRuntime.js';
import { resolveProviderAndModel, runPromptThroughProvider } from './promptRunner.js';
import { previewMusicCodePrompt, saveCodeTakeToTrack, writeMusicCode } from './musicCode.js';

const stereoWav = (seconds, sampleRate = 8000) => {
  const frames = seconds * sampleRate;
  const dataBytes = frames * 4;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
};

describe('musicCode Strudel prompt', () => {
  it('lists the five local palette names alongside synths while still forbidding samples() and URLs', () => {
    const { sentPrompt } = previewMusicCodePrompt({
      language: 'strudel',
      description: 'energetic electro groove',
    });

    for (const sound of ['"bd"', '"sd"', '"hh"', '"oh"', '"pluck"', '"sbd"', '"sawtooth"', '"white"']) {
      expect(sentPrompt).toContain(sound);
    }
    expect(sentPrompt).toContain('s("piano")');
    expect(sentPrompt).toContain('samples(...)');
    expect(sentPrompt).toMatch(/URLs.*fail/i);
    expect(sentPrompt).toContain('Never load or fetch anything');
  });

  it('leaves Tone.js and SuperCollider prompts unaffected by the Strudel palette', () => {
    const tone = previewMusicCodePrompt({ language: 'tonejs', description: 'ambient pad' }).sentPrompt;
    const sc = previewMusicCodePrompt({ language: 'supercollider', description: 'ambient pad' }).sentPrompt;
    expect(tone).not.toContain('portos-palette');
    expect(sc).not.toContain('portos-palette');
  });
});

describe('musicCode PortOS Synth prompt', () => {
  it('lets the composer sing the supplied lyrics using the sampler phrase contract', () => {
    const { sentPrompt } = previewMusicCodePrompt({ language: 'synth', lyrics: 'Sea glass' });
    expect(sentPrompt).toContain('sing these with Chimera');
    expect(sentPrompt).toContain('"origin":"chimera"');
    expect(sentPrompt).not.toContain('nothing is sung');
  });

  it.each(['creation', 'revision'])('shows the exact %s rules and brief sent to the provider', async (mode) => {
    const current = 'export default song({bpm:90,bars:4},{keys:note("c4")});\n// @synth-studio {"patches":[{"track":"keys","layer":0,"voice":{"blend":0.4}}]}';
    const guidance = 'A · -18 LUFS · -3.5 dBTP estimated. Soften oscillator two.';
    const input = {
      language: 'synth',
      description: 'Match the unmetered keys from the supplied score',
      ...(mode === 'revision' ? { current } : {}),
      guidance,
      durationSec: 12,
    };
    const { sentPrompt, promptAdditions } = previewMusicCodePrompt(input);
    const rules = promptAdditions.find((addition) => addition.id === 'code-rules').text;
    expect(sentPrompt).toContain(input.description);
    expect(sentPrompt).toContain('exactly 12 seconds');
    expect(sentPrompt).toContain('Use the supplied score and any measured mix report. Never claim to have listened.');
    expect(sentPrompt).not.toMatch(/complete language|anything else fails to compile|Compose real music|Shape intro, build, peak/);
    expect(rules).not.toMatch(/complete language|anything else fails to compile|Compose real music/);
    for (const wording of [
      'Use the inline reference as a portable guide.',
      'If you already have workspace tools, you may inspect',
      'server/lib/songSynth/',
      'Use the existing compiler and Studio validator to verify additional syntax or behavior',
      'If you lack workspace tools, stick to the inline guide and avoid guessing.',
      "prioritize the source's timing, tuning, dynamics, timbres and rests",
      'add percussion or quantization only when the source or request calls for it',
      'compare measured onsets, pitch and levels',
      'Only reuse local sample IDs already in the score.',
      'Keep existing visual edits on revision.',
    ]) {
      expect(rules).toContain(wording);
      expect(sentPrompt).toContain(wording);
    }
    expect(promptAdditions).toContainEqual(expect.objectContaining({ id: 'guidance', text: guidance }));
    if (mode === 'revision') expect(sentPrompt).toContain(current);
    expect(sentPrompt).toContain(guidance);
    const edited = current.replace('0.4', '0.2');
    resolveProviderAndModel.mockResolvedValueOnce({ provider: { id: 'composer' }, selectedModel: 'test' });
    runPromptThroughProvider.mockResolvedValueOnce({ text: edited });
    await expect(writeMusicCode(input)).resolves.toMatchObject({ code: edited });
    expect(runPromptThroughProvider).toHaveBeenCalledWith(expect.objectContaining({ prompt: sentPrompt }));
  });

  it('sends the inline guide and includes compile feedback only for Synth', () => {
    const { sentPrompt, promptAdditions } = previewMusicCodePrompt({
      language: 'synth',
      description: 'a slow build',
      compileError: 'Line 3: "piano" is not a sound',
    });
    expect(sentPrompt).toContain(SONG_SYNTH_REFERENCE);
    expect(sentPrompt).toContain('Return ONLY the module');
    expect(sentPrompt).toContain('Line 3: "piano" is not a sound');
    expect(promptAdditions.find((addition) => addition.id === 'compile-error')).toMatchObject({ text: 'Line 3: "piano" is not a sound' });
    expect(promptAdditions.find((addition) => addition.id === 'code-rules')).toMatchObject({ label: 'PortOS Synth writing rules' });
    const clean = previewMusicCodePrompt({ language: 'synth', description: 'a slow build' });
    expect(clean.promptAdditions.find((addition) => addition.id === 'compile-error')).toBeUndefined();

    // Only the score language takes a compile error; the others ignore one.
    for (const language of ['strudel', 'tonejs', 'supercollider']) {
      const other = previewMusicCodePrompt({ language, description: 'a slow build', durationSec: 12, compileError: 'Line 2: unknown sound' });
      expect(other.sentPrompt).not.toContain('Line 2');
      expect(other.sentPrompt).not.toContain('server/lib/songSynth/');
      expect(other.sentPrompt).toContain('Compose real music:');
      expect(other.sentPrompt).toContain('Shape intro, build, peak and ending to fit that length');
      expect(other.promptAdditions.find((addition) => addition.id === 'compile-error')).toBeUndefined();
    }
  });

  it('pins the runtime version of a saved take', async () => {
    const source = 'export default song({ bpm: 104, bars: 4 }, { kick });';
    publishMusicTake.mockClear();
    await saveCodeTakeToTrack({ trackId: 'track-1', wav: stereoWav(1), codeLanguage: 'synth', codeSource: source, runtimeVersion: '9.9.9' });
    expect(publishMusicTake.mock.calls[0][0].take.codeProvenance).toMatchObject({ language: 'synth', runtimeVersion: SONG_SYNTH_VERSION });
  });
});

describe('saveCodeTakeToTrack provenance', () => {
  it('stores a song take as engine code with the pinned runtime, and leaves a plain take alone', async () => {
    const source = 'export default song({ bpm: 104, bars: 4 }, { kick });';
    const wav = stereoWav(1);
    const saved = await saveCodeTakeToTrack({
      trackId: 'track-1',
      wav,
      prompt: 'neon',
      title: 'Night',
      codeLanguage: 'synth',
      codeSource: source,
      runtimeVersion: '9.9.9',
      seed: 3,
      tempoBpm: 104,
    });
    expect(saved.durationSec).toBe(1);
    expect(publishMusicTake).toHaveBeenCalledWith(expect.objectContaining({
      take: expect.objectContaining({
        engine: 'code',
        durationSec: 1,
        codeProvenance: {
          language: 'synth',
          source,
          sourceHash: createHash('sha256').update(source).digest('hex'),
          seed: 3,
          runtimeVersion: SONG_SYNTH_VERSION,
          policyVersion: '1',
          settings: { durationSec: 1, sampleRate: 8000, channels: 2, tempoBpm: 104 },
        },
      }),
    }));

    publishMusicTake.mockClear();
    await saveCodeTakeToTrack({ trackId: 'track-1', wav, prompt: 'strudel groove' });
    const plain = publishMusicTake.mock.calls[0][0].take;
    expect(plain.engine).toBe('code');
    expect(plain.codeProvenance).toBeUndefined();
  });
});

describe('local-only model isolation', () => {
  const provider = {
    id: 'splash', type: 'api', splashBacked: true, endpoint: `${SPLASH_ORIGIN}/v1`, apiKey: 'splash',
  };
  const request = { language: 'synth', providerId: 'splash', model: 'inkling2-mini', localOnly: true };

  it('accepts the shipped LM Studio preset, whose key is a placeholder', async () => {
    resolveProviderAndModel.mockResolvedValueOnce({ provider: { id: 'lmstudio', type: 'api', endpoint: 'http://localhost:1234/v1', apiKey: 'lm-studio' }, selectedModel: 'small' });
    runPromptThroughProvider.mockResolvedValueOnce({ text: 'export default song({}, {});' });
    await expect(writeMusicCode({ ...request, providerId: 'lmstudio', model: 'small' })).resolves.toMatchObject({ llm: { model: 'small' } });
  });

  it('accepts the Splash placeholder without enabling tools or fallback', async () => {
    resolveProviderAndModel.mockResolvedValueOnce({ provider, selectedModel: request.model });
    runPromptThroughProvider.mockResolvedValueOnce({ text: 'export default song({}, {});' });
    await expect(writeMusicCode(request)).resolves.toMatchObject({ code: 'export default song({}, {});' });
    expect(runPromptThroughProvider).toHaveBeenCalledWith(expect.objectContaining({
      provider, model: request.model, toolFree: true, allowFallback: false,
      timeout: 900_000, absoluteTimeoutMs: 7_200_000, allowExtendedAbsoluteTimeout: true,
    }));
  });

  it.each([
    { endpoint: 'https://example.test/v1' },
    { endpoint: 'http://127.0.0.1:8675/v1' },
    { apiKey: 'private-test-key' },
    { apiKeyEnvVar: 'TEST_API_KEY' },
    { type: 'cli' },
    { splashBacked: false },
    { gatewayBacked: true },
    { orcarouterBacked: true },
    { envVars: { EXAMPLE_API_KEY: 'private-test-key' } },
  ])('refuses an ineligible route (%j)', async (overrides) => {
    runPromptThroughProvider.mockClear();
    resolveProviderAndModel.mockResolvedValueOnce({ provider: { ...provider, ...overrides }, selectedModel: request.model });
    await expect(writeMusicCode(request)).rejects.toMatchObject({ code: 'MUSIC_CODE_LOCAL_PROVIDER_REQUIRED' });
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
  });
});
