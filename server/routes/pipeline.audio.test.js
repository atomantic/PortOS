import { access } from 'node:fs/promises';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  pipelineState,
  pipelineSpies,
  transcribeMock,
  musicLibraryStore,
  queuedAudio,
  enqueueAudioMock,
  completeAudioJob,
  makeApp,
  universeSvc,
} from './pipeline.testFixtures.js';
import { request } from '../lib/testHelper.js';
import { acquireBackupSnapshotCut } from '../lib/backupSnapshotBoundary.js';
import { compareSpeech } from '../lib/speechMatch.js';
import * as tracks from '../services/tracks/index.js';

vi.mock('../services/tracks/index.js', async (importOriginal) => ({ ...await importOriginal(), listTracks: vi.fn(async () => []) }));
vi.mock('../services/writersRoom/store.js', () => ({ writersRoomStore: () => ({ listSoundtrackAudioNames: vi.fn(async () => []) }) }));
vi.mock('../services/musicVideo/projects/projects.js', async (importOriginal) => ({ ...await importOriginal(), listProjectFields: vi.fn(async () => []) }));

describe('pipeline audio and music routes', () => {
  describe('audio stage routes', () => {
    async function seedIssueWithStoryboards(app) {
      const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
      const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });
      await request(app).patch(`/api/pipeline/issues/${iss.body.id}`).send({
        stages: {
          storyboards: {
            scenes: [{
              slugline: 'INT. KITCHEN — NIGHT',
              dialogue: [
                { character: 'JEAN', line: 'I told you he was coming.' },
                { character: 'DON CARLOS', line: 'Quiet now.' },
              ],
            }],
          },
        },
      });
      return iss.body;
    }

    it('POST /tts/preview forwards a canonical Qwen3 preset to synthesis', async () => {
      const voiceTts = await import('../services/voice/tts.js');
      vi.mocked(voiceTts.synthesize).mockResolvedValueOnce({
        wav: Buffer.from('qwen3-wav'), latencyMs: 12, engine: 'qwen3-tts',
      });
      const app = makeApp();

      const r = await request(app)
        .post('/api/pipeline/tts/preview')
        .send({ voiceId: 'qwen3-tts:warm-narrator' });

      expect(r.status).toBe(200);
      expect(r.headers['x-tts-engine']).toBe('qwen3-tts');
      expect(voiceTts.synthesize).toHaveBeenCalledWith(expect.any(String), {
        engine: 'qwen3-tts',
        voice: 'warm-narrator',
      });
    });

    it('POST /tts/preview keeps the façade status: unknown voice is 400, an internal fault stays 500', async () => {
      const voiceTts = await import('../services/voice/tts.js');
      const { ServerError } = await import('../lib/errorHandler.js');
      vi.mocked(voiceTts.synthesize)
        .mockRejectedValueOnce(new ServerError('unknown piper voice: nope', { status: 400, code: 'UNKNOWN_VOICE' }))
        .mockRejectedValueOnce(new Error('unknown voice asset kind: weights'));
      const app = makeApp();

      const unknownVoice = await request(app).post('/api/pipeline/tts/preview').send({ voiceId: 'piper:nope' });
      expect(unknownVoice.status).toBe(400);
      expect(unknownVoice.body.code).toBe('UNKNOWN_VOICE');

      const internal = await request(app).post('/api/pipeline/tts/preview').send({ voiceId: 'piper:nope' });
      expect(internal.status).toBe(500);
    });

    it('POST /audio/extract-lines populates lines[] from storyboards dialogue', async () => {
      const app = makeApp();
      const iss = await seedIssueWithStoryboards(app);
      const r = await request(app)
        .post(`/api/pipeline/issues/${iss.id}/stages/audio/extract-lines`)
        .send({});
      expect(r.status).toBe(200);
      expect(r.body.lineCount).toBe(2);
      expect(r.body.stage.lines).toHaveLength(2);
      expect(r.body.stage.lines[0].text).toMatch(/coming/);
    });

    it('POST /audio/extract-lines 409s on second call without force:true', async () => {
      const app = makeApp();
      const iss = await seedIssueWithStoryboards(app);
      await request(app).post(`/api/pipeline/issues/${iss.id}/stages/audio/extract-lines`).send({});
      const r = await request(app)
        .post(`/api/pipeline/issues/${iss.id}/stages/audio/extract-lines`)
        .send({});
      expect(r.status).toBe(409);
    });

    it('POST /audio/extract-lines with force:true replaces existing lines', async () => {
      const app = makeApp();
      const iss = await seedIssueWithStoryboards(app);
      await request(app).post(`/api/pipeline/issues/${iss.id}/stages/audio/extract-lines`).send({});
      const r = await request(app)
        .post(`/api/pipeline/issues/${iss.id}/stages/audio/extract-lines`)
        .send({ force: true });
      expect(r.status).toBe(200);
      expect(r.body.lineCount).toBe(2);
    });

    it('POST /audio/lines/:idx/render persists audioFilename on the matching line', async () => {
      const app = makeApp();
      const iss = await seedIssueWithStoryboards(app);
      await request(app).post(`/api/pipeline/issues/${iss.id}/stages/audio/extract-lines`).send({});
      const r = await request(app)
        .post(`/api/pipeline/issues/${iss.id}/stages/audio/lines/0/render`)
        .send({});
      expect(r.status).toBe(200);
      expect(r.body.filename).toMatch(/^vo-mock-/);
      expect(r.body.lineIdx).toBe(0);
      expect(r.body.engine).toBe('kokoro');
      // Refetch the issue and confirm the audio filename landed.
      const issAfter = await request(app).get(`/api/pipeline/issues/${iss.id}`);
      expect(issAfter.body.stages.audio.lines[0].audioFilename).toMatch(/^vo-mock-/);
    });


    describe('spoken-text verification (#10250)', () => {
      // The mocked synthesizeToFile mirrors the real verify step (stubbed transcribe
      // + compareSpeech) so the route's expectedSpeech hand-off and verification
      // persistence are exercised; the real service path is covered in audio.test.js.
      const renderWithVerification = async (app, iss) => {
        const audio = await import('../services/pipeline/audio.js');
        audio.synthesizeToFile.mockImplementationOnce(async ({ text, expectedSpeech }) => {
          const heard = await transcribeMock(Buffer.from('w'), { prompt: '' }).catch(() => null);
          return {
            filename: `vo-mock-${++pipelineState.uuidCounter}.wav`, latencyMs: 1, engine: 'kokoro',
            verification: heard
              ? { ...compareSpeech(expectedSpeech || text, heard.text), heard: heard.text }
              : { status: 'unverified', similarity: null, heard: '' },
          };
        });
        return request(app).post(`/api/pipeline/issues/${iss.id}/stages/audio/lines/0/render`).send({});
      };
      const seed = async (app) => {
        const iss = await seedIssueWithStoryboards(app);
        await request(app).post(`/api/pipeline/issues/${iss.id}/stages/audio/extract-lines`).send({});
        return iss;
      };

      it('marks a read that matches the script as matched', async () => {
        const app = makeApp();
        const iss = await seed(app);
        const script = (await request(app).get(`/api/pipeline/issues/${iss.id}`)).body.stages.audio.lines[0].text;
        transcribeMock.mockResolvedValueOnce({ text: script });
        const r = await renderWithVerification(app, iss);
        expect(r.body.verification).toMatchObject({ status: 'matched', similarity: 1 });
        expect(transcribeMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ prompt: '' }));
      });

      it('marks a different read as mismatch, keeps what was heard, and accepts it via expectedSpeech', async () => {
        const app = makeApp();
        const iss = await seed(app);
        transcribeMock.mockResolvedValue({ text: 'completely different words about nothing at all' });
        const r = await renderWithVerification(app, iss);
        expect(r.status).toBe(200);
        expect(r.body.verification).toMatchObject({ status: 'mismatch', heard: 'completely different words about nothing at all' });
        const stored = (await request(app).get(`/api/pipeline/issues/${iss.id}`)).body.stages.audio.lines[0];
        expect(stored.verification.status).toBe('mismatch');

        // "Accept as spoken": the heard text becomes the expectation and the chip flips.
        const accepted = await request(app)
          .patch(`/api/pipeline/issues/${iss.id}/stages/audio/lines/0`)
          .send({ expectedSpeech: 'completely different words about nothing at all' });
        expect(accepted.status).toBe(200);
        expect(accepted.body.stage.lines[0].verification.status).toBe('matched');

        // The next render compares against expectedSpeech.
        const again = await renderWithVerification(app, iss);
        expect(again.body.verification.status).toBe('matched');
        transcribeMock.mockReset();
      });

      it('is unverified, and the render still succeeds, when STT is down', async () => {
        const app = makeApp();
        const iss = await seed(app);
        transcribeMock.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
        const r = await renderWithVerification(app, iss);
        expect(r.status).toBe(200);
        expect(r.body.verification).toEqual({ status: 'unverified', similarity: null, heard: '' });
        const stored = (await request(app).get(`/api/pipeline/issues/${iss.id}`)).body.stages.audio.lines[0];
        expect(stored.audioFilename).toMatch(/^vo-mock-/);
        expect(stored.verification.status).toBe('unverified');
      });

      const storedLine = async (app, iss) => (await request(app).get(`/api/pipeline/issues/${iss.id}`)).body.stages.audio.lines[0];
      const patchLine = (app, iss, patch) => request(app).patch(`/api/pipeline/issues/${iss.id}/stages/audio/lines/0`).send(patch);

      it('marks a recording out of date and unmatched once its words change, until they change back', async () => {
        const app = makeApp();
        const iss = await seed(app);
        const script = (await storedLine(app, iss)).text;
        transcribeMock.mockResolvedValueOnce({ text: script });
        const rendered = await renderWithVerification(app, iss);
        expect(rendered.body.stage.lines[0]).toMatchObject({ renderedFrom: { text: script, voiceId: null } });
        expect(rendered.body.stage.lines[0].outdated).toBeUndefined();

        const edited = await patchLine(app, iss, { text: 'Something else entirely, said much later.' });
        expect(edited.body.stage.lines[0]).toMatchObject({ outdated: true, verification: { status: 'mismatch' } });
        expect(edited.body.issue.stages.audio.lines[0].outdated).toBe(true);
        expect((await storedLine(app, iss)).outdated).toBe(true);

        const restored = await patchLine(app, iss, { text: script });
        expect(restored.body.stage.lines[0].verification.status).toBe('matched');
        expect(restored.body.stage.lines[0].outdated).toBeUndefined();
      });

      it("marks a recording out of date when the line's voice or its character's voice changes", async () => {
        const app = makeApp();
        const universe = await universeSvc.createUniverse({ name: 'Voices' });
        const cast = (voiceId) => universeSvc.updateUniverse(universe.id, { characters: [{ id: 'chr-jean', name: 'Jean', voiceId }] });
        await cast('kokoro:af_heart');
        const series = await request(app).post('/api/pipeline/series').send({ name: 'V', universeId: universe.id });
        const iss = (await request(app).post(`/api/pipeline/series/${series.body.id}/issues`).send({ title: 'I' })).body;
        await request(app).patch(`/api/pipeline/issues/${iss.id}`).send({
          stages: { audio: { lines: [
            { id: 'line-001', characterId: 'chr-jean', text: 'Hello.' },
            { id: 'line-002', characterId: 'chr-jean', text: 'Recorded before this field.', audioFilename: 'vo-old.wav' },
          ] } },
        });
        transcribeMock.mockResolvedValueOnce({ text: 'Hello.' });
        expect((await renderWithVerification(app, iss)).status).toBe(200);
        expect((await storedLine(app, iss)).outdated).toBeUndefined();

        await cast('kokoro:am_adam');
        expect((await storedLine(app, iss)).outdated).toBe(true);
        const lines = (await request(app).get(`/api/pipeline/issues/${iss.id}`)).body.stages.audio.lines;
        expect(lines[1].outdated).toBeUndefined();

        await cast('kokoro:af_heart');
        const other = await patchLine(app, iss, { voiceIdOverride: 'kokoro:am_adam' });
        expect(other.body.stage.lines[0].outdated).toBe(true);
      });
    });

    describe('narration segment review (#10258)', () => {
      // Same stub shape as renderWithVerification: transcribe + compareSpeech.
      const stubVerifiedSynth = async () => {
        const audio = await import('../services/pipeline/audio.js');
        audio.synthesizeToFile.mockImplementationOnce(async ({ text, expectedSpeech }) => {
          const heard = await transcribeMock(Buffer.from('w'), { prompt: '' }).catch(() => null);
          return {
            filename: `vo-mock-${++pipelineState.uuidCounter}.wav`, durationMs: 900, latencyMs: 1, engine: 'kokoro', voiceId: 'kokoro:af_heart',
            verification: heard
              ? { ...compareSpeech(expectedSpeech || text, heard.text), heard: heard.text }
              : { status: 'unverified', similarity: null, heard: '' },
          };
        });
      };

      it('re-renders a mismatched segment, then accepts what was heard as spoken', async () => {
        const app = makeApp();
        const text = 'The AI woke at dawn.';
        transcribeMock.mockResolvedValueOnce({ text: 'The ay eye woke at dawn' });
        await stubVerifiedSynth();
        const rerender = await request(app).post('/api/pipeline/tts/narrate/segment').send({ text, voiceId: 'kokoro:af_heart' });
        expect(rerender.status).toBe(200);
        expect(rerender.body).toMatchObject({ durationMs: 900, engine: 'kokoro', verification: { status: 'mismatch', heard: 'The ay eye woke at dawn' } });
        expect(rerender.body.filename).toMatch(/^vo-mock-/);

        const accepted = await request(app).patch('/api/pipeline/tts/narrate/segment')
          .send({ text, heard: 'The ay eye woke at dawn', expectedSpeech: 'The ay eye woke at dawn' });
        expect(accepted.status).toBe(200);
        expect(accepted.body).toMatchObject({ expectedSpeech: 'The ay eye woke at dawn', verification: { status: 'matched', similarity: 1 } });

        // The next re-render compares against the accepted spelling.
        transcribeMock.mockResolvedValueOnce({ text: 'The ay eye woke at dawn' });
        await stubVerifiedSynth();
        const again = await request(app).post('/api/pipeline/tts/narrate/segment')
          .send({ text, expectedSpeech: 'The ay eye woke at dawn' });
        expect(again.body.verification.status).toBe('matched');
      });

      it('leaves the segment unverified, and the render succeeds, when STT is down', async () => {
        const app = makeApp();
        transcribeMock.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
        await stubVerifiedSynth();
        const r = await request(app).post('/api/pipeline/tts/narrate/segment').send({ text: 'Plain sentence.' });
        expect(r.status).toBe(200);
        expect(r.body.verification).toEqual({ status: 'unverified', similarity: null, heard: '' });

        const rescored = await request(app).patch('/api/pipeline/tts/narrate/segment')
          .send({ text: 'Plain sentence.', heard: '', expectedSpeech: 'Plain sentence' });
        expect(rescored.body.verification.status).toBe('unverified');
      });

      it('answers a missing Piper voice as 503 PIPER_VOICE_UNAVAILABLE on narrate and segment, with nothing on stderr', async () => {
        const { ServerError } = await import('../lib/errorHandler.js');
        const audio = await import('../services/pipeline/audio.js');
        const message = 'Piper voice not usable (missing). Open Settings → Voice and use Save & Reconcile to install or repair the selected voice.';
        const missingVoice = () => new ServerError(message, { status: 503, code: 'PIPER_VOICE_UNAVAILABLE' });
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
          const app = makeApp();
          audio.synthesizeToFile.mockRejectedValueOnce(missingVoice());
          const narrate = await request(app).post('/api/pipeline/tts/narrate').send({ text: 'One sentence. Two sentence.', voiceId: 'piper:absent' });
          expect(narrate.status).toBe(503);
          expect(narrate.body).toMatchObject({ code: 'PIPER_VOICE_UNAVAILABLE', error: message });

          audio.synthesizeToFile.mockRejectedValueOnce(missingVoice());
          const segment = await request(app).post('/api/pipeline/tts/narrate/segment').send({ text: 'Plain sentence.', voiceId: 'piper:absent' });
          expect(segment.status).toBe(503);
          expect(segment.body).toMatchObject({ code: 'PIPER_VOICE_UNAVAILABLE', error: message });

          expect(errorSpy).not.toHaveBeenCalled();
          expect(warnSpy).not.toHaveBeenCalled();
        } finally {
          errorSpy.mockRestore();
          warnSpy.mockRestore();
        }
      });

      it('rejects a segment re-render with no text', async () => {
        const r = await request(makeApp()).post('/api/pipeline/tts/narrate/segment').send({ text: '  ' });
        expect(r.status).toBe(400);
      });
    });

    it('keeps local voice profile provenance out of the federated issue record', async () => {
      const audio = await import('../services/pipeline/audio.js');
      const profiles = await import('../services/voice/profiles.js');
      audio.synthesizeToFile.mockResolvedValueOnce({
        filename: 'vo-local-profile.wav', latencyMs: 5, engine: 'kokoro',
        provenance: {
          profileId: 'voice-profile-1', profileRevision: 2, engine: 'kokoro',
          modelRevision: 'kokoro-test:q8', effectiveControls: { rate: 1 },
        },
      });
      const app = makeApp();
      const iss = await seedIssueWithStoryboards(app);
      await request(app).post(`/api/pipeline/issues/${iss.id}/stages/audio/extract-lines`).send({});
      const rendered = await request(app)
        .post(`/api/pipeline/issues/${iss.id}/stages/audio/lines/0/render`)
        .send({});
      expect(rendered.status).toBe(200);
      const reread = await request(app).get(`/api/pipeline/issues/${iss.id}`);
      expect(reread.body.stages.audio.lines[0]).not.toHaveProperty('voiceProvenance');
      expect(reread.body.stages.audio.lines[0]).not.toHaveProperty('profileId');
      expect(reread.body.stages.audio.lines[0]).not.toHaveProperty('profileRevision');
      expect(profiles.recordVoiceProfileRender).toHaveBeenCalledWith(expect.objectContaining({
        issueId: iss.id,
        lineId: 'line-001',
        audioFilename: 'vo-local-profile.wav',
        provenance: expect.objectContaining({ profileId: 'voice-profile-1', profileRevision: 2 }),
      }));
    });

    it('POST /audio/lines/:idx/render 404s for out-of-range index', async () => {
      const app = makeApp();
      const iss = await seedIssueWithStoryboards(app);
      await request(app).post(`/api/pipeline/issues/${iss.id}/stages/audio/extract-lines`).send({});
      const r = await request(app)
        .post(`/api/pipeline/issues/${iss.id}/stages/audio/lines/99/render`)
        .send({});
      expect(r.status).toBe(404);
    });

    it('POST /audio/lines/:idx/render 400s for non-integer index', async () => {
      const app = makeApp();
      const iss = await seedIssueWithStoryboards(app);
      const r = await request(app)
        .post(`/api/pipeline/issues/${iss.id}/stages/audio/lines/nope/render`)
        .send({});
      expect(r.status).toBe(400);
    });
  });

  // ---- whole-episode audio cues (issue #863, steps 3+4) ----
  describe('audio cue routes', () => {
    beforeEach(() => {
      // Default derivation stub: two arc cues with prompts, no timing/render yet.
      pipelineSpies.deriveAudioCuesSpy = vi.fn(async () => ({
        cues: [
          { id: 'cue-001', label: 'Act I — setup', prompt: 'warm ambient pads', engine: 'musicgen', startSec: null, endSec: null, trackFilename: null, durationSec: null, gain: null },
          { id: 'cue-002', label: 'Climax', prompt: 'driving percussion, tense', engine: 'musicgen', startSec: null, endSec: null, trackFilename: null, durationSec: null, gain: null },
        ],
        runId: 'cue-run-1', providerId: 'p', model: 'm',
      }));
      enqueueAudioMock.mockClear();
      queuedAudio.length = 0;
    });

    async function seedIssueWithBeats(app) {
      const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
      const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });
      await request(app).patch(`/api/pipeline/issues/${iss.body.id}`).send({
        stages: { idea: { status: 'ready', output: 'Act 1: setup. Act 2: rising. Act 3: climax then resolution.' } },
      });
      return iss.body;
    }

    it('POST /audio/cues/generate derives cues and flips audioMode to generated', async () => {
      const app = makeApp();
      const iss = await seedIssueWithBeats(app);
      const r = await request(app)
        .post(`/api/pipeline/issues/${iss.id}/stages/audio/cues/generate`)
        .send({});
      expect(r.status).toBe(200);
      expect(r.body.cueCount).toBe(2);
      expect(r.body.stage.audioMode).toBe('generated');
      expect(r.body.stage.cues[0]).toMatchObject({ label: 'Act I — setup', prompt: 'warm ambient pads' });
      // Persisted on the issue.
      const after = await request(app).get(`/api/pipeline/issues/${iss.id}`);
      expect(after.body.stages.audio.cues).toHaveLength(2);
      expect(after.body.stages.audio.audioMode).toBe('generated');
    });

    it('POST /audio/cues/generate 409s when cues already exist without force', async () => {
      const app = makeApp();
      const iss = await seedIssueWithBeats(app);
      await request(app).post(`/api/pipeline/issues/${iss.id}/stages/audio/cues/generate`).send({});
      const r = await request(app)
        .post(`/api/pipeline/issues/${iss.id}/stages/audio/cues/generate`)
        .send({});
      expect(r.status).toBe(409);
    });

    it('POST /audio/cues/generate with force:true replaces existing cues', async () => {
      const app = makeApp();
      const iss = await seedIssueWithBeats(app);
      await request(app).post(`/api/pipeline/issues/${iss.id}/stages/audio/cues/generate`).send({});
      const r = await request(app)
        .post(`/api/pipeline/issues/${iss.id}/stages/audio/cues/generate`)
        .send({ force: true });
      expect(r.status).toBe(200);
      expect(r.body.cueCount).toBe(2);
    });

    it('carries a cue render forward by label when it completes during re-derivation', async () => {
      const app = makeApp();
      const iss = await seedIssueWithBeats(app);
      const stage = `/api/pipeline/issues/${iss.id}/stages/audio`;
      await request(app).post(`${stage}/cues/generate`).send({});
      const queued = await request(app).post(`${stage}/cues/0/render`).send({});
      expect(queued.status).toBe(202);
      const derived = await pipelineSpies.deriveAudioCuesSpy();
      const deriving = Promise.withResolvers();
      const finishDeriving = Promise.withResolvers();
      pipelineSpies.deriveAudioCuesSpy.mockImplementationOnce(() => {
        deriving.resolve();
        return finishDeriving.promise;
      });
      const response = request(app).post(`${stage}/cues/generate`).send({ force: true }).then(value => value);
      let result;
      try {
        await deriving.promise;
        result = await completeAudioJob(queued.body.jobId, enqueueAudioMock.mock.lastCall[0]);
      } finally {
        finishDeriving.resolve({ ...derived, runId: 'cue-run-2' });
        await response;
      }
      const completed = await response;
      expect(completed.status).toBe(200);
      const carried = completed.body.stage.cues.find((c) => c.label === 'Act I — setup');
      expect(carried.trackFilename).toBe(result.filename);
    });

    it('POST /audio/cues/generate 400s when the issue has no idea beats', async () => {
      const app = makeApp();
      const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
      const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });
      // Real derivation throws PIPELINE_AUDIO_CUES_NO_SOURCE for an empty idea —
      // route the spy through the real implementation for this case.
      const real = await vi.importActual('../services/pipeline/audioCues.js');
      pipelineSpies.deriveAudioCuesSpy = (...a) => real.deriveAudioCues(...a);
      const r = await request(app)
        .post(`/api/pipeline/issues/${iss.body.id}/stages/audio/cues/generate`)
        .send({});
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('PIPELINE_AUDIO_CUES_NO_SOURCE');
    });

    it('queues a cue and completes with the original stage fields', async () => {
      const app = makeApp();
      const iss = await seedIssueWithBeats(app);
      const derived = await request(app).post(`/api/pipeline/issues/${iss.id}/stages/audio/cues/generate`).send({});
      const r = await request(app).post(`/api/pipeline/issues/${iss.id}/stages/audio/cues/1/render`).send({});
      expect(r.status).toBe(202);
      expect(r.body).toEqual({ jobId: expect.any(String) });
      const job = enqueueAudioMock.mock.lastCall[0];
      expect(job).toMatchObject({
        kind: 'audio',
        owner: `pipeline:${iss.id}:audio`,
        params: { prompt: 'driving percussion, tense', engine: 'musicgen' },
      });
      const result = await completeAudioJob(r.body.jobId, job);
      const after = await request(app).get(`/api/pipeline/issues/${iss.id}`);
      expect(after.body.stages.audio).toEqual({
        ...derived.body.stage,
        updatedAt: expect.any(String),
        cues: [derived.body.stage.cues[0], {
          ...derived.body.stage.cues[1], trackFilename: result.filename, durationSec: 18, engine: 'musicgen',
        }],
        errorMessage: '',
      });
    });

    it('queues background music and attaches exactly the stage fields it owns', async () => {
      const app = makeApp();
      const iss = await seedIssueWithBeats(app);
      const before = await request(app).get(`/api/pipeline/issues/${iss.id}`);
      const r = await request(app).post(`/api/pipeline/issues/${iss.id}/stages/audio/music/generate`).send({ prompt: 'warm pads' });
      expect(r.status).toBe(202);
      expect(r.body).toEqual({ jobId: expect.any(String) });
      const result = await completeAudioJob(r.body.jobId, enqueueAudioMock.mock.lastCall[0]);
      const after = await request(app).get(`/api/pipeline/issues/${iss.id}`);
      expect(after.body.stages.audio).toEqual({
        ...before.body.stages.audio,
        updatedAt: expect.any(String),
        status: 'empty',
        audioMode: 'uploaded-track',
        music: { source: 'gen', trackFilename: result.filename, label: 'MusicGen Medium' },
        errorMessage: '',
      });
    });

    it('queues every selected cue in one request and files completions in the stage', async () => {
      const app = makeApp();
      const iss = await seedIssueWithBeats(app);
      await request(app).post(`/api/pipeline/issues/${iss.id}/stages/audio/cues/generate`).send({});
      const res = await request(app).post(`/api/pipeline/issues/${iss.id}/stages/audio/cues/render`)
        .send({ cues: [{ cueIdx: 0 }, { cueIdx: 1 }] });
      expect(res.status).toBe(202);
      expect(res.body.jobs.map(({ cueIdx }) => cueIdx)).toEqual([0, 1]);
      const results = await Promise.all(res.body.jobs.map(({ jobId }, index) =>
        completeAudioJob(jobId, enqueueAudioMock.mock.calls[index][0])));
      const after = await request(app).get(`/api/pipeline/issues/${iss.id}`);
      expect(after.body.stages.audio.cues.map(cue => cue.trackFilename)).toEqual(results.map(result => result.filename));
    });

    it('says how many cues were queued when the queue fills part-way', async () => {
      const app = makeApp();
      const iss = await seedIssueWithBeats(app);
      const stage = `/api/pipeline/issues/${iss.id}/stages/audio`;
      await request(app).post(`${stage}/cues/generate`).send({});
      enqueueAudioMock.mockResolvedValueOnce({ jobId: 'job-1' })
        .mockRejectedValueOnce(Object.assign(new Error('The media queue is full'), { status: 429, code: 'MEDIA_QUEUE_FULL' }));
      const res = await request(app).post(`${stage}/cues/render`).send({ cues: [{ cueIdx: 0 }, { cueIdx: 1 }] });
      expect([res.status, res.body.code, res.body.error]).toEqual([429, 'MEDIA_QUEUE_FULL', 'Queued 1 of 2 cues — The media queue is full']);
      expect(res.body.context).toMatchObject({ admitted: 1, total: 2 });
    });

    it.each(['music/generate', 'cues/0/render'])('rejects a missing issue before enqueue at %s', async (path) => {
      const response = await request(makeApp()).post(`/api/pipeline/issues/iss-missing/stages/audio/${path}`).send({ prompt: 'warm pads' });
      expect(response.status).toBe(404);
      expect(enqueueAudioMock).not.toHaveBeenCalled();
    });

    it.each(['music/generate', 'cues/0/render'])('returns 409 for a duplicate pending render at %s', async (target) => {
      const app = makeApp();
      const iss = await seedIssueWithBeats(app);
      const path = `/api/pipeline/issues/${iss.id}/stages/audio`;
      await request(app).post(`${path}/cues/generate`).send({});
      enqueueAudioMock.mockImplementationOnce(async (job) => {
        queuedAudio.push({ ...job, status: 'queued' });
        return { jobId: 'pending-audio' };
      });
      const send = () => request(app).post(`${path}/${target}`).send({ prompt: 'warm pads' });
      const responses = await Promise.all([send(), send()]);
      expect(responses.map(response => response.status).sort()).toEqual([202, 409]);
      expect(responses.find(response => response.status === 409).body.code).toBe('PIPELINE_AUDIO_RENDER_PENDING');
      expect(enqueueAudioMock).toHaveBeenCalledOnce();
    });

    it.each(['deleted', 'locked', 're-derived'])('discards a queued cue result when the target is %s', async (change) => {
      const app = makeApp();
      const iss = await seedIssueWithBeats(app);
      const path = `/api/pipeline/issues/${iss.id}`;
      await request(app).post(`${path}/stages/audio/cues/generate`).send({});
      const queued = await request(app).post(`${path}/stages/audio/cues/0/render`).send({});
      expect(queued.status).toBe(202);
      if (change === 'deleted') {
        expect((await request(app).delete(path)).status).toBe(200);
      } else {
        const patch = change === 'locked' ? { locked: true } : { cues: [] };
        expect((await request(app).patch(path).send({ stages: { audio: patch } })).status).toBe(200);
      }
      const filename = `music-gen-mock-${queued.body.jobId}.wav`;
      musicLibraryStore.set(filename, { filename });
      await completeAudioJob(queued.body.jobId, enqueueAudioMock.mock.lastCall[0]);
      expect(musicLibraryStore.has(filename)).toBe(false);
      if (change !== 'deleted') {
        const after = await request(app).get(path);
        expect(after.body.stages.audio.cues.every(cue => !cue.trackFilename)).toBe(true);
      }
    });

    it('POST /audio/cues/:idx/render passes the placed span as durationSec', async () => {
      const app = makeApp();
      const iss = await seedIssueWithBeats(app);
      await request(app).post(`/api/pipeline/issues/${iss.id}/stages/audio/cues/generate`).send({});
      // Place cue 0 with a 12s span via the issue PATCH (audio arm).
      await request(app).patch(`/api/pipeline/issues/${iss.id}`).send({
        stages: { audio: { audioMode: 'generated', cues: [
          { id: 'cue-001', label: 'Act I — setup', prompt: 'warm ambient pads', engine: 'musicgen', startSec: 4, endSec: 16 },
          { id: 'cue-002', label: 'Climax', prompt: 'driving percussion, tense', engine: 'musicgen' },
        ] } },
      });
      await request(app).post(`/api/pipeline/issues/${iss.id}/stages/audio/cues/0/render`).send({});
      expect(enqueueAudioMock).toHaveBeenCalledWith(expect.objectContaining({ params: expect.objectContaining({ durationSec: 12 }) }));
    });

    it('POST /audio/cues/:idx/render 404s for an out-of-range index', async () => {
      const app = makeApp();
      const iss = await seedIssueWithBeats(app);
      await request(app).post(`/api/pipeline/issues/${iss.id}/stages/audio/cues/generate`).send({});
      const r = await request(app)
        .post(`/api/pipeline/issues/${iss.id}/stages/audio/cues/9/render`)
        .send({});
      expect(r.status).toBe(404);
    });

    it('POST /audio/cues/:idx/render 400s for a non-integer index', async () => {
      const app = makeApp();
      const iss = await seedIssueWithBeats(app);
      const r = await request(app)
        .post(`/api/pipeline/issues/${iss.id}/stages/audio/cues/nope/render`)
        .send({});
      expect(r.status).toBe(400);
    });
  });

  describe('music generator availability', () => {
    const readGenerators = () => request(makeApp()).get('/api/pipeline/audio/music/generators');

    it.each([[12, 'vram-insufficient'], [null, 'vram-unknown-size']])(
      'reports %s GB of CUDA VRAM as %s while the portable default stays ready',
      async (maxVramGb, unavailableReason) => {
        const { getCudaCapability } = await import('../lib/cudaCapability.js');
        getCudaCapability.mockResolvedValueOnce({ status: 'available', maxVramGb });
        const response = await readGenerators();
        expect(response.status).toBe(200);
        const { engines, defaultEngine } = response.body;
        expect(Object.keys(response.body).sort()).toEqual(['defaultEngine', 'engines']);
        expect(engines.find((engine) => engine.id === 'minimax-music3')).toMatchObject({
          ready: false, unavailableReason, runtimeReady: true, cudaState: 'available', maxVramGb,
        });
        const portable = engines.find((engine) => engine.id === defaultEngine);
        expect(portable).toMatchObject({ id: 'musicgen', ready: true, unavailableReason: null, cudaRequired: false });
        expect(portable).toMatchObject({
          models: expect.any(Array), defaultModelId: expect.any(String),
          defaultDurationSec: expect.any(Number), minDurationSec: expect.any(Number),
          maxDurationSec: expect.any(Number), ready: true,
        });
      },
    );

    it('distinguishes a cached default checkpoint from its unavailable sibling', async () => {
      const { ENGINES } = await import('../services/pipeline/musicGen.js');
      const { inspectModelCache } = await import('../lib/hfCache.js');
      const [cachedModel, unavailableModel] = ENGINES['minimax-music3-mlx'].models;
      inspectModelCache.mockImplementation(async (repo, { revision }) => ({
        cached: repo !== unavailableModel.repo || revision !== unavailableModel.revision,
      }));
      try {
        const response = await readGenerators();
        expect(response.status).toBe(200);
        expect(response.body.engines.find((engine) => engine.id === 'minimax-music3-mlx')).toMatchObject({
          ready: true, unavailableReason: null, unavailableReasonByModelId: {
            [cachedModel.id]: null, [unavailableModel.id]: 'model-unavailable',
          },
        });
      } finally {
        inspectModelCache.mockResolvedValue({ cached: true });
      }
    });
  });

  describe('music library routes', () => {
    beforeEach(() => {
      musicLibraryStore.clear();
      pipelineState.lastImportedName = null;
      pipelineState.stagedMusicUploadPath = undefined;
    });

    async function seedIssue(app) {
      const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
      const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });
      return iss.body;
    }

    async function uploadMusic(app, issueUrl, labels = [], { includeTrack = true } = {}) {
      const form = new FormData();
      if (includeTrack) form.append('track', new Blob(['example audio'], { type: 'audio/mpeg' }), 'My Theme.mp3');
      labels.forEach((label) => form.append('label', label));
      const encoded = new Response(form);
      return request(app).post(`${issueUrl}/stages/audio/music/upload`)
        .set('Content-Type', encoded.headers.get('content-type'))
        .send(Buffer.from(await encoded.arrayBuffer()));
    }

    it('GET /audio/music-library returns the current track list', async () => {
      const app = makeApp();
      musicLibraryStore.set('music-1.mp3', { filename: 'music-1.mp3', label: 'theme', sizeBytes: 100, updatedAt: '2026-05-15T00:00:00.000Z' });
      const r = await request(app).get('/api/pipeline/audio/music-library');
      expect(r.status).toBe(200);
      expect(r.body.tracks).toHaveLength(1);
      expect(r.body.tracks[0].filename).toBe('music-1.mp3');
    });

    it('GET /audio/music-library names a file from the track that plays it and leaves other files unnamed', async () => {
      const app = makeApp();
      musicLibraryStore.set('music-1.mp3', { filename: 'music-1.mp3', label: 'theme', sizeBytes: 100, updatedAt: '2026-05-15T00:00:00.000Z' });
      musicLibraryStore.set('music-2.mp3', { filename: 'music-2.mp3', label: 'untitled', sizeBytes: 100, updatedAt: '2026-05-16T00:00:00.000Z' });
      tracks.listTracks.mockResolvedValueOnce([{ audioFilename: 'music-1.mp3', title: 'Morning Walk', artist: 'Studio Band' }]);
      const r = await request(app).get('/api/pipeline/audio/music-library');
      expect(r.status).toBe(200);
      expect(r.body.tracks).toEqual([
        { filename: 'music-1.mp3', label: 'theme', sizeBytes: 100, updatedAt: '2026-05-15T00:00:00.000Z', title: 'Morning Walk', artist: 'Studio Band' },
        { filename: 'music-2.mp3', label: 'untitled', sizeBytes: 100, updatedAt: '2026-05-16T00:00:00.000Z' },
      ]);
    });

    it.each([
      { labels: [], expectedLabel: null },
      { labels: ['  My label  '], expectedLabel: 'My label' },
    ])('imports and attaches uploaded music with label $expectedLabel', async ({ labels, expectedLabel }) => {
      const app = makeApp();
      const iss = await seedIssue(app);
      const r = await uploadMusic(app, `/api/pipeline/issues/${iss.id}`, labels);
      expect(r.status).toBe(200);
      expect(r.body.music.source).toBe('upload');
      expect(r.body.music.label).toBe(expectedLabel);
      expect(r.body.music.trackFilename).toMatch(/^music-uuid-/);
      // Uploading a single track flips the episode to 'uploaded-track'.
      expect(r.body.stage.audioMode).toBe('uploaded-track');
      // Persisted on the issue
      const after = await request(app).get(`/api/pipeline/issues/${iss.id}`);
      expect(after.body.stages.audio.music.trackFilename).toBe(r.body.music.trackFilename);
      expect(after.body.stages.audio.audioMode).toBe('uploaded-track');
      expect(pipelineState.lastImportedName).toBe('My Theme.mp3');
    });

    it('POST /audio/music/upload 400s when no file is uploaded', async () => {
      const app = makeApp();
      const iss = await seedIssue(app);
      const r = await uploadMusic(app, `/api/pipeline/issues/${iss.id}`, [], { includeTrack: false });
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('PIPELINE_MUSIC_NO_FILE');
    });

    it.each([
      ['overlong', ['x'.repeat(201)]],
      ['repeated', ['First', 'Second']],
    ])('rejects %s upload labels and removes the staged file', async (_name, labels) => {
      const app = makeApp();
      const iss = await seedIssue(app);
      const issueUrl = `/api/pipeline/issues/${iss.id}`;
      const response = await uploadMusic(app, issueUrl, labels);

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('VALIDATION_ERROR');
      expect(pipelineState.stagedMusicUploadPath).toBeDefined();
      await expect(access(pipelineState.stagedMusicUploadPath)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(musicLibraryStore.size).toBe(0);
      const after = await request(app).get(issueUrl);
      expect(after.body.stages.audio).toEqual(iss.stages.audio);
    });

    it.each(['upload', 'attach', 'delete'])('rejects a music %s on a locked audio stage', async (action) => {
      const app = makeApp();
      const iss = await seedIssue(app);
      const issueUrl = `/api/pipeline/issues/${iss.id}`;
      const musicUrl = `${issueUrl}/stages/audio/music`;
      musicLibraryStore.set('shared.mp3', { filename: 'shared.mp3', label: 'shared' });
      const locked = await request(app).patch(issueUrl).send({
        stages: { audio: { locked: true, music: { source: 'gen', trackFilename: 'original.wav', label: 'Original' } } },
      });
      expect(locked.status).toBe(200);

      let response;
      if (action === 'upload') {
        response = await uploadMusic(app, issueUrl);
        expect(pipelineState.stagedMusicUploadPath).toBeDefined();
        await expect(access(pipelineState.stagedMusicUploadPath)).rejects.toMatchObject({ code: 'ENOENT' });
      } else if (action === 'attach') {
        response = await request(app).post(`${musicUrl}/attach`).send({ trackFilename: 'shared.mp3' });
      } else {
        response = await request(app).delete(musicUrl);
      }

      expect(response.status).toBe(409);
      expect(response.body.code).toBe('PIPELINE_STAGE_LOCKED');
      expect([...musicLibraryStore.keys()]).toEqual(['shared.mp3']);
      const after = await request(app).get(issueUrl);
      expect(after.body.stages.audio).toEqual(locked.body.stages.audio);
    });

    it('checks the latest audio stage when a lock lands while an upload waits to publish', async () => {
      const app = makeApp();
      const iss = await seedIssue(app);
      const issueUrl = `/api/pipeline/issues/${iss.id}`;
      const release = await acquireBackupSnapshotCut();
      const upload = uploadMusic(app, issueUrl);
      try {
        await vi.waitFor(() => expect(pipelineState.stagedMusicUploadPath).toBeDefined());
        const locked = await request(app).patch(issueUrl).send({ stages: { audio: { locked: true } } });
        expect(locked.status).toBe(200);
      } finally {
        release();
        await upload;
      }

      const response = await upload;
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('PIPELINE_STAGE_LOCKED');
      await expect(access(pipelineState.stagedMusicUploadPath)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(musicLibraryStore.size).toBe(0);
      const after = await request(app).get(issueUrl);
      expect(after.body.stages.audio).toMatchObject({ locked: true, music: null });
    });

    it('POST /audio/music/attach attaches an existing library track', async () => {
      const app = makeApp();
      const iss = await seedIssue(app);
      musicLibraryStore.set('shared.mp3', { filename: 'shared.mp3', label: 'shared', sizeBytes: 100, updatedAt: '2026-05-15T00:00:00.000Z' });
      const r = await request(app)
        .post(`/api/pipeline/issues/${iss.id}/stages/audio/music/attach`)
        .send({ trackFilename: 'shared.mp3', label: 'Library pick' });
      expect(r.status).toBe(200);
      expect(r.body.music.source).toBe('library');
      expect(r.body.music.trackFilename).toBe('shared.mp3');
      expect(r.body.music.label).toBe('Library pick');
      // Attaching a single track flips the episode to 'uploaded-track' so the
      // stitcher actually muxes it (a new issue defaults to 'per-clip', which
      // ignores the music pointer — issue #863).
      expect(r.body.stage.audioMode).toBe('uploaded-track');
    });

    it('POST /audio/music/attach 404s when the track is not in the library', async () => {
      const app = makeApp();
      const iss = await seedIssue(app);
      const r = await request(app)
        .post(`/api/pipeline/issues/${iss.id}/stages/audio/music/attach`)
        .send({ trackFilename: 'ghost.mp3' });
      expect(r.status).toBe(404);
    });

    it('POST /audio/music/attach 400s on path-traversal filenames', async () => {
      const app = makeApp();
      const iss = await seedIssue(app);
      const r = await request(app)
        .post(`/api/pipeline/issues/${iss.id}/stages/audio/music/attach`)
        .send({ trackFilename: '../etc/passwd' });
      expect(r.status).toBe(400);
    });

    it('POST /audio/music/attach 404s with PIPELINE_ISSUE_NOT_FOUND when the issue does not exist', async () => {
      const app = makeApp();
      musicLibraryStore.set('shared.mp3', { filename: 'shared.mp3', label: 'shared', sizeBytes: 100, updatedAt: '2026-05-15T00:00:00.000Z' });
      const r = await request(app)
        .post('/api/pipeline/issues/iss-does-not-exist/stages/audio/music/attach')
        .send({ trackFilename: 'shared.mp3' });
      expect(r.status).toBe(404);
      // Pin both status AND code — the precheck-removal equivalence depends
      // on `updateStageWithLatest` preserving the same error shape the dropped
      // `getIssue` precheck would have raised.
      expect(r.body.code).toBe('PIPELINE_ISSUE_NOT_FOUND');
    });

    it('DELETE /audio/music clears music from the issue without deleting the library entry', async () => {
      const app = makeApp();
      const iss = await seedIssue(app);
      musicLibraryStore.set('shared.mp3', { filename: 'shared.mp3', label: 'shared', sizeBytes: 100, updatedAt: '2026-05-15T00:00:00.000Z' });
      await request(app)
        .post(`/api/pipeline/issues/${iss.id}/stages/audio/music/attach`)
        .send({ trackFilename: 'shared.mp3' });
      const r = await request(app)
        .delete(`/api/pipeline/issues/${iss.id}/stages/audio/music`)
        .send();
      expect(r.status).toBe(200);
      expect(r.body.stage.music).toBeNull();
      // Clearing the only track reverts an 'uploaded-track' issue to 'per-clip'.
      expect(r.body.stage.audioMode).toBe('per-clip');
      // Library entry survives the issue detach
      expect(musicLibraryStore.has('shared.mp3')).toBe(true);
    });

    it('DELETE /audio/music leaves a generated-mode issue in generated mode', async () => {
      const app = makeApp();
      const iss = await seedIssue(app);
      // Put the issue in generated mode with a (stale) music pointer, then clear
      // the pointer — the explicit generated strategy must survive.
      await request(app).patch(`/api/pipeline/issues/${iss.id}`).send({
        stages: { audio: { audioMode: 'generated', music: { source: 'gen', trackFilename: 'old.wav', label: 'x' } } },
      });
      const r = await request(app)
        .delete(`/api/pipeline/issues/${iss.id}/stages/audio/music`)
        .send();
      expect(r.status).toBe(200);
      expect(r.body.stage.music).toBeNull();
      expect(r.body.stage.audioMode).toBe('generated');
    });

    it('DELETE /audio/music 404s with PIPELINE_ISSUE_NOT_FOUND when the issue does not exist', async () => {
      const app = makeApp();
      const r = await request(app)
        .delete('/api/pipeline/issues/iss-does-not-exist/stages/audio/music')
        .send();
      expect(r.status).toBe(404);
      expect(r.body.code).toBe('PIPELINE_ISSUE_NOT_FOUND');
    });

    it('DELETE /audio/music-library/:filename removes the file from the library', async () => {
      const app = makeApp();
      musicLibraryStore.set('doomed.mp3', { filename: 'doomed.mp3', label: 'doomed', sizeBytes: 1, updatedAt: '2026-05-15T00:00:00.000Z' });
      const r = await request(app)
        .delete('/api/pipeline/audio/music-library/doomed.mp3')
        .send();
      expect(r.status).toBe(200);
      expect(r.body.deleted).toBe(true);
      expect(musicLibraryStore.has('doomed.mp3')).toBe(false);
    });

    it('DELETE /audio/music-library/:filename returns deleted:false when the file is already gone', async () => {
      const app = makeApp();
      const r = await request(app)
        .delete('/api/pipeline/audio/music-library/ghost.mp3')
        .send();
      expect(r.status).toBe(200);
      expect(r.body.deleted).toBe(false);
    });
  });
});
