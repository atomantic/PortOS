import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';

// Real roundsAI behind the real route; only the stored song and the provider
// run are faked, so the response's `sentPrompt` is compared with the text that
// reached the runner.
const mocks = vi.hoisted(() => ({
  getRound: vi.fn(),
  runPromptThroughProvider: vi.fn(),
}));
vi.mock('../services/rounds.js', async () => {
  const actual = await vi.importActual('../services/rounds.js');
  return { ...actual, getRound: mocks.getRound };
});
vi.mock('../services/promptRunner.js', () => ({
  resolveProviderAndModel: vi.fn(async () => ({ provider: { id: 'fake', type: 'api' }, selectedModel: 'm' })),
  assertProvider: vi.fn(),
  runPromptThroughProvider: mocks.runPromptThroughProvider,
}));
vi.mock('../services/roundReferenceAudioImport.js', () => ({
  startReferenceAudioImport: vi.fn(),
  attachReferenceAudioSseClient: vi.fn(),
  cancelReferenceAudioImport: vi.fn(),
}));
vi.mock('../services/audioMidiTranscription.js', async () => {
  const actual = await vi.importActual('../services/audioMidiTranscription.js');
  return { ...actual, startMidiTranscription: vi.fn(), attachMidiTranscriptionSseClient: vi.fn(), cancelMidiTranscription: vi.fn() };
});

import roundsRoutes from './rounds.js';

const makeApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/rounds', roundsRoutes);
  app.use(errorMiddleware);
  return app;
};

const SCORE = `clef: treble\nkey: G\ntime: 4/4\n\n${'| G4q A4q B4q C5q |'.repeat(420)}`.slice(0, 8000);

describe('rounds AI routes return the prompt that reached the runner', () => {
  beforeEach(() => {
    mocks.getRound.mockReset();
    mocks.runPromptThroughProvider.mockReset();
    mocks.getRound.mockResolvedValue({ id: 'song-1', title: 'T', key: 'G major', score: SCORE, sections: [] });
  });

  const sentToRunner = () => mocks.runPromptThroughProvider.mock.calls[0][0].prompt;

  it.each([
    ['POST /generate', '/api/rounds/generate', { brief: 'a lament' }],
    ['POST /:id/generate', '/api/rounds/song-1/generate', { brief: 'a lament', expandExisting: true }],
  ])('%s', async (_name, url, body) => {
    mocks.runPromptThroughProvider.mockResolvedValue({ text: JSON.stringify({ title: 'T', notation: 'C - G' }), model: 'm' });
    const res = await request(makeApp()).post(url).send(body);
    expect(res.status).toBe(200);
    expect(res.body.sentPrompt).toBe(sentToRunner());
    expect(res.body.sentPrompt).toContain('Brief: a lament');
    expect(res.body.promptAdditions.map((a) => a.id)).toContain('creative-latitude');
  });

  it('POST /:id/derive-parts sends the whole 8,000-character score', async () => {
    mocks.runPromptThroughProvider.mockResolvedValue({
      text: JSON.stringify({ parts: [{ id: 'bass', score: 'clef: bass\n| G2w |' }] }),
      model: 'm',
    });
    const res = await request(makeApp()).post('/api/rounds/song-1/derive-parts').send({});
    expect(res.status).toBe(200);
    expect(SCORE).toHaveLength(8000);
    expect(sentToRunner()).toContain(SCORE);
    expect(res.body.sentPrompt).toBe(sentToRunner());
    expect(res.body.promptAdditions.map((a) => a.id)).toContain('voicing-rules');
  });
});
