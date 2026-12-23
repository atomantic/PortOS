import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  calls,
  clone,
  creativeReview,
  doubles,
  musicVideoEvents,
  runOf,
  service,
  SONG_SOURCE,
  settled,
  store,
  stub,
} from './autonomousService.testFixtures.js';

describe('checkpoints', () => {
  it('parks after a checkpointed stage, then approves with the director’s edited lyrics', async () => {
    await service.startAutonomousVideo({ prompt: 'p', checkpoints: ['lyrics'] });
    await settled('awaiting-approval');
    expect(runOf()).toMatchObject({ awaiting: 'lyrics', stage: 'style' });
    // Nothing spends past the checkpoint (no board, no Suno) until approval.
    expect(calls).not.toContain('board');
    expect(calls).not.toContain('suno');

    await service.resumeAutonomousVideo('mv-auto', { lyrics: '[verse]\nedited line' });
    await vi.waitFor(() => expect(calls).toContain('production'));
    expect(doubles.generateSunoSong).toHaveBeenCalledWith(expect.objectContaining({ lyrics: '[verse]\nedited line' }), expect.any(Object));
  });
});

describe('the Brain idea a scheduled run starts from', () => {
  const source = { kind: 'brain.idea', id: 'idea-1' };
  const video = { kind: 'music-video', id: 'mv-auto' };
  beforeEach(() => {
    doubles.linkIdea = vi.fn(async () => {});
    doubles.unlinkIdea = vi.fn(async () => {});
    service.__setAutonomousDepsForTests(doubles);
  });

  it('is linked before the first stage, open again once the run is stopped, and linked again on resume', async () => {
    doubles.linkIdea.mockImplementationOnce(async () => { expect(calls).not.toContain('lyrics'); });
    await service.startAutonomousVideo({ prompt: 'p', checkpoints: ['lyrics'], origin: { kind: 'schedule', ideaId: 'idea-1', ideaTitle: 'Idea' } });
    await settled('awaiting-approval');
    expect(doubles.linkIdea).toHaveBeenCalledExactlyOnceWith({ source, target: 'music-video', targetId: 'mv-auto' });
    expect(doubles.unlinkIdea).not.toHaveBeenCalled();
    await service.stopAutonomousVideo('mv-auto');
    expect(doubles.unlinkIdea).toHaveBeenCalledExactlyOnceWith({ source, ref: video });
    await service.resumeAutonomousVideo('mv-auto');
    expect(doubles.linkIdea).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(calls).toContain('production'));
  });

  it('is open again when the run fails, and a Brain that cannot be written does not stop the run', async () => {
    doubles.linkIdea.mockRejectedValueOnce(new Error('brain offline'));
    doubles.writeLyrics.mockRejectedValueOnce(new Error('no provider'));
    await service.startAutonomousVideo({ prompt: 'p', origin: { kind: 'schedule', ideaId: 'idea-1', ideaTitle: 'Idea' } });
    await settled('failed');
    await vi.waitFor(() => expect(doubles.unlinkIdea).toHaveBeenCalledExactlyOnceWith({ source, ref: video }));
  });

  it('is left alone for a run that did not start from an idea', async () => {
    await service.startAutonomousVideo({ prompt: 'p', checkpoints: ['lyrics'] });
    await settled('awaiting-approval');
    await service.cancelAutonomousVideo('mv-auto');
    expect([doubles.linkIdea, doubles.unlinkIdea].flatMap(({ mock }) => mock.calls)).toEqual([]);
  });
});

describe('retaking the song at the song checkpoint', () => {
  it('parks on the fresh renders before any download, retakes them with edited lyrics, style and Suno options, then downloads only the picked render', async () => {
    await service.startAutonomousVideo({ prompt: 'p', checkpoints: ['song'], suno: { excludeStyles: 'metal', vocalGender: 'female' } });
    await settled('awaiting-approval');
    // Suno made the renders, but nothing was exported: a download spends the director's monthly quota.
    expect(runOf()).toMatchObject({ awaiting: 'song', stage: 'song', output: { sunoSongIds: ['song-a', 'song-b'] } });
    expect(runOf().output.trackId).toBeFalsy();
    expect(runOf().stages.song).toMatchObject({ status: 'pending', step: 'pick-take' });
    expect(doubles.submitSunoSong).toHaveBeenLastCalledWith(expect.objectContaining({ excludeStyles: 'metal', vocalGender: 'female', model: null }), expect.any(Object));
    expect(doubles.generateSunoSong).not.toHaveBeenCalled();

    doubles.submitSunoSong.mockImplementationOnce(async (_fields, opts) => {
      await opts.onSubmitted(['song-c', 'song-d']);
      return ['song-c', 'song-d'];
    });
    const { run } = await service.resumeAutonomousVideo('mv-auto', {
      retakeSong: true, lyrics: '[verse]\nnew words', style: 'darker synthwave', suno: { vocalGender: 'male', model: 'v6' },
    });
    expect(run).toMatchObject({ status: 'running', stage: 'song', awaiting: null, output: { trackId: null, sunoSongIds: null } });
    await settled('awaiting-approval');
    expect(runOf()).toMatchObject({
      awaiting: 'song', stage: 'song',
      brief: { suno: { excludeStyles: 'metal', vocalGender: 'male', model: 'v6' } },
      output: { sunoSongIds: ['song-c', 'song-d'], lyrics: '[verse]\nnew words', sunoStyle: 'darker synthwave' },
    });
    expect(doubles.submitSunoSong).toHaveBeenLastCalledWith(expect.objectContaining({
      lyrics: '[verse]\nnew words', style: 'darker synthwave', excludeStyles: 'metal', vocalGender: 'male', model: 'v6',
    }), expect.any(Object));
    expect(doubles.generateSunoSong).not.toHaveBeenCalled();

    // A pick cannot ride a retake: the retake throws these renders away.
    await expect(service.resumeAutonomousVideo('mv-auto', { retakeSong: true, sunoSongId: 'song-c' })).rejects.toMatchObject({ status: 409 });
    expect(runOf()).toMatchObject({ status: 'awaiting-approval', awaiting: 'song', output: { sunoSongIds: ['song-c', 'song-d'] } });

    // Approving downloads the picked song once (here a version the director revised in Suno),
    // links it, and does not stop on the song again.
    doubles.createTrack.mockResolvedValueOnce({ id: 'track-2' });
    doubles.generateSunoSong.mockImplementationOnce(async (_fields, opts) => {
      expect(opts).toMatchObject({ songIds: ['song-c', 'song-d'], exportSongId: 'song-revised' });
      return { songId: 'song-revised', songIds: ['song-c', 'song-d'], filename: 'music-song-revised.m4a' };
    });
    await service.resumeAutonomousVideo('mv-auto', { sunoSongId: 'song-revised' });
    await vi.waitFor(() => expect(calls).toContain('production'));
    expect(doubles.generateSunoSong).toHaveBeenCalledTimes(1);
    expect(store.get('mv-auto').trackId).toBe('track-2');
    expect(runOf().output).toMatchObject({ trackId: 'track-2', songTakeApproved: true, sunoSongPick: 'song-revised' });
    // Once past the checkpoint, a pick is refused.
    await expect(service.resumeAutonomousVideo('mv-auto', { sunoSongId: 'song-c' })).rejects.toMatchObject({ status: 409 });
  });

  it('refuses a retake anywhere but the song checkpoint, leaving the run untouched', async () => {
    await service.startAutonomousVideo({ prompt: 'p', checkpoints: ['lyrics'] });
    await settled('awaiting-approval');
    const before = runOf();
    await expect(service.resumeAutonomousVideo('mv-auto', { retakeSong: true })).rejects.toMatchObject({ status: 409, code: 'NOT_AT_SONG_CHECKPOINT' });
    expect(runOf()).toEqual(before);
    expect(calls).not.toContain('suno');
  });

  it('retakes a song whose export never finished: a run stopped in the song stage discards the dead ids and submits afresh', async () => {
    let release;
    doubles.generateSunoSong.mockImplementationOnce(async (_fields, opts) => {
      await opts.onSubmitted(['song-dead-a', 'song-dead-b']);
      opts.onProgress('exporting');
      // Suno dropped the rows: the export hangs until the director stops the run.
      await new Promise((resolve) => { release = resolve; });
      throw Object.assign(new Error('cancelled'), { code: 'SUNO_AUDIO_CANCELLED' });
    });
    // No song checkpoint, so the song stage exports straight away.
    await service.startAutonomousVideo({ prompt: 'p', checkpoints: [] });
    await vi.waitFor(() => expect(runOf().output.sunoSongIds).toEqual(['song-dead-a', 'song-dead-b']));
    await service.stopAutonomousVideo('mv-auto');
    release();
    await vi.waitFor(() => expect(runOf().status).toBe('stopped'));
    expect(runOf().stage).toBe('song');

    doubles.generateSunoSong.mockImplementationOnce(async (_fields, opts) => {
      expect(opts.songIds).toBeNull();
      await opts.onSubmitted(['song-e', 'song-f']);
      return { songId: 'song-f', songIds: ['song-e', 'song-f'], filename: 'music-song-f.m4a' };
    });
    const { run } = await service.resumeAutonomousVideo('mv-auto', { retakeSong: true, style: 'industrial electro' });
    expect(run).toMatchObject({ status: 'running', stage: 'song', output: { sunoSongIds: null, sunoStyle: 'industrial electro' } });
    await vi.waitFor(() => expect(calls).toContain('production'));
    expect(runOf().output).toMatchObject({ sunoSongIds: ['song-e', 'song-f'] });
  });

  it('applies a Suno options patch on a plain approval too', async () => {
    await service.startAutonomousVideo({ prompt: 'p', checkpoints: ['lyrics'], suno: { excludeStyles: 'metal', model: 'v5' } });
    await settled('awaiting-approval');
    await service.resumeAutonomousVideo('mv-auto', { suno: { model: null, vocalGender: 'female' } });
    await vi.waitFor(() => expect(calls).toContain('production'));
    expect(runOf().brief.suno).toEqual({ excludeStyles: 'metal', vocalGender: 'female', model: null, maxMode: null });
    expect(doubles.generateSunoSong).toHaveBeenCalledWith(expect.objectContaining({ excludeStyles: 'metal', vocalGender: 'female', model: null }), expect.any(Object));
  });

  it('swaps in an existing library track at a local song checkpoint, clears stale song keys, updates project trackId, and analyzes it', async () => {
    await service.startAutonomousVideo({ prompt: 'p', songSource: 'local', checkpoints: ['song'] });
    await settled('awaiting-approval');
    expect(runOf()).toMatchObject({
      status: 'awaiting-approval', awaiting: 'song', stage: 'analyze',
      output: { trackId: 'track-1', localTrackId: 'track-1', localSongJobId: 'job-local', songSource: 'local' },
    });
    expect(store.get('mv-auto').trackId).toBe('track-1');

    service.__setAutonomousDepsForTests({
      ...doubles,
      getTrack: vi.fn(async (id) => (id === 'track-imported'
        ? { id: 'track-imported', title: 'Imported Suno', audioFilename: 'imported.mp3', lyrics: '[verse]\nimported words' }
        : id === 'track-no-audio'
          ? { id: 'track-no-audio', title: 'Empty Track', audioFilename: null }
          : null)),
    });

    await expect(service.resumeAutonomousVideo('mv-auto', { trackId: 'track-missing' }))
      .rejects.toMatchObject({ status: 404, code: 'TRACK_NOT_FOUND' });
    await expect(service.resumeAutonomousVideo('mv-auto', { trackId: 'track-no-audio' }))
      .rejects.toMatchObject({ status: 400, code: 'TRACK_NO_AUDIO' });
    await expect(service.resumeAutonomousVideo('mv-auto', { trackId: 'track-imported', retakeSong: true }))
      .rejects.toMatchObject({ status: 409, code: 'CONFLICT' });

    const { project, run } = await service.resumeAutonomousVideo('mv-auto', { trackId: 'track-imported' });
    expect(project.trackId).toBe('track-imported');
    expect(run).toMatchObject({
      status: 'running', awaiting: null, stage: 'analyze',
      output: { trackId: 'track-imported', songSource: 'reused', localTrackId: null, localSongJobId: null, lyrics: '[verse]\nimported words' },
    });

    await vi.waitFor(() => expect(calls).toContain('production'));
    expect(store.get('mv-auto').trackId).toBe('track-imported');
    expect(doubles.analyzeSong).toHaveBeenCalledWith('mv-auto');
    expect(runOf().output).toMatchObject({ trackId: 'track-imported', songSource: 'reused', localTrackId: null });
  });

  it('swaps in an existing library track at Suno download approval without spending a Suno download, and refuses trackId outside the song checkpoint', async () => {
    await service.startAutonomousVideo({ prompt: 'p', checkpoints: ['song'] });
    await settled('awaiting-approval');
    expect(runOf()).toMatchObject({ awaiting: 'song', stage: 'song', output: { sunoSongIds: ['song-a', 'song-b'] } });

    service.__setAutonomousDepsForTests({
      ...doubles,
      getTrack: vi.fn(async (id) => (id === 'track-lib'
        ? { id: 'track-lib', title: 'Library Track', audioFilename: 'lib.wav' }
        : null)),
    });

    const { project, run } = await service.resumeAutonomousVideo('mv-auto', { trackId: 'track-lib' });
    expect(project.trackId).toBe('track-lib');
    expect(run).toMatchObject({
      status: 'running', awaiting: null, stage: 'analyze',
      output: { trackId: 'track-lib', songSource: 'reused', sunoSongIds: null },
    });
    expect(run.stages.song.status).toBe('completed');

    await vi.waitFor(() => expect(calls).toContain('production'));
    expect(doubles.generateSunoSong).not.toHaveBeenCalled();
    expect(doubles.analyzeSong).toHaveBeenCalledWith('mv-auto');

    // Past the song checkpoint (stopped in produce), swapping a track is refused.
    await service.stopAutonomousVideo('mv-auto');
    await expect(service.resumeAutonomousVideo('mv-auto', { trackId: 'track-lib' }))
      .rejects.toMatchObject({ status: 409, code: 'NOT_AT_SONG_CHECKPOINT' });
  });
});

it('parks standalone code at the art and storyboard gates, then renders the final without an animated proof', async () => {
  creativeReview.real = true;
  const { approveProductionStage, productionReviewBasis } = await vi.importActual('../productionReview.js');
  const { renderProductionProof } = await import('../production/productionReviewService.js');
  doubles.analyzeSong.mockImplementation(async () => {
    Object.assign(store.get('mv-auto'), {
      audioAnalysis: { durationSec: 20, sections: [{ id: 'chorus', label: 'Chorus', startSec: 18, endSec: 20 }] },
      scenes: [{ sceneId: 'shot', startSec: 0, endSec: 20, label: 'Chorus' }],
      devArtifacts: [{ id: 'guide', version: 1, file: 'guide.html', mimeType: 'text/html' }],
      productionReview: { draft: {
        cast: 'Paper dancer', environments: 'Theatre', visualLanguage: 'Ink silhouettes', motionLanguage: 'Slow orbit',
        guideArtifactId: 'guide', lyricsMode: 'instrumental', timingNotes: '',
        storyboard: [{ sceneId: 'shot', lyricCueIds: [], action: 'Dancer unfolds', staging: 'Wide theatre', camera: 'Orbit', transition: 'Fade' }],
      } },
    });
  });
  doubles.generateDocument.mockResolvedValue({ document: { directory: 'music-video/mv-auto/composition/example' } });
  const approve = stage => {
    const project = store.get('mv-auto');
    store.set(project.id, approveProductionStage(project, { stage, basis: productionReviewBasis(project)[stage] }));
  };
  await service.startAutonomousVideo({ prompt: 'Synthetic animation', tools: ['code:render'], authoring: { providerId: 'example', model: 'example-code' } });
  await settled('needs-human');
  expect(doubles.generateDocument).not.toHaveBeenCalled();
  expect(doubles.renderVideo).not.toHaveBeenCalled();
  approve('art');
  await service.resumeAutonomousVideo('mv-auto');
  await settled('needs-human');
  expect(doubles.renderVideo).not.toHaveBeenCalled();
  // An instrumental needs no typed reason; approving the storyboard is enough.
  approve('storyboard');
  await service.resumeAutonomousVideo('mv-auto');
  await vi.waitFor(() => expect(runOf()?.output.renderJobId).toBe('render-1'));
  await service.__testing.onRenderEvent({ projectId: 'mv-auto', jobId: 'render-1', status: 'completed' });
  await settled('completed');
  expect(renderProductionProof).not.toHaveBeenCalled();
  expect(store.get('mv-auto').productionReview.approvals.proof).toBeUndefined();
  expect(doubles.renderVideo).toHaveBeenCalledOnce();
  expect(doubles.generateDocument).toHaveBeenCalledOnce();
  expect(doubles.startProduction).not.toHaveBeenCalled();
});

describe('auto-approve the rest (brief.autoApprove)', () => {
  let actual;
  beforeEach(async () => {
    creativeReview.real = true;
    actual = await vi.importActual('../productionReview.js');
    // The service's persistence path, minus the operator check the route owns.
    doubles.approveProductionReview = stub('approve', async (id, input) => {
      store.set(id, clone(actual.approveProductionStage(clone(store.get(id)), input)));
    });
    doubles.wait = vi.fn(async () => {});
    service.__setAutonomousDepsForTests(doubles);
  });
  const reviewFixture = (draft = {}) => doubles.analyzeSong.mockImplementation(async () => {
    Object.assign(store.get('mv-auto'), {
      audioAnalysis: { durationSec: 20, sections: [{ id: 'chorus', label: 'Chorus', startSec: 0, endSec: 20 }] },
      scenes: [{ sceneId: 'shot', startSec: 0, endSec: 20, label: 'Chorus' }],
      devArtifacts: [{ id: 'guide', version: 1, file: 'guide.html', mimeType: 'text/html' }],
      productionReview: { draft: {
        cast: 'Paper dancer', environments: 'Theatre', visualLanguage: 'Ink silhouettes', motionLanguage: 'Slow orbit',
        guideArtifactId: 'guide', lyricsMode: 'instrumental', timingNotes: 'Synthetic instrumental master checked.',
        storyboard: [{ sceneId: 'shot', lyricCueIds: [], action: 'Dancer unfolds', staging: 'Wide theatre', camera: 'Orbit', transition: 'Fade' }],
        ...draft,
      } },
    });
  });
  const approvals = () => store.get('mv-auto').productionReview.approvals || {};

  it('is granted only with operator authority, on start or on a resume of a parked run, and then approves clean art and storyboard itself', async () => {
    reviewFixture();
    await expect(service.startAutonomousVideo({ prompt: 'p', tools: ['image:local'], autoApprove: ['art'] }))
      .rejects.toMatchObject({ status: 403, code: 'AUTH_REQUIRED' });
    expect(store.size).toBe(0);

    await service.startAutonomousVideo({ prompt: 'p', tools: ['image:local'] });
    await settled('needs-human');
    expect(runOf()).toMatchObject({ errorCode: 'MUSIC_VIDEO_APPROVAL_REQUIRED', brief: { autoApprove: [], autoApproveAuthorizedAt: null } });
    await expect(service.resumeAutonomousVideo('mv-auto', { autoApprove: ['art', 'storyboard'] }))
      .rejects.toMatchObject({ status: 403, code: 'AUTH_REQUIRED' });
    expect(runOf()).toMatchObject({ status: 'needs-human', brief: { autoApprove: [] } });
    expect(doubles.approveProductionReview).not.toHaveBeenCalled();

    await service.resumeAutonomousVideo('mv-auto', { autoApprove: ['art', 'storyboard'] }, { autoApproveAuthorized: true });
    await vi.waitFor(() => expect(doubles.startProduction).toHaveBeenCalledOnce());
    expect(runOf().brief).toMatchObject({ autoApprove: ['art', 'storyboard'], autoApproveAuthorizedAt: expect.any(String) });
    expect(doubles.approveProductionReview.mock.calls.map(([, input]) => input.stage)).toEqual(['art', 'storyboard']);
    expect(approvals()).toMatchObject({ art: { approvedBy: 'autopilot' }, storyboard: { approvedBy: 'autopilot' } });
    expect(approvals().proof).toBeUndefined();
    expect(actual.productionReadiness(store.get('mv-auto')).storyboard.approved).toBe(true);
  });

  it('never approves past a readiness problem: the run parks for a human at that stage', async () => {
    // A vocal song with no lyrics imported is a real readiness problem.
    reviewFixture({ lyricsMode: 'vocal' });
    await service.startAutonomousVideo({ prompt: 'p', tools: ['image:local'], autoApprove: ['art', 'storyboard'] }, { autoApproveAuthorized: true });
    await settled('needs-human');
    expect(runOf()).toMatchObject({ errorCode: 'MUSIC_VIDEO_APPROVAL_REQUIRED', error: expect.stringContaining('Import lyrics') });
    expect(approvals().art).toMatchObject({ approvedBy: 'autopilot' });
    expect(approvals().storyboard).toBeUndefined();
    expect(doubles.startProduction).not.toHaveBeenCalled();
  });

  // Uniquely catches a code-first plan with an unfilmable performance shot being approved and then failing production.
  it('re-plans a performance shot with no footage as a cutaway before approving the storyboard', async () => {
    reviewFixture();
    const { buildTreatmentDraft } = await import('../treatmentDraft.js');
    const { writeCompiledTreatment, applyTreatmentToProject, treatmentBasis } = await import('../treatment.js');
    const { codeFirstProductionAssets } = await import('../../../lib/musicVideo/musicVideoMediumPlan.js');
    doubles.approveProductionReview.mockImplementation(async (id, input) => {
      let project = clone(store.get(id));
      if (input.stage === 'art' && !project.treatment) {
        // What preparing the storyboard does for a code-first project: a deterministic plan, applied.
        const compiled = writeCompiledTreatment(project, { baseRevision: 0, basis: treatmentBasis(project), draft: buildTreatmentDraft(project),
          compiledWith: { source: 'deterministic', providerId: null, model: null } });
        compiled.treatment.shotDirections = compiled.treatment.shotDirections.map((d) => ({ ...d, mode: 'performance', medium: 'procedural' }));
        project = applyTreatmentToProject(compiled, { revision: compiled.treatment.revision }).project;
      }
      store.set(id, clone(actual.approveProductionStage(project, input)));
    });
    await service.startAutonomousVideo({ prompt: 'p', tools: ['image:local'], mediaMode: 'code-images', autoApprove: ['art', 'storyboard'] }, { autoApproveAuthorized: true });
    await vi.waitFor(() => expect(doubles.approveProductionReview).toHaveBeenCalledTimes(2));
    const project = store.get('mv-auto');
    expect(project.productionPolicy).toMatchObject({ strategy: 'code-first', maxGeneratedVideoPercent: 0 });
    expect(project.treatment.shotDirections.map((d) => d.mode)).toEqual(['cutaway']);
    expect(project.treatment.appliedRevision).toBe(project.treatment.revision);
    expect(codeFirstProductionAssets(project).conflicts).toEqual([]);
    expect(approvals().storyboard).toMatchObject({ approvedBy: 'autopilot' });
  });

  it('ignores a legacy proof grant: code renders the final without rendering or approving a proof', async () => {
    reviewFixture();
    const { renderProductionProof } = await import('../production/productionReviewService.js');
    await service.startAutonomousVideo({ prompt: 'p', tools: ['code:render'], authoring: { providerId: 'example', model: 'example-code' },
      autoApprove: ['art', 'storyboard', 'proof'] }, { autoApproveAuthorized: true });
    await vi.waitFor(() => expect(doubles.renderVideo).toHaveBeenCalledOnce());
    expect(renderProductionProof).not.toHaveBeenCalled();
    expect(approvals().proof).toBeUndefined();
    expect(actual.productionReadiness(store.get('mv-auto')).readyForProduction).toBe(true);
  });

  describe('waiting for Cast & Sets before the art gate (#10431)', () => {
    const setCast = (castAndSets) => { store.get('mv-auto').castAndSets = castAndSets; };
    const settleCast = (patch) => {
      Object.assign(store.get('mv-auto').castAndSets, patch);
      musicVideoEvents.emit('cast-and-sets', { projectId: 'mv-auto', stage: store.get('mv-auto').castAndSets });
    };
    const startWithCastDirecting = async (autoApprove) => {
      reviewFixture();
      // The guide is not there yet: no artifact on the draft, Cast & Sets still directing.
      const analyze = doubles.analyzeSong.getMockImplementation();
      doubles.analyzeSong.mockImplementation(async (...args) => {
        await analyze(...args);
        store.get('mv-auto').productionReview.draft.guideArtifactId = null;
        setCast({ status: 'directing', processId: 'cast-proc', revision: 1, images: {}, plan: {} });
      });
      await service.startAutonomousVideo({ prompt: 'p', tools: ['image:local'], ...(autoApprove ? { autoApprove } : {}) }, { autoApproveAuthorized: true });
      await vi.waitFor(() => expect(runOf()?.stages.produce.step).toBe('cast-and-sets'));
    };

    it('does not park while Cast & Sets is directing, then auto-approves art once it settles', async () => {
      await startWithCastDirecting(['art', 'storyboard']);
      expect(runOf()).toMatchObject({ status: 'running', stage: 'produce' });
      expect(doubles.approveProductionReview).not.toHaveBeenCalled();

      // The guide lands: direction + sheet, stage in review.
      store.get('mv-auto').productionReview.draft.guideArtifactId = 'guide';
      settleCast({ status: 'review', direction: { cast: 'x' }, artifactId: 'guide' });
      await vi.waitFor(() => expect(doubles.startProduction).toHaveBeenCalledOnce());
      expect(doubles.approveProductionReview.mock.calls.map(([, input]) => input.stage)).toEqual(['art', 'storyboard']);
    });

    it('without an art grant parks for a human only after the guide exists', async () => {
      await startWithCastDirecting();
      expect(runOf().status).toBe('running');
      store.get('mv-auto').productionReview.draft.guideArtifactId = 'guide';
      settleCast({ status: 'review', direction: { cast: 'x' }, artifactId: 'guide' });
      await settled('needs-human');
      expect(runOf()).toMatchObject({ errorCode: 'MUSIC_VIDEO_APPROVAL_REQUIRED' });
      expect(doubles.approveProductionReview).not.toHaveBeenCalled();
    });

    it('parks failed with the Cast & Sets error when it fails', async () => {
      await startWithCastDirecting(['art']);
      settleCast({ status: 'failed', stopReason: 'The character image failed twice' });
      await settled('failed');
      expect(runOf()).toMatchObject({ errorCode: 'CAST_SETS_FAILED', error: expect.stringContaining('The character image failed twice') });
    });
  });
});

describe('autopilot clears the gates it was granted on its own', () => {
  let actual;
  let prepare;
  beforeEach(async () => {
    creativeReview.real = true;
    actual = await vi.importActual('../productionReview.js');
    ({ prepareProductionReview: prepare } = await import('../production/productionReviewService.js'));
    doubles.approveProductionReview = stub('approve', async (id, input) => {
      store.set(id, clone(actual.approveProductionStage(clone(store.get(id)), input)));
    });
    doubles.verifyAlignment = stub('verify', async (id, { basis, notes, reviewer }) => {
      const project = store.get(id);
      project.productionReview = { ...project.productionReview, alignmentBasis: basis, alignmentReview: { basis, reviewer },
        draft: { ...project.productionReview.draft, timingStatus: 'verified', timingNotes: notes } };
    });
    doubles.alignLyrics = stub('align', async () => {});
    service.__setAutonomousDepsForTests(doubles);
  });
  afterEach(() => { prepare.mockReset(); prepare.mockImplementation(async () => {}); });

  const GUIDE = { cast: 'Paper dancer', environments: 'Theatre', visualLanguage: 'Ink silhouettes', motionLanguage: 'Slow orbit', guideArtifactId: 'guide' };
  const shot = { sceneId: 'shot', lyricCueIds: [], action: 'Dancer unfolds', staging: 'Wide theatre', camera: 'Orbit', transition: 'Fade' };
  const analyzed = (extra) => doubles.analyzeSong.mockImplementation(async () => {
    Object.assign(store.get('mv-auto'), {
      audioAnalysis: { durationSec: 20, sections: [{ id: 'chorus', label: 'Chorus', startSec: 0, endSec: 20 }] },
      scenes: [{ sceneId: 'shot', startSec: 0, endSec: 20, label: 'Chorus' }],
      devArtifacts: [{ id: 'guide', version: 1, file: 'guide.html', mimeType: 'text/html' }],
      ...extra,
    });
  });
  const GRANT = [{ autoApprove: ['art', 'storyboard'] }, { autoApproveAuthorized: true }];

  it('aligns, times and verifies the lyrics of a vocal song, then approves the storyboard', async () => {
    analyzed({
      lyricCues: [
        { id: 'c1', text: 'rain on glass', startSec: 1, endSec: 4, words: [
          { w: 'rain', startSec: 0.9, endSec: 2, conf: 'matched' }, { w: 'on', startSec: 2, endSec: 3, conf: 'matched' }, { w: 'glass', startSec: 3, endSec: 4, conf: 'matched' }] },
        { id: 'c2', text: 'neon home', startSec: null, endSec: null },
      ],
      productionReview: { draft: { ...GUIDE, lyricsMode: 'vocal', timingStatus: 'provisional', timingNotes: '', storyboard: [shot] } },
    });
    await service.startAutonomousVideo({ prompt: 'p', tools: ['image:local'], ...GRANT[0] }, GRANT[1]);
    await vi.waitFor(() => expect(doubles.startProduction).toHaveBeenCalledOnce());
    const project = store.get('mv-auto');
    expect(doubles.alignLyrics).toHaveBeenCalledWith('mv-auto', { isCancelled: expect.any(Function) });
    expect(project.lyricCues[0].words[0]).toMatchObject({ startSec: 0.9, conf: 'matched' });
    expect(project.lyricCues[1]).toMatchObject({ startSec: 4, endSec: 20, words: [{ w: 'neon', conf: 'interpolated' }, { w: 'home' }] });
    expect(project.productionReview.alignmentReview.reviewer).toMatchObject({ kind: 'autopilot', runId: runOf().id });
    expect(project.productionReview.draft.storyboard[0].lyricCueIds).toEqual(['c1', 'c2']);
    expect(project.productionReview.approvals).toMatchObject({ art: { approvedBy: 'autopilot' }, storyboard: { approvedBy: 'autopilot' } });
  });

  // Uniquely catches verified timing on the source being re-judged (and held) on the copy.
  it.each([
    { timing: 'playable', endSec: 2, valid: true },
    { timing: 'zero-duration', endSec: 0.9, valid: false },
    { timing: 'out-of-master', endSec: 21, valid: false },
    { timing: 'missing endpoint', endSec: null, valid: false },
  ])('rechecks $timing word spans before carrying over verified source timing', async ({ endSec, valid }) => {
    const source = clone(SONG_SOURCE);
    Object.assign(source.lyricCues[0].words[0], { startSec: 0.9, endSec });
    source.productionReview.alignmentBasis = actual.productionAlignmentBasis(source);
    store.set('mv-src', source);
    doubles.getTrack = vi.fn(async () => null);
    service.__setAutonomousDepsForTests(doubles);
    prepare.mockImplementation(async (id) => {
      const project = store.get(id);
      if (project.productionReview?.draft?.storyboard) return;
      Object.assign(project, {
        scenes: [{ sceneId: 'shot', startSec: 0, endSec: 20, label: 'Chorus' }],
        devArtifacts: [{ id: 'guide', version: 1, file: 'guide.html', mimeType: 'text/html' }],
        productionReview: { ...project.productionReview, draft: { ...GUIDE, lyricsMode: 'vocal', timingStatus: 'provisional', timingNotes: '', storyboard: [shot] } },
      });
    });
    await service.startAutonomousVideo({ prompt: 'p', tools: ['image:local'], fromProjectId: 'mv-src', ...GRANT[0] }, GRANT[1]);
    if (valid) {
      await vi.waitFor(() => expect(doubles.startProduction).toHaveBeenCalledOnce());
      expect(doubles.verifyAlignment).toHaveBeenCalledWith('mv-auto', expect.objectContaining({ notes: expect.stringContaining('source project') }));
    } else {
      await settled('needs-human');
      expect(runOf().error).toContain('Every lyric line needs bounded, positive-duration word timings');
      expect(actual.productionReadiness(store.get('mv-auto'))).toMatchObject({
        alignment: { status: 'provisional' },
        storyboard: { technicalProblemItems: expect.arrayContaining([expect.objectContaining({ code: 'word-timings' })]) },
      });
      expect(doubles.verifyAlignment).not.toHaveBeenCalled();
      expect(doubles.startProduction).not.toHaveBeenCalled();
    }
    expect(doubles.alignLyrics).not.toHaveBeenCalled();
    expect(doubles.analyzeSong).not.toHaveBeenCalled();
  });

  // Uniquely catches a run granted the storyboard parking for the director when a lyric edit stales that approval mid-production.
  it('approves a storyboard an edit staled again and resumes production', async () => {
    analyzed({ productionReview: { draft: { ...GUIDE, lyricsMode: 'instrumental', timingNotes: 'Synthetic instrumental master checked.', storyboard: [shot] } } });
    await service.startAutonomousVideo({ prompt: 'p', tools: ['image:local'], ...GRANT[0] }, GRANT[1]);
    await vi.waitFor(() => expect(doubles.startProduction).toHaveBeenCalledOnce());
    const project = store.get('mv-auto');
    project.scenes[0].lyricText = 'a changed lyric';
    project.productionRuns = [{ id: 'mvpr-1', status: 'blocked', createdAt: new Date().toISOString() }];
    expect(actual.productionReadiness(project).storyboard.approved).toBe(false);
    doubles.approveProductionReview.mockClear();
    await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'blocked', stopReason: 'Production review needs human approval' } });
    expect(doubles.approveProductionReview).toHaveBeenCalledWith('mv-auto', expect.objectContaining({ stage: 'storyboard', approvedBy: 'autopilot' }));
    expect(actual.productionReadiness(store.get('mv-auto')).storyboard.approved).toBe(true);
    expect(doubles.resumeProduction).toHaveBeenCalledWith('mv-auto', 'mvpr-1', { acceptBasis: true });
    expect(runOf().status).toBe('running');
  });

  it('marks an instrumental song as one instead of asking for lyrics', async () => {
    analyzed({ productionReview: { draft: { ...GUIDE, lyricsMode: 'vocal', storyboard: [shot] } } });
    await service.startAutonomousVideo({ prompt: 'p', tools: ['image:local'], instrumental: true, ...GRANT[0] }, GRANT[1]);
    await vi.waitFor(() => expect(doubles.startProduction).toHaveBeenCalledOnce());
    expect(store.get('mv-auto').productionReview.draft.lyricsMode).toBe('instrumental');
    expect(doubles.alignLyrics).not.toHaveBeenCalled();
  });

  it('still parks for a human on a lyric line it cannot time', async () => {
    analyzed({
      audioAnalysis: { durationSec: 20 },
      lyricCues: [{ id: 'c1', text: 'rain on glass', startSec: null, endSec: null }, { id: 'c2', text: 'neon home', startSec: 0, endSec: 20,
        words: [{ w: 'neon', startSec: 0, endSec: 10, conf: 'matched' }, { w: 'home', startSec: 10, endSec: 20, conf: 'matched' }] }],
      productionReview: { draft: { ...GUIDE, lyricsMode: 'vocal', timingStatus: 'provisional', storyboard: [shot] } },
    });
    await service.startAutonomousVideo({ prompt: 'p', tools: ['image:local'], ...GRANT[0] }, GRANT[1]);
    await settled('needs-human');
    expect(runOf().errorCode).toBe('MUSIC_VIDEO_APPROVAL_REQUIRED');
    expect(doubles.verifyAlignment).not.toHaveBeenCalled();
    expect(doubles.startProduction).not.toHaveBeenCalled();
  });

  it.each([
    ['the aligner fails', async () => { throw new Error('aligner offline'); }, 'Lyric alignment failed (aligner offline)'],
    ['the recognizer hears none of the words', async () => {}, 'Too little of the vocal was heard'],
  ])('does not verify guessed timings when %s', async (_, align, reason) => {
    doubles.alignLyrics = stub('align', align);
    service.__setAutonomousDepsForTests(doubles);
    analyzed({
      lyricCues: [{ id: 'c1', text: 'rain on glass', startSec: null, endSec: null }, { id: 'c2', text: 'neon home', startSec: null, endSec: null }],
      productionReview: { draft: { ...GUIDE, lyricsMode: 'vocal', timingStatus: 'provisional', storyboard: [shot] } },
    });
    await service.startAutonomousVideo({ prompt: 'p', tools: ['image:local'], ...GRANT[0] }, GRANT[1]);
    await settled('needs-human');
    expect(runOf()).toMatchObject({ errorCode: 'MUSIC_VIDEO_APPROVAL_REQUIRED', error: expect.stringContaining(reason) });
    // Skipped lines split the gap by word count instead of each taking the whole song.
    expect(store.get('mv-auto').lyricCues.map((c) => [c.startSec, c.endSec])).toEqual([[0, 12], [12, 20]]);
    expect(doubles.verifyAlignment).not.toHaveBeenCalled();
    expect(doubles.startProduction).not.toHaveBeenCalled();
  });

  it('leaves a newly aligned line provisional when its zero-duration word cannot be repaired', async () => {
    analyzed({
      lyricCues: [{ id: 'c1', text: 'neon home', startSec: 2, endSec: 2.04, words: [
        { w: 'neon', startSec: 2, endSec: 2, conf: 'matched' },
        { w: 'home', startSec: 2.01, endSec: 2.04, conf: 'matched' },
      ] }],
      productionReview: { draft: { ...GUIDE, lyricsMode: 'vocal', timingStatus: 'provisional', storyboard: [shot] } },
    });
    await service.startAutonomousVideo({ prompt: 'p', tools: ['image:local'], ...GRANT[0] }, GRANT[1]);
    await settled('needs-human');
    expect(runOf().error).toContain('Every lyric line needs bounded, positive-duration word timings');
    expect(doubles.verifyAlignment).not.toHaveBeenCalled();
    expect(doubles.startProduction).not.toHaveBeenCalled();
  });

  it('ends an in-flight alignment (vocal separation) when the run is canceled', async () => {
    let ended = null;
    doubles.alignLyrics = stub('align', (id, { isCancelled }) => new Promise((resolve, reject) => {
      const timer = setInterval(() => {
        if (isCancelled()) { clearInterval(timer); ended = 'canceled'; reject(Object.assign(new Error('cancelled'), { canceled: true })); }
      }, 5);
    }));
    service.__setAutonomousDepsForTests(doubles);
    analyzed({
      lyricCues: [{ id: 'c1', text: 'rain on glass', startSec: null, endSec: null }],
      productionReview: { draft: { ...GUIDE, lyricsMode: 'vocal', timingStatus: 'provisional', storyboard: [shot] } },
    });
    await service.startAutonomousVideo({ prompt: 'p', tools: ['image:local'], ...GRANT[0] }, GRANT[1]);
    await vi.waitFor(() => expect(doubles.alignLyrics).toHaveBeenCalledOnce());
    await service.cancelAutonomousVideo('mv-auto');
    await vi.waitFor(() => expect(ended).toBe('canceled'));
    expect(runOf().output.alignmentError ?? null).toBeNull();
  });

  it('keeps holding on a failed alignment until the timings change, then verifies a re-alignment by hand', async () => {
    doubles.alignLyrics = stub('align', async () => { throw new Error('aligner offline'); });
    service.__setAutonomousDepsForTests(doubles);
    analyzed({
      lyricCues: [{ id: 'c1', text: 'rain on glass', startSec: null, endSec: null }, { id: 'c2', text: 'neon home', startSec: null, endSec: null }],
      productionReview: { draft: { ...GUIDE, lyricsMode: 'vocal', timingStatus: 'provisional', storyboard: [shot] } },
    });
    await service.startAutonomousVideo({ prompt: 'p', tools: ['image:local'], ...GRANT[0] }, GRANT[1]);
    await settled('needs-human');

    // Unchanged timings: the stored error still describes them.
    await service.resumeAutonomousVideo('mv-auto');
    await settled('needs-human');
    expect(runOf().error).toContain('Lyric alignment failed (aligner offline)');

    const heard = (w, startSec) => ({ w, startSec, endSec: startSec + 1, conf: 'matched' });
    store.get('mv-auto').lyricCues = [
      { id: 'c1', text: 'rain on glass', startSec: 0, endSec: 12, words: [heard('rain', 0), heard('on', 1), heard('glass', 2)] },
      { id: 'c2', text: 'neon home', startSec: 12, endSec: 20, words: [heard('neon', 12), heard('home', 13)] },
    ];
    await service.resumeAutonomousVideo('mv-auto');
    await vi.waitFor(() => expect(doubles.startProduction).toHaveBeenCalledOnce());
    expect(doubles.verifyAlignment).toHaveBeenCalledOnce();
  });
});
