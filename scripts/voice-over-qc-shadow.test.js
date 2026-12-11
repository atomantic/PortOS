import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pcmToWavBuffer } from '../server/lib/chiptuneRender.js';
import { compareVoiceOverQc } from './voice-over-qc-shadow.js';

const options = { nativePort: '18082', whisperPort: '18083', model: 'synthetic-model' };
const wav = pcmToWavBuffer(new Float32Array(16000), { sampleRate: 16000 });
const cleanRatings = { silence: 'absent', noise: 'absent', pronunciation: 'absent', delivery: 'absent' };

function endpoints({ audio = true, probeTokens = 45, ratings = cleanRatings, heard = 'Keep the lantern by the window.', baselineError = false } = {}) {
  return vi.fn(async (url, init) => {
    expect(init.redirect).toBe('error');
    switch (url) {
      case 'http://127.0.0.1:18082/props':
        return Response.json({ modalities: { audio } });
      case 'http://127.0.0.1:18082/v1/models':
        return Response.json({ data: [{ id: options.model }] });
      case 'http://127.0.0.1:18083/inference':
        expect(init.body.get('prompt')).toBe('');
        expect(init.body.get('language')).toBe('en');
        expect(Buffer.from(await init.body.get('file').arrayBuffer())).toEqual(wav);
        return baselineError ? new Response('', { status: 503 }) : Response.json({ text: heard });
      case 'http://127.0.0.1:18082/v1/chat/completions': {
        const { model, messages, response_format: format } = JSON.parse(init.body);
        const [{ content }] = messages;
        expect(content[0].text).not.toMatch(/lantern|window/);
        const probe = 'ready' in format.json_schema.schema.properties;
        if (!probe) expect(content[1].input_audio).toEqual({ format: 'wav', data: wav.toString('base64') });
        return Response.json({
          model,
          usage: { prompt_tokens: content.length === 2 ? probeTokens : 20 },
          choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(probe ? { ready: true } : ratings) } }],
        });
      }
      default:
        throw new Error('Unexpected endpoint');
    }
  });
}

const samples = (expected) => () => [{ name: 'synthetic', expected, wav }];

beforeEach(() => {
  vi.stubEnv('no_proxy', '127.0.0.1');
  vi.stubEnv('PORTOS_SHARED_SIDECARS', '1');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('voice-over QC shadow study', () => {
  it('requires explicit loopback ports before contacting either service', async () => {
    const transport = endpoints();
    vi.stubGlobal('fetch', transport);
    await expect(compareVoiceOverQc({ ...options, nativePort: 'example.com' }, samples([]))).rejects.toThrow('loopback ports');
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([
    [{ audio: false }, 'does not advertise audio'],
    [{ probeTokens: 20 }, 'did not show evidence'],
  ])('refuses to score if the selected endpoint fails audio preflight', async (endpointOptions, error) => {
    vi.stubGlobal('fetch', endpoints(endpointOptions));
    const makeSamples = vi.fn(samples([]));
    await expect(compareVoiceOverQc(options, makeSamples)).rejects.toThrow(error);
    expect(makeSamples).not.toHaveBeenCalled();
  });

  it('compares the same WAV blindly and keeps the authoritative match when shadow findings disagree', async () => {
    vi.stubGlobal('fetch', endpoints({ ratings: { ...cleanRatings, noise: 'present', delivery: 'uncertain' } }));
    const report = await compareVoiceOverQc(options, samples(['pronunciation']));
    expect(report).toMatchObject({
      audioProbe: { textPromptTokens: 20, audioPromptTokens: 45 },
      providerCostUsd: 0,
      samples: [{
        durationMs: 1000,
        stt: { status: 'matched', similarity: 1, missedProblem: true, latencyMs: expect.any(Number) },
        shadow: { status: 'scored', missed: ['pronunciation'], falsePositives: ['noise'], uncertain: ['delivery'], latencyMs: expect.any(Number) },
      }],
    });
  });

  it('retains speech mismatch when the shadow response is malformed', async () => {
    vi.stubGlobal('fetch', endpoints({ heard: 'Unrelated text.', ratings: {} }));
    const { samples: [result] } = await compareVoiceOverQc(options, samples([]));
    expect(result.stt).toMatchObject({ status: 'mismatch', falsePositive: true });
    expect(result.shadow.status).toBe('unverified');
  });

  it('keeps unavailable STT unverified even if shadow scoring succeeds', async () => {
    vi.stubGlobal('fetch', endpoints({ baselineError: true }));
    const { samples: [result] } = await compareVoiceOverQc(options, samples([]));
    expect(result.stt).toMatchObject({ status: 'unverified', heard: '', similarity: null, falsePositive: false });
    expect(result.shadow.status).toBe('scored');
  });
});
