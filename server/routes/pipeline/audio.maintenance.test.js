import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../../lib/http/index.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from '../../lib/testHelper.js';
import { errorMiddleware } from '../../lib/errorHandler.js';

const fixture = vi.hoisted(() => ({ admission: null, issue: null, enqueue: vi.fn(), save: vi.fn() }));
vi.mock('../../lib/maintenanceAdmission.js', async importOriginal => ({
  ...await importOriginal(),
  maintenance: new Proxy({}, { get: (_target, property) => fixture.admission[property] }),
}));
const mediaJobEvents = new EventEmitter();
vi.mock('../../services/mediaJobQueue/index.js', () => ({
  get mediaJobEvents() { return mediaJobEvents; }, enqueueJob: (...args) => fixture.enqueue(...args),
  assertMediaQueueRoom: vi.fn(), listJobs: () => [], partialBatchAdmissionError: error => error,
}));
vi.mock('../../services/pipeline/issueStages.js', () => ({
  updateStageWithLatest: (...args) => fixture.save(...args),
}));
vi.mock('../../services/pipeline/series.js', () => ({}));
vi.mock('../../services/pipeline/issues.js', () => ({
  getIssue: async () => fixture.issue,
  assertStageUnlocked: () => {},
  updateStageWithLatest: (...args) => fixture.save(...args),
}));
vi.mock('../../services/pipeline/seriesCanon.js', () => ({ getSeriesCanon: vi.fn() }));
vi.mock('../../lib/seriesLlmOverride.js', () => ({ resolveSeriesLlmOverride: vi.fn() }));
vi.mock('../../services/pipeline/audio.js', () => ({
  listAllVoices: vi.fn(), synthesizeToFile: vi.fn(), parseVoiceId: vi.fn(),
  extractDialogueLines: vi.fn(), resolveVoiceForLine: vi.fn(),
}));
vi.mock('../../services/pipeline/manuscriptNarration.js', () => ({ narrateProse: vi.fn() }));
vi.mock('../../services/voice/tts.js', () => ({ synthesize: vi.fn() }));
vi.mock('../../services/voice/profiles.js', () => ({
  clearVoiceProfileRender: vi.fn(), recordVoiceProfileRender: vi.fn(), resolveCharacterVoice: vi.fn(),
}));
vi.mock('../../services/pipeline/musicLibrary.js', () => ({
  listMusicLibrary: vi.fn(), importUploadedTrack: vi.fn(), deleteMusicTrack: vi.fn(),
  statMusicTrack: vi.fn(), isSupportedMusicUpload: vi.fn(), MUSIC_UPLOAD_MAX_BYTES: 1024,
  MUSIC_SOURCE: { NONE: 'none', UPLOAD: 'upload', GEN: 'gen' },
}));
vi.mock('../../services/pipeline/musicGen.js', () => ({
  ENGINES: { musicgen: { models: [{ id: 'example-model' }], maxDurationSec: 30 } },
  DEFAULT_ENGINE_ID: 'musicgen', isEngineHealthy: async () => true,
}));
vi.mock('../../services/pipeline/audioCues.js', () => ({ deriveAudioCues: vi.fn(), preserveRenderedCues: vi.fn() }));
vi.mock('../../lib/multipart.js', () => ({ uploadSingle: () => (_req, _res, next) => next() }));
vi.mock('./shared.js', () => ({ mapServiceError: error => error }));

import router from './audio.js';
import { createMaintenanceAdmission } from '../../lib/maintenanceAdmission.js';
import { acquireBackupSnapshotCut } from '../../lib/backupSnapshotBoundary.js';
import { initPipelineAudioMusicHook, __testing } from '../../services/pipeline/audioMusicHook.js';

initPipelineAudioMusicHook();

const generated = { filename: 'synthetic.wav', durationSec: 12, engine: 'musicgen', modelId: 'example-model', model: 'Example' };
const endpoint = kind => `/api/pipeline/issues/example/stages/audio/${kind === 'music' ? 'music/generate' : 'cues/0/render'}`;
let root;
let app;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pipeline-audio-maintenance-'));
  fixture.admission = createMaintenanceAdmission(root);
  fixture.issue = { id: 'example', stages: { audio: { cues: [{ prompt: 'Synthetic audio', engine: 'musicgen' }] } } };
  fixture.enqueue.mockReset().mockResolvedValue({ jobId: 'job-1' });
  fixture.save.mockReset().mockImplementation(async (_id, _stage, update) => {
    const stage = { ...fixture.issue.stages.audio, ...update(fixture.issue.stages.audio) };
    fixture.issue.stages.audio = stage;
    return { issue: fixture.issue, stage };
  });
  app = express();
  app.use(express.json());
  app.use('/api/pipeline', router);
  app.use(errorMiddleware);
});
afterEach(async () => {
  await __testing.settled();
  // The route releases its permit after it has sent the response, and a journal write still
  // pending at removal would recreate the directory. Transactions run in order, so this one
  // (refused when the case left a hold) settles after every earlier write.
  await fixture.admission.admitAsync('test-teardown').catch(() => {});
  rmSync(root, { recursive: true, force: true });
});

describe.each(['music', 'cue'])('queued pipeline %s rendering maintenance', kind => {
  const send = () => request(app).post(endpoint(kind)).send({ prompt: 'Synthetic audio' });

  it('rejects a manual render during Ready before generation or persistence', async () => {
    fixture.admission.begin({ reason: 'Hold new renders', owner: 'Operator' });
    expect(fixture.admission.status().state).toBe('ready');
    const response = await send();
    expect(response.status).toBe(503);
    expect(response.body.code).toBe('MAINTENANCE_HELD');
    expect(fixture.enqueue).not.toHaveBeenCalled();
    expect(fixture.save).not.toHaveBeenCalled();
  });

  it('retains a recovery blocker if the stage save fails after rendering', async () => {
    expect((await send()).status).toBe(202);
    const job = { ...fixture.enqueue.mock.lastCall[0], result: generated };
    fixture.save.mockImplementation(async () => {
      fixture.admission.begin({ reason: 'Drain during save', owner: 'Operator' });
      throw new Error('Stage storage unavailable');
    });
    const permit = fixture.admission.tryAdmit('media', 'job-1');
    permit.run(() => mediaJobEvents.emit('completed', job));
    permit.finish();
    await __testing.settled();
    expect(fixture.admission.status()).toMatchObject({
      state: 'draining', blockers: [expect.objectContaining({ kind: 'settlement', unsettled: true })],
    });
  });

  it('keeps maintenance draining through the backup cut and final stage save', async () => {
    expect((await send()).status).toBe(202);
    const job = { ...fixture.enqueue.mock.lastCall[0], result: generated };
    const permit = fixture.admission.tryAdmit('media', 'job-1');
    const saving = Promise.withResolvers();
    const save = fixture.save.getMockImplementation();
    fixture.save.mockImplementation(async (...args) => { await saving.promise; return save(...args); });
    const releaseCut = await acquireBackupSnapshotCut();
    try {
      permit.run(() => mediaJobEvents.emit('completed', job));
      permit.finish();
      fixture.admission.begin({ reason: 'Drain during backup cut', owner: 'Operator' });
      await vi.waitFor(() => expect(fixture.admission.status().blockers).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'settlement' }),
      ])));
      expect(fixture.save).not.toHaveBeenCalled();
      expect(fixture.admission.status().state).toBe('draining');
      releaseCut();
      await vi.waitFor(() => expect(fixture.save).toHaveBeenCalledTimes(1));
      expect(fixture.admission.status().state).toBe('draining');
      saving.resolve();
      await __testing.settled();
      expect(fixture.admission.status().state).toBe('ready');
      const audio = fixture.issue.stages.audio;
      expect(kind === 'music' ? audio.music.trackFilename : audio.cues[0].trackFilename).toBe('synthetic.wav');
    } finally {
      releaseCut();
      saving.resolve();
      await __testing.settled();
    }
  });
});

describe('queued pipeline music prompts', () => {
  const send = (prompt) => request(app).post(endpoint('music')).send({ prompt });

  it('passes an authored 800-character prompt through unchanged', async () => {
    const prompt = `  ${'a'.repeat(797)}\n`;
    expect((await send(prompt)).status).toBe(202);
    expect(fixture.enqueue).toHaveBeenCalledWith(expect.objectContaining({ params: expect.objectContaining({ prompt }) }));
  });

  it.each([
    ['whitespace-only', ' \t\n '],
    ['over-limit', ` ${'a'.repeat(800)}`],
  ])('rejects a %s prompt before generation or persistence', async (_name, prompt) => {
    expect((await send(prompt)).status).toBe(400);
    expect(fixture.enqueue).not.toHaveBeenCalled();
    expect(fixture.save).not.toHaveBeenCalled();
  });
});
