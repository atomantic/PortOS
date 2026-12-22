import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import express from '../../lib/http/index.js';
import { request } from '../../lib/testHelper.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import planCoverageRoutes from './planCoverage.js';
import { transcribe } from '../../services/voice/stt.js';
import { encodePcm16Wav } from '../../services/musicVideo/lyrics/lyricAlignCore.js';

// No media tools or recognizer run here: the gallery, ffmpeg decode, Whisper and the contact-sheet sampler are stand-ins.
vi.mock('../../lib/pathSafety.js', async (importOriginal) => ({
  ...(await importOriginal()),
  resolveGalleryVideo: (name) => (name === 'take.mp4' ? '/gallery/take.mp4' : null),
}));
vi.mock('../../services/lyricAlignment/pipeline.js', () => ({ decodeSourceToWav: vi.fn(async () => encodePcm16Wav(16000 * 10)) }));
vi.mock('../../services/voice/stt.js', () => ({ STT_TIMEOUT_MS: 30_000, transcribe: vi.fn() }));
vi.mock('../../services/videoInspection.js', () => ({
  videoThumbnailUrl: (name) => `/data/video-thumbnails/${name}`,
  inspectVideoVisuals: vi.fn(async () => ({
    sheetName: 'coverage-sheet-abc-sheet.png',
    meta: { durationSec: 6, sheetColumns: 3, sheetRows: 1, sheetTimesSec: [0, 2, 4], cuts: [3.5] },
  })),
}));

const app = express();
app.use(express.json());
app.use('/api/plan-coverage', planCoverageRoutes);
app.use(errorMiddleware);

const SKILL = resolve(import.meta.dirname, '../../../.agents/skills/portos-plan-coverage/SKILL.md');

// Each `<!-- example: name request|response -->` marker in the skill precedes a json block.
function skillExamples() {
  const examples = {};
  for (const [, name, part, json] of readFileSync(SKILL, 'utf8').matchAll(/<!-- example: ([\w-]+) (request|response) -->\s*```json\n([\s\S]*?)\n```/g)) {
    examples[name] = { ...examples[name], [part]: JSON.parse(json) };
  }
  return examples;
}

beforeEach(() => {
  transcribe.mockReset();
});

describe('/api/plan-coverage', () => {
  it('answers every example in the portos-plan-coverage skill as documented', async () => {
    const examples = skillExamples();
    expect(Object.keys(examples)).toEqual(['film', 'music-video', 'check']);
    for (const [name, { request: body, response }] of Object.entries(examples)) {
      const path = name === 'check' ? '/api/plan-coverage/check' : '/api/plan-coverage/preview';
      const answer = await request(app).post(path).send(body);
      expect(answer.status, name).toBe(200);
      expect(answer.body, name).toMatchObject(response);
    }
  });

  it('refuses a malformed range, an unknown cue kind and an unknown camera move', async () => {
    const base = { editor: 'film', revision: 'r', window: { startSec: 4, endSec: 2 } };
    expect((await request(app).post('/api/plan-coverage/preview').send(base)).status).toBe(400);
    const ok = { ...base, window: { startSec: 0, endSec: 2 } };
    expect((await request(app).post('/api/plan-coverage/preview').send({ ...ok, cues: [{ kind: 'shout', startSec: 1 }] })).status).toBe(400);
    expect((await request(app).post('/api/plan-coverage/preview').send({ ...ok, takes: [{ id: 't', move: 'teleport', syncSec: 0, inSec: 0, outSec: 2 }] })).status).toBe(400);
    expect((await request(app).post('/api/plan-coverage/preview?x=1').send(ok)).status).toBe(400);
  });

  it('round-trips a previewed plan with locks through preview and check', async () => {
    const input = {
      editor: 'music-video', revision: 'r1', window: { startSec: 0, endSec: 6 },
      takes: [{ id: 'a', syncSec: 0, inSec: 0, outSec: 6 }, { id: 'b', framing: 'close', syncSec: 0, inSec: 0, outSec: 6 }],
      cues: [{ kind: 'glance', startSec: 2, source: 'observed' }],
    };
    const { body: first } = await request(app).post('/api/plan-coverage/preview').send(input);
    expect(first.plan.segments.map((seg) => seg.startFrame)).toEqual([0, 48]);
    const locks = [{ ...first.plan.segments[1], locked: true }];
    const { body: again } = await request(app).post('/api/plan-coverage/preview').send({ ...input, cues: [{ kind: 'action', startSec: 4, source: 'observed' }], locks });
    expect(again.plan.segments.map((seg) => [seg.startFrame, seg.endFrame, seg.locked])).toEqual([[0, 48, false], [48, 144, true]]);
    const { body: check } = await request(app).post('/api/plan-coverage/check').send({ input, plan: again.plan });
    expect(check).toMatchObject({ ok: true, totalFrames: 144, expectedFrames: 144 });
  });

  it('transcribes the part of a take inside the range with the local recognizer, as timeline words', async () => {
    transcribe.mockResolvedValue({ text: 'I thought you did.', words: [{ text: 'I', startSec: 0.2, endSec: 0.3 }, { text: 'thought', startSec: 0.35, endSec: 0.7 }] });
    const answer = await request(app).post('/api/plan-coverage/transcribe').send({ filename: 'take.mp4', syncSec: 4, window: { startSec: 5, endSec: 8 } });
    expect(answer.status).toBe(200);
    // Source 1s..4s of the take plays at 5s..8s, so a word 0.2s into that span sits at 5.2s.
    expect(answer.body).toEqual({ sourceStartSec: 1, sourceEndSec: 4, words: [{ text: 'I', startSec: 5.2, endSec: 5.3 }, { text: 'thought', startSec: 5.35, endSec: 5.7 }] });
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(transcribe.mock.calls[0][1]).toMatchObject({ verbose: true, prompt: '', mimeType: 'audio/wav' });
  });

  it('answers 503 when the recognizer is down and 404 for a file outside the gallery', async () => {
    transcribe.mockRejectedValue(new Error('connect ECONNREFUSED'));
    const down = await request(app).post('/api/plan-coverage/transcribe').send({ filename: 'take.mp4', syncSec: 0, window: { startSec: 0, endSec: 2 } });
    expect(down.status).toBe(503);
    expect(down.body.code).toBe('STT_UNAVAILABLE');
    expect((await request(app).post('/api/plan-coverage/transcribe').send({ filename: 'other.mp4', syncSec: 0, window: { startSec: 0, endSec: 2 } })).status).toBe(404);
    expect((await request(app).post('/api/plan-coverage/contact-sheet').send({ filename: '../take.mp4', syncSec: 0 })).status).toBe(400);
  });

  it('separates the sensitive study scan from ordinary coverage', async () => {
    const { inspectVideoVisuals } = await import('../../services/videoInspection.js');
    const answer = await request(app).post('/api/plan-coverage/contact-sheet').send({ filename: 'take.mp4', syncSec: 0, study: true });
    expect(answer.status).toBe(200);
    expect(inspectVideoVisuals).toHaveBeenLastCalledWith('/gallery/take.mp4', expect.objectContaining({
      cachePrefix: 'study-sheet', detectCuts: expect.any(Function),
    }));
    expect(answer.body.cuts).toEqual([3.5]);
  });

  it('returns a timecoded contact sheet of a take on the timeline clock', async () => {
    const answer = await request(app).post('/api/plan-coverage/contact-sheet').send({ filename: 'take.mp4', syncSec: 10 });
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({
      sheetUrl: '/data/video-thumbnails/coverage-sheet-abc-sheet.png', columns: 3, rows: 1, durationSec: 6,
      tiles: [{ index: 0, sourceSec: 0, timelineSec: 10 }, { index: 1, sourceSec: 2, timelineSec: 12 }, { index: 2, sourceSec: 4, timelineSec: 14 }],
      cuts: [13.5],
    });
  });
});
