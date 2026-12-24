import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clone,
  creativeReview,
  doubles,
  legacyShotLocks,
  musicVideoEvents,
  runOf,
  service,
  settled,
  store,
  stub,
} from './autonomousService.testFixtures.js';

describe('orchestrated mode (brief.orchestrator)', () => {
  const ORCHESTRATOR = { providerId: 'orch', model: 'judge', effort: 'high' };
  let answers;
  const checkpointOf = (prompt) => (prompt.includes('the LYRICS') ? 'lyrics' : prompt.includes('SOUND AND LOOK') ? 'style'
    : prompt.includes('finished SONG') ? 'song' : prompt.includes('ART DIRECTION') ? 'art' : prompt.includes('STORYBOARD') ? 'storyboard'
      : prompt.includes('the STILLS') ? 'stills' : 'final');
  const reviews = () => (runOf().orchestration?.reviews || []).map((r) => `${r.checkpoint}:${r.verdict}`);

  beforeEach(() => {
    answers = {};
    doubles.orchestrate = vi.fn(async ({ prompt, images = [] }) => {
      const checkpoint = checkpointOf(prompt);
      const answer = (answers[checkpoint] || []).shift() || { verdict: 'approve', score: 8, notes: 'Ready.' };
      if (answer instanceof Error) throw answer;
      return { text: `Here is my call:\n${JSON.stringify(answer)}`, route: { providerId: 'orch', model: 'judge' }, visual: images.length > 0 };
    });
    doubles.galleryImagePath = vi.fn(async (filename) => `/gallery/${filename}`);
    doubles.alignLyrics = stub('align', async () => {});
    doubles.finalReviewFrames = vi.fn(async () => ({ images: [], frameTimes: [], facts: { error: 'no file in tests' }, cleanup: async () => {} }));
    service.__setAutonomousDepsForTests(doubles);
  });

  it('needs a signed-in session, replaces the checkpoints, and revises lyrics, style and a local song before production', async () => {
    await expect(service.startAutonomousVideo({ prompt: 'p', orchestrator: ORCHESTRATOR })).rejects.toMatchObject({ status: 403, code: 'AUTH_REQUIRED' });
    expect(store.size).toBe(0);

    answers.lyrics = [{ verdict: 'revise', score: 5, notes: 'The hook never repeats.', lyrics: '[Chorus]\nrain rain on glass' }];
    answers.style = [{ verdict: 'revise', score: 6, notes: 'Name the tempo.', sunoStyle: 'synthwave, 96 bpm, airy female vocal', lookPrompt: 'wet neon, teal and magenta' }];
    answers.song = [{ verdict: 'retake', score: 3, notes: 'The vocal is missing.' }];
    await service.startAutonomousVideo({ prompt: 'p', tools: ['image:local'], songSource: 'local', checkpoints: ['lyrics', 'song'], orchestrator: ORCHESTRATOR },
      { autoApproveAuthorized: { kind: 'session' } });
    await vi.waitFor(() => expect(doubles.startProduction).toHaveBeenCalledOnce());

    expect(runOf().brief).toMatchObject({ checkpoints: [], orchestrator: ORCHESTRATOR, orchestratorAuthorizedBy: { kind: 'session' } });
    expect(reviews()).toEqual(['lyrics:revise', 'lyrics:approve', 'style:revise', 'style:approve', 'song:retake', 'song:approve']);
    // The revisions are what the song and mood board were made from.
    expect(runOf().output).toMatchObject({ lyrics: '[Chorus]\nrain rain on glass', sunoStyle: 'synthwave, 96 bpm, airy female vocal' });
    // Its notes render on the run's own image tool (#10531).
    expect(doubles.createMoodBoard).toHaveBeenCalledWith(expect.objectContaining({ stylePrompt: 'wet neon, teal and magenta' }),
      { renderRoute: { target: 'music-video', mode: 'local', model: undefined } });
    expect(doubles.generateLocalSong).toHaveBeenCalledTimes(2);
    expect(doubles.generateLocalSong.mock.calls[0][0]).toMatchObject({ lyrics: '[Chorus]\nrain rain on glass', prompt: expect.stringContaining('96 bpm') });
    // The orchestrator also judges production's plates and drafts.
    expect(doubles.startProduction).toHaveBeenCalledWith('mv-auto', expect.objectContaining({ reviewer: { providerId: 'orch', model: 'judge' } }));
    expect(doubles.orchestrate).toHaveBeenCalledWith(expect.objectContaining({ orchestrator: ORCHESTRATOR }));
  });

  // Uniquely catches a late song-retake verdict unlinking a canceled project's track or restarting song generation.
  it('keeps the song linked when a retake review returns after cancellation', async () => {
    const review = Promise.withResolvers();
    const orchestrate = doubles.orchestrate.getMockImplementation();
    doubles.orchestrate.mockImplementation((args) => checkpointOf(args.prompt) === 'song' ? review.promise : orchestrate(args));
    await service.startAutonomousVideo({ prompt: 'p', songSource: 'local', orchestrator: ORCHESTRATOR }, { autoApproveAuthorized: true });
    await vi.waitFor(() => expect(doubles.orchestrate.mock.calls.some(([args]) => checkpointOf(args.prompt) === 'song')).toBe(true));
    await service.cancelAutonomousVideo('mv-auto');
    review.resolve({ text: JSON.stringify({ verdict: 'retake', score: 3, notes: 'Try another take.' }), route: ORCHESTRATOR, visual: false });
    await service.__testing.settleBackground();
    expect(runOf()).toMatchObject({ status: 'canceled', stage: 'analyze' });
    expect(store.get('mv-auto').trackId).toBe('track-1');
    expect(doubles.generateLocalSong).toHaveBeenCalledOnce();
    expect(doubles.startProduction).not.toHaveBeenCalled();
  });

  // Uniquely catches a run with no video tool spending on clips, the orchestrator approving stills it never saw,
  // or a flagged still not going back to production with the fix.
  it('stops production after the stills, regenerates the ones the orchestrator flags, then waits for the director', async () => {
    await service.startAutonomousVideo({ prompt: 'p', tools: ['image:local'], orchestrator: ORCHESTRATOR }, { autoApproveAuthorized: true });
    await vi.waitFor(() => expect(doubles.startProduction).toHaveBeenCalledOnce());
    expect(doubles.startProduction).toHaveBeenCalledWith('mv-auto', expect.objectContaining({ stopBefore: 'clips' }));
    store.get('mv-auto').scenes = [
      { sceneId: 'mvs-a', label: 'Intro', framePrompt: 'a skater at dusk', referenceImageId: 'a1.png' },
      { sceneId: 'mvs-b', label: 'Verse', framePrompt: 'a boardroom', referenceImageId: 'b1.png' },
    ];
    answers.stills = [{ verdict: 'revise', score: 5, notes: 'One extra hand.', issues: [{ sceneId: 'mvs-b', text: 'The chair has three hands on it.' }, { sceneId: 'mvs-x', text: 'not a shot' }] }];
    await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'awaiting-video' } });
    expect(doubles.orchestrate).toHaveBeenLastCalledWith(expect.objectContaining({ images: ['/gallery/a1.png', '/gallery/b1.png'] }));
    expect(store.get('mv-auto').scenes[1]).toMatchObject({ referenceImageId: 'b1.png', stillFixes: { text: 'The chair has three hands on it.', pending: true, replaces: 'b1.png' } });
    expect(store.get('mv-auto').scenes[0].referenceImageId).toBe('a1.png');
    expect(doubles.resumeProduction).toHaveBeenCalledWith('mv-auto', 'mvpr-1', { acceptBasis: true, stopBefore: 'clips' });
    expect(runOf().status).toBe('running');

    // The regenerated still passes: the run waits for the director, and approving goes on to the clips with the added video tool.
    store.get('mv-auto').scenes[1].referenceImageId = 'b2.png';
    await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'awaiting-video' } });
    expect(reviews().filter((r) => r.startsWith('stills'))).toEqual(['stills:revise', 'stills:approve']);
    expect(runOf()).toMatchObject({ status: 'awaiting-approval', awaiting: 'stills' });
    store.get('mv-auto').productionRuns = [{ id: 'mvpr-1', status: 'awaiting-video', createdAt: new Date().toISOString() }];
    store.get('mv-auto').scenes[0].shotMode = 'performance';
    doubles.resumeProduction.mockClear();
    doubles.localVideoTakesSongAudio.mockResolvedValue(true);
    await service.resumeAutonomousVideo('mv-auto', { addTools: ['video:local'] });
    expect(runOf().brief).toMatchObject({ tools: ['image:local', 'video:local'], stopBeforeVideo: false });
    expect(store.get('mv-auto').automation.tools).toEqual(['image:local', 'video:local']);
    // The added local video tool sets the project's renderer, and a performance shot keeps lip-syncing on local LTX.
    expect(store.get('mv-auto').videoSettings).toMatchObject({ backend: 'local', generationMode: 'suppliedAudio' });
    expect(store.get('mv-auto').scenes[0].shotMode).toBe('performance');
    expect(doubles.resumeProduction).toHaveBeenCalledWith('mv-auto', 'mvpr-1', expect.objectContaining({
      pool: expect.arrayContaining([expect.objectContaining({ kind: 'video', mode: 'local' })]) }));
    expect(doubles.resumeProduction.mock.calls[0][2].stopBefore).toBeUndefined();
  });

  // Old saved shot approvals do not prevent an authorized still repair.
  it('lands still repairs on shots with legacy approvals and retains their old images as takes', async () => {
    const actual = await vi.importActual('../productionReview.js');
    await service.startAutonomousVideo({ prompt: 'p', tools: ['image:local'], orchestrator: ORCHESTRATOR }, { autoApproveAuthorized: true });
    await vi.waitFor(() => expect(doubles.startProduction).toHaveBeenCalledOnce());
    const runId = runOf().id;
    Object.assign(store.get('mv-auto'), {
      audioAnalysis: { durationSec: 20, sections: [{ id: 'chorus', label: 'Chorus', startSec: 0, endSec: 20 }] },
      scenes: [{ sceneId: 'mvs-a', label: 'Intro', startSec: 0, endSec: 10, framePrompt: 'a skater at dusk', referenceImageId: 'a1.png' },
        { sceneId: 'mvs-b', label: 'Verse', startSec: 10, endSec: 20, framePrompt: 'a boardroom', referenceImageId: 'b1.png' }],
      devArtifacts: [{ id: 'guide', version: 1, file: 'guide.html', mimeType: 'text/html' }],
      productionReview: { draft: { cast: 'A skater', environments: 'Skate park', visualLanguage: 'Ink', motionLanguage: 'Glide', guideArtifactId: 'guide',
        lyricsMode: 'instrumental', timingNotes: '', storyboard: [
        { sceneId: 'mvs-a', lyricCueIds: [], action: 'Skater rolls in', staging: 'Wide', camera: 'Track', transition: 'Cut' },
        { sceneId: 'mvs-b', lyricCueIds: [], action: 'Board meets', staging: 'Medium', camera: 'Static', transition: 'Cut' }] } },
    });
    for (const stage of ['art', 'storyboard']) {
      store.set('mv-auto', clone(actual.approveProductionStage(clone(store.get('mv-auto')), { stage, basis: actual.productionReadiness(store.get('mv-auto')).basis[stage],
        approvedBy: 'orchestrator', reviewer: { kind: 'orchestrator', runId, providerId: 'orch', model: 'judge' } })));
    }
    expect(actual.shotLocks(store.get('mv-auto'))).toEqual({ 'mvs-a': 'locked', 'mvs-b': 'locked' });

    answers.stills = [{ verdict: 'revise', score: 5, notes: 'One extra hand.', issues: [{ sceneId: 'mvs-b', text: 'The chair has three hands on it.' }] }];
    await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'awaiting-video' } });
    expect(store.get('mv-auto').scenes[1]).toMatchObject({ referenceImageId: 'b1.png', stillFixes: { text: 'The chair has three hands on it.', pending: true, replaces: 'b1.png' } });
    expect(actual.shotLocks(store.get('mv-auto'))).toEqual({ 'mvs-a': 'locked', 'mvs-b': 'locked' });
    expect(store.get('mv-auto').productionReview.feedback || []).toEqual([]);
    expect(runOf().orchestration.reviews.at(-1).notes).toContain('Regenerating 1 still');
    expect(doubles.resumeProduction).toHaveBeenCalledWith('mv-auto', 'mvpr-1', { acceptBasis: true, stopBefore: 'clips' });

    // Legacy director-created locks are no longer a precondition for repairing a still.
    store.get('mv-auto').scenes[1].referenceImageId = 'b2.png';
    store.set('mv-auto', legacyShotLocks(actual, ['mvs-a', 'mvs-b'], { approvedBy: 'director' }));
    doubles.resumeProduction.mockClear();
    answers.stills = [{ verdict: 'revise', score: 5, notes: 'Wrong sky.', issues: [{ sceneId: 'mvs-a', text: 'The sky is noon, not dusk.' }] }];
    await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'awaiting-video' } });
    expect(store.get('mv-auto').scenes[0]).toMatchObject({ referenceImageId: 'a1.png', stillFixes: { text: 'The sky is noon, not dusk.', pending: true, replaces: 'a1.png' },
      takes: expect.arrayContaining([expect.objectContaining({ kind: 'image', assetId: 'a1.png' })]) });
    const last = runOf().orchestration.reviews.at(-1);
    expect(last).toMatchObject({ checkpoint: 'stills', verdict: 'revise', notes: expect.stringContaining('Regenerating 1 still') });
    expect(doubles.resumeProduction).toHaveBeenCalledWith('mv-auto', 'mvpr-1', { acceptBasis: true, stopBefore: 'clips' });
    expect(runOf().status).toBe('running');
  });

  // Uniquely catches a 69-shot run parking at the default 40 generations before every shot has a still.
  it('grows a default generation limit to the shots left, but parks at a limit the director chose', async () => {
    await service.startAutonomousVideo({ prompt: 'p', tools: ['image:local'], orchestrator: ORCHESTRATOR }, { autoApproveAuthorized: true });
    await vi.waitFor(() => expect(doubles.startProduction).toHaveBeenCalledOnce());
    store.get('mv-auto').scenes = Array.from({ length: 30 }, (_, i) => ({ sceneId: `mvs-${i}`, label: `Shot ${i}`, framePrompt: 'a skater', ...(i < 5 ? { referenceImageId: `s${i}.png` } : {}) }));
    const limited = { status: 'limit-reached', stopBefore: 'clips', limits: { maxGenerations: 40 }, usage: { generations: 40 } };
    await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: limited });
    expect(doubles.resumeProduction).toHaveBeenCalledWith('mv-auto', 'mvpr-1', { acceptBasis: true, limits: { maxGenerations: 90 } });
    expect(runOf().status).toBe('running');

    store.delete('mv-auto');
    doubles.startProduction.mockClear();
    doubles.resumeProduction.mockClear();
    await service.startAutonomousVideo({ prompt: 'p', tools: ['image:local'], orchestrator: ORCHESTRATOR, limits: { maxGenerations: 40 } }, { autoApproveAuthorized: true });
    await vi.waitFor(() => expect(doubles.startProduction).toHaveBeenCalledOnce());
    store.get('mv-auto').scenes = [{ sceneId: 'mvs-a', label: 'Intro', framePrompt: 'a skater' }];
    await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: limited });
    expect(doubles.resumeProduction).not.toHaveBeenCalled();
    expect(runOf()).toMatchObject({ status: 'needs-human', errorCode: 'PRODUCTION_PARKED' });
  });

  describe('a production run blocked on its pilot', () => {
    let pilotInputBasis;
    let pilotDependencies;
    beforeEach(async () => {
      ({ pilotInputBasis, pilotDependencies } = await import('../production/productionPilot.js'));
      doubles.approveProductionReview = stub('approve', async () => {});
      service.__setAutonomousDepsForTests(doubles);
    });
    const pilotFixture = async (limits) => {
      await service.startAutonomousVideo({ prompt: 'p', tools: ['image:local', 'video:local'], orchestrator: ORCHESTRATOR, ...(limits ? { limits } : {}) }, { autoApproveAuthorized: true });
      await vi.waitFor(() => expect(doubles.startProduction).toHaveBeenCalledOnce());
      store.get('mv-auto').scenes = [{ sceneId: 'mvs-a', label: 'Skate park', startSec: 0, endSec: 4, prompt: 'a skater carves the bowl', referenceImageId: 'a1.png', videoHistoryId: 'clip-1', takes: [] }];
      store.get('mv-auto').productionRuns = [{ id: 'mvpr-1', status: 'blocked', createdAt: new Date().toISOString(), pilot: { scenes: [] } }];
    };
    // A pilot review of the scene as it stands now, with the given verdict.
    const reviewPilot = (id, result) => {
      const project = store.get('mv-auto');
      project.autoReviews = [...(project.autoReviews || []), { id, status: result.verdict === 'pass' ? 'passed' : 'needs-human',
        attempts: [{ n: 1, excerptId: 'test-proof', review: { checks: {}, findings: [], ...result, dependencies: pilotDependencies(project, 'mvs-a') } }] }];
      project.productionRuns[0].pilot = { scenes: [{ sceneId: 'mvs-a', operation: 'cutaway', reviewRunId: id, inputBasis: pilotInputBasis(project, 'mvs-a') }] };
    };
    const blocked = () => service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'blocked', stopReason: 'Pilot mvs-a: revise.' } });

    // Uniquely catches a failed pilot parking an orchestrated run, or a repair the next take never sees.
    it('repairs a failed pilot within the review limit, then accepts its last take with the findings noted', async () => {
      await pilotFixture({ maxReviewAttempts: 1 });
      reviewPilot('rev-1', { verdict: 'revise', reason: 'The skater floats above the ramp.', checks: { motion: 'fail' },
        findings: [{ severity: 'blocking', note: 'Wheels never touch the coping.' }] });
      await blocked();
      expect(store.get('mv-auto').scenes[0]).toMatchObject({ videoHistoryId: 'clip-1',
        clipFixes: { text: 'The skater floats above the ramp. Wheels never touch the coping.' } });
      expect(reviews()).toContain('pilot:revise');
      expect(doubles.resumeProduction).toHaveBeenLastCalledWith('mv-auto', 'mvpr-1', { acceptBasis: true });
      expect(runOf().status).toBe('running');

      // Production made the shot again from the fix, and that take failed too: the repair is spent.
      store.get('mv-auto').scenes[0].videoHistoryId = 'clip-2';
      reviewPilot('rev-2', { verdict: 'revise', reason: 'The landing is still soft.' });
      doubles.resumeProduction.mockClear();
      await blocked();
      expect(store.get('mv-auto').productionRuns[0].pilot.scenes[0].accepted).toMatchObject({ reviewRunId: 'rev-2', by: 'orchestrator',
        note: expect.stringContaining('The landing is still soft.') });
      expect(reviews().filter((r) => r.startsWith('pilot'))).toEqual(['pilot:revise', 'pilot:approve']);
      expect(doubles.resumeProduction).toHaveBeenCalledWith('mv-auto', 'mvpr-1', { acceptBasis: true });
      expect(runOf().status).toBe('running');
    });

    it('applies pilot repairs regardless of legacy run or director shot locks', async () => {
      const actual = await vi.importActual('../productionReview.js');
      await pilotFixture();
      const lock = (fields) => store.set('mv-auto', legacyShotLocks(actual, ['mvs-a'], fields));
      lock({ approvedBy: 'orchestrator', reviewer: { kind: 'orchestrator', runId: runOf().id } });
      reviewPilot('rev-1', { verdict: 'revise', reason: 'The skater floats above the ramp.' });
      await blocked();
      expect(store.get('mv-auto').scenes[0].clipFixes).toMatchObject({ text: 'The skater floats above the ramp.' });
      expect(actual.shotLocks(store.get('mv-auto'))['mvs-a']).toBe('locked');
      expect(doubles.resumeProduction).toHaveBeenLastCalledWith('mv-auto', 'mvpr-1', { acceptBasis: true });

      lock({ approvedBy: 'director' });
      store.get('mv-auto').scenes[0].videoHistoryId = 'clip-2';
      reviewPilot('rev-2', { verdict: 'revise', reason: 'The landing is soft.' });
      doubles.resumeProduction.mockClear();
      await blocked();
      expect(store.get('mv-auto').scenes[0].clipFixes).toMatchObject({ text: 'The skater floats above the ramp. The landing is soft.' });
      const last = runOf().orchestration.reviews.at(-1);
      expect(last).toMatchObject({ checkpoint: 'pilot', verdict: 'revise', notes: expect.stringContaining('generated again') });
      expect(doubles.resumeProduction).toHaveBeenCalledWith('mv-auto', 'mvpr-1', { acceptBasis: true });
      expect(runOf().status).toBe('running');
    });

    // Uniquely catches an orchestrated run parking on the proof gate after its pilot passed.
    it('approves the passing pilot as the proof from its machine review', async () => {
      await pilotFixture();
      reviewPilot('rev-1', { verdict: 'pass', reason: 'The carve lands on the downbeat.', checks: { motion: 'pass', audioSync: 'pass' } });
      creativeReview.readiness = { proof: { approved: false, problems: [] } };
      await blocked();
      expect(doubles.approveProductionReview).toHaveBeenCalledWith('mv-auto', expect.objectContaining({ stage: 'proof', basis: 'test-proof', approvedBy: 'orchestrator',
        proofReview: expect.objectContaining({ method: 'machine', watchedWithAudio: false, excerptId: 'test-proof', filename: 'test-proof.mp4',
          machineEvidence: expect.objectContaining({ audioReview: expect.stringContaining('audioSync pass') }) }) }));
      expect(reviews()).toContain('proof:approve');
      expect(doubles.resumeProduction).toHaveBeenCalledWith('mv-auto', 'mvpr-1', { acceptBasis: true });
    });

    // Uniquely catches an orchestrated run parking on a clip the machine failed to save, or retrying one forever.
    it('retries a clip that failed on infrastructure, then parks once the slot spent its retries', async () => {
      await pilotFixture();
      const busy = 'Timed out waiting for backup publication admission at <data>/backup-admission/cut. No publication writes started.';
      const failedClip = (n) => ({ key: `clip:mvs-a:base:${n}`, kind: 'clip', sceneId: 'mvs-a', revisionId: null, status: 'failed', error: busy });
      const production = store.get('mv-auto').productionRuns[0];
      production.steps = [failedClip(1)];
      await blocked();
      expect(doubles.resumeProduction).toHaveBeenLastCalledWith('mv-auto', 'mvpr-1', { acceptBasis: true });
      expect(runOf().status).toBe('running');

      // The slot's retries are spent: the third failure parks.
      doubles.resumeProduction.mockClear();
      production.retryAcknowledged = ['clip:mvs-a:base:1', 'clip:mvs-a:base:2'];
      production.steps = [failedClip(1), failedClip(2), failedClip(3)];
      await blocked();
      expect(doubles.resumeProduction).not.toHaveBeenCalled();
      expect(runOf()).toMatchObject({ status: 'needs-human', errorCode: 'PRODUCTION_PARKED' });
    });

    it('resumes for a clip that may be billed only while its job can still be collected', async () => {
      await pilotFixture();
      store.get('mv-auto').scenes[0].videoHistoryId = null;
      store.get('mv-auto').productionRuns[0].steps = [{ key: 'clip:mvs-a:base:1', kind: 'clip', sceneId: 'mvs-a', revisionId: null, status: 'failed', jobId: 'job-1',
        error: 'Runway did not finish within 1800s; last status error: Runway status check failed: HTTP 503. This render may be billed: look for task-1 in your Runway account before you render it again' }];
      const queue = await doubles.mediaQueue();
      doubles.mediaQueue.mockResolvedValue({ ...queue, getJob: () => ({ id: 'job-1', status: 'failed', remoteRequest: {} }) });
      await blocked();
      expect(doubles.resumeProduction).toHaveBeenCalledOnce();
      expect(runOf().status).toBe('running');

      doubles.resumeProduction.mockClear();
      doubles.mediaQueue.mockResolvedValue(queue);
      await blocked();
      expect(doubles.resumeProduction).not.toHaveBeenCalled();
      expect(runOf()).toMatchObject({ status: 'needs-human', errorCode: 'PRODUCTION_PARKED' });
    });

    // Uniquely catches a pre-composed-default footage run parking on its draft render instead of composing its shots.
    it('composes a legacy footage project whose draft review stopped for want of a document', async () => {
      await pilotFixture();
      store.get('mv-auto').composition = { mode: 'document', textCues: [{ id: 'cue' }] };
      const stopped = { status: 'stopped', stopReason: 'The review paused: The draft could not render: This project has no composition document on this machine' };
      Object.assign(store.get('mv-auto').productionRuns[0], stopped);
      await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: stopped });
      expect(store.get('mv-auto').composition).toEqual({ mode: 'composed', textCues: [{ id: 'cue' }] });
      expect(doubles.resumeProduction).toHaveBeenLastCalledWith('mv-auto', 'mvpr-1', { acceptBasis: true });
      expect(runOf().status).toBe('running');
    });
  });

  // Uniquely catches an unviewable still being recorded as an approved review while the run still waits for the director.
  it('does not record approval for stills the reviewer could not see', async () => {
    await service.startAutonomousVideo({ prompt: 'p', tools: ['image:local'], orchestrator: ORCHESTRATOR }, { autoApproveAuthorized: true });
    await vi.waitFor(() => expect(doubles.startProduction).toHaveBeenCalledOnce());
    store.get('mv-auto').scenes = [{ sceneId: 'mvs-a', label: 'Intro', framePrompt: 'a skater', referenceImageId: 'a1.png' }];
    doubles.galleryImagePath.mockRejectedValue(new Error('missing'));
    await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'awaiting-video' } });
    expect(reviews().filter((r) => r.startsWith('stills'))).toEqual(['stills:revise']);
    expect(runOf()).toMatchObject({ status: 'awaiting-approval', awaiting: 'stills' });
  });

  // Uniquely catches a cancel during the pending stills review being undone by its verdict (clearing stills, resuming production, spending).
  it('ignores a stills verdict that lands after the run was cancelled', async () => {
    await service.startAutonomousVideo({ prompt: 'p', tools: ['image:local'], orchestrator: ORCHESTRATOR }, { autoApproveAuthorized: true });
    await vi.waitFor(() => expect(doubles.startProduction).toHaveBeenCalledOnce());
    store.get('mv-auto').scenes = [{ sceneId: 'mvs-a', label: 'Intro', framePrompt: 'a skater', referenceImageId: 'a1.png' }];
    let release;
    doubles.orchestrate.mockImplementation(() => new Promise((resolve) => { release = () => resolve({
      text: JSON.stringify({ verdict: 'revise', score: 4, notes: 'Bad.', issues: [{ sceneId: 'mvs-a', text: 'wrong' }] }),
      route: { providerId: 'orch', model: 'judge' }, visual: true }); }));
    doubles.resumeProduction.mockClear();
    doubles.orchestrate.mockClear();
    const settling = service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'awaiting-video' } });
    await vi.waitFor(() => expect(doubles.orchestrate).toHaveBeenCalled());
    await service.cancelAutonomousVideo('mv-auto');
    release();
    await settling;
    expect(runOf().status).toBe('canceled');
    expect(doubles.resumeProduction).not.toHaveBeenCalled();
    expect(store.get('mv-auto').scenes[0].referenceImageId).toBe('a1.png');
  });

  it('keeps a frame selected while a stills review is in flight', async () => {
    await service.startAutonomousVideo({ prompt: 'p', tools: ['image:local'], orchestrator: ORCHESTRATOR }, { autoApproveAuthorized: true });
    await vi.waitFor(() => expect(doubles.startProduction).toHaveBeenCalledOnce());
    store.get('mv-auto').scenes = [{ sceneId: 'mvs-a', label: 'Intro', framePrompt: 'a skater', referenceImageId: 'a1.png' }];
    let release;
    doubles.orchestrate.mockImplementation(() => new Promise((resolve) => { release = () => resolve({
      text: JSON.stringify({ verdict: 'revise', score: 4, notes: 'Bad.', issues: [{ sceneId: 'mvs-a', text: 'wrong' }] }),
      route: { providerId: 'orch', model: 'judge' }, visual: true }); }));
    doubles.resumeProduction.mockClear();
    doubles.orchestrate.mockClear();
    const settling = service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'awaiting-video' } });
    await vi.waitFor(() => expect(doubles.orchestrate).toHaveBeenCalled());
    store.get('mv-auto').scenes[0].referenceImageId = 'director-choice.png';
    release();
    await settling;
    expect(store.get('mv-auto').scenes[0]).toMatchObject({ referenceImageId: 'director-choice.png' });
    expect(store.get('mv-auto').scenes[0].stillFixes).toBeUndefined();
    expect(runOf().orchestration.reviews.at(-1).notes).toContain('changed while the stills were being reviewed');
    expect(doubles.resumeProduction).not.toHaveBeenCalled();
  });

  // Uniquely catches the orchestrator approving art or a storyboard it still wants changed once its revisions run out.
  it('parks for the director with the open changes named when a production gate runs out of revisions', async () => {
    creativeReview.real = true;
    const actual = await vi.importActual('../productionReview.js');
    doubles.approveProductionReview = stub('approve', async (id, input) => { store.set(id, clone(actual.approveProductionStage(clone(store.get(id)), input))); });
    service.__setAutonomousDepsForTests(doubles);
    doubles.analyzeSong.mockImplementation(async () => {
      Object.assign(store.get('mv-auto'), {
        audioAnalysis: { durationSec: 20, sections: [{ id: 'chorus', label: 'Chorus', startSec: 0, endSec: 20 }] },
        scenes: [{ sceneId: 'shot', startSec: 0, endSec: 20, label: 'Chorus' }],
        devArtifacts: [{ id: 'guide', version: 1, file: 'guide.html', mimeType: 'text/html' }],
        productionReview: { draft: { cast: 'A dancer', environments: 'Theatre', visualLanguage: 'Ink', motionLanguage: 'Orbit', guideArtifactId: 'guide',
          lyricsMode: 'instrumental', timingNotes: '', storyboard: [{ sceneId: 'shot', lyricCueIds: [], action: 'Dancer unfolds', staging: 'Wide', camera: 'Orbit', transition: 'Fade' }] } },
      });
    });
    const vague = { verdict: 'revise', notes: 'Still vague.', changes: [{ field: 'cast', text: 'A dancer in a red scarf' }] };
    answers.art = [vague, vague];
    await service.startAutonomousVideo({ prompt: 'p', tools: ['code:render'], authoring: { providerId: 'example', model: 'example-code' },
      limits: { maxReviewAttempts: 1 }, orchestrator: ORCHESTRATOR }, { autoApproveAuthorized: true });
    await settled('needs-human');
    expect(runOf()).toMatchObject({ errorCode: 'MUSIC_VIDEO_APPROVAL_REQUIRED', error: expect.stringContaining('cast: A dancer in a red scarf') });
    expect(reviews().filter((r) => r.startsWith('art'))).toEqual(['art:revise', 'art:revise']);
    expect(store.get('mv-auto').productionReview.approvals?.art).toBeFalsy();
    expect(doubles.renderVideo).not.toHaveBeenCalled();
  });

  it('stops revising at the review limit and keeps a Suno song rather than spend credits on a retake', async () => {
    answers.lyrics = Array.from({ length: 5 }, (_, i) => ({ verdict: 'revise', notes: 'Again.', lyrics: `take ${i + 1}` }));
    answers.song = [{ verdict: 'retake', notes: 'Muddy mix.' }];
    await service.startAutonomousVideo({ prompt: 'p', tools: ['image:local'], limits: { maxReviewAttempts: 2 }, orchestrator: ORCHESTRATOR },
      { autoApproveAuthorized: true });
    await vi.waitFor(() => expect(doubles.startProduction).toHaveBeenCalledOnce());
    expect(reviews().slice(0, 3)).toEqual(['lyrics:revise', 'lyrics:revise', 'lyrics:approve']);
    expect(runOf().output.lyrics).toBe('take 2');
    expect(runOf().orchestration.reviews[2].notes).toMatch(/Revision limit reached/);
    expect(doubles.generateSunoSong).toHaveBeenCalledOnce();
    expect(runOf().orchestration.reviews.find((r) => r.checkpoint === 'song')).toMatchObject({ verdict: 'approve', notes: expect.stringMatching(/spends credits/) });
  });

  it('resumes a retried review from the latest revision instead of the first draft', async () => {
    answers.lyrics = [{ verdict: 'revise', notes: 'Sharper hook.', lyrics: 'take 2' }, new Error('provider timed out')];
    answers.style = [{ verdict: 'revise', notes: 'Name the tempo.', sunoStyle: 'synthwave, 96 bpm' }, new Error('provider timed out')];
    await service.startAutonomousVideo({ prompt: 'p', tools: ['image:local'], songSource: 'local', orchestrator: ORCHESTRATOR }, { autoApproveAuthorized: true });
    await settled('failed');
    expect(runOf().output.lyricsForReview).toBe('take 2');

    await service.resumeAutonomousVideo('mv-auto');
    await settled('failed');
    expect(runOf().output).toMatchObject({ lyrics: 'take 2', styleDraft: expect.objectContaining({ sunoStyle: 'synthwave, 96 bpm' }) });
    const judged = doubles.orchestrate.mock.calls.map(([{ prompt }]) => prompt);
    expect(judged.filter((prompt) => checkpointOf(prompt) === 'lyrics').at(-1)).toContain('take 2');

    await service.resumeAutonomousVideo('mv-auto');
    await vi.waitFor(() => expect(doubles.startProduction).toHaveBeenCalledOnce());
    expect(doubles.orchestrate.mock.calls.map(([{ prompt }]) => prompt).filter((prompt) => checkpointOf(prompt) === 'style').at(-1)).toContain('96 bpm');
    expect(runOf().output).toMatchObject({ sunoStyle: 'synthwave, 96 bpm', styleDraft: null, lyricsForReview: null });
    expect(reviews()).toEqual(['lyrics:revise', 'lyrics:approve', 'style:revise', 'style:approve', 'song:approve']);
  });

  it('clears art, lyric timing and storyboard like a director, then re-authors the sections it flags in the final video', async () => {
    creativeReview.real = true;
    const actual = await vi.importActual('../productionReview.js');
    doubles.approveProductionReview = stub('approve', async (id, input) => {
      store.set(id, clone(actual.approveProductionStage(clone(store.get(id)), input)));
    });
    doubles.verifyAlignment = stub('verify', async (id, { basis, notes, reviewer }) => {
      const project = store.get(id);
      expect(basis).toBe(actual.productionAlignmentBasis(project));
      project.productionReview = { ...project.productionReview, alignmentBasis: basis, alignmentReview: { basis, reviewer },
        draft: { ...project.productionReview.draft, timingStatus: 'verified', timingNotes: notes } };
    });
    // Change requests go through the real review records; the re-plan rewrites the named shot.
    doubles.addFeedback = stub('feedback', async (id, input) => {
      const project = actual.recordProductionFeedback(clone(store.get(id)), input);
      store.set(id, clone(project));
      return { feedbackId: project.productionReview.feedback.at(-1).id };
    });
    doubles.closeFeedback = stub('resolve', async (id, input) => { store.set(id, clone(actual.resolveProductionFeedback(clone(store.get(id)), input))); });
    doubles.reviseFromFeedback = stub('replan', async (id) => {
      const project = store.get(id);
      project.scenes = project.scenes.map((scene) => ({ ...scene, prompt: 'Close on the scarf' }));
      project.productionReview.draft.storyboard = project.productionReview.draft.storyboard.map((shot) => ({ ...shot, action: 'Close on the scarf' }));
      store.set(id, clone(actual.recordProductionFeedback(project, { stage: 'storyboard', basis: actual.productionReviewBasis(project).storyboard,
        target: 'shot', text: 'Human note during planning', decision: 'structure-accepted' })));
    });
    // The first re-plan fails: the stage fails for a Retry instead of approving the unchanged shot.
    doubles.reviseFromFeedback.mockImplementationOnce(async (id) => {
      const project = store.get(id);
      store.set(id, clone(actual.recordProductionFeedback(project, { stage: 'storyboard', basis: actual.productionReviewBasis(project).storyboard,
        target: 'shot', text: 'Human request during failed planning', decision: 'request-changes' })));
      throw new Error('planner offline');
    });
    service.__setAutonomousDepsForTests(doubles);
    doubles.analyzeSong.mockImplementation(async () => {
      Object.assign(store.get('mv-auto'), {
        audioAnalysis: { durationSec: 20, sections: [{ id: 'chorus', label: 'Chorus', startSec: 0, endSec: 20 }] },
        // The second line was skipped by alignment; the orchestrator times it by hand.
        lyricCues: [
          { id: 'c1', text: 'rain on glass', startSec: 1, endSec: 4, words: [
            { w: 'rain', startSec: 1, endSec: 2, conf: 'matched' }, { w: 'on', startSec: 2, endSec: 3, conf: 'matched' }, { w: 'glass', startSec: 3, endSec: 4, conf: 'matched' }] },
          { id: 'c2', text: 'neon home', startSec: null, endSec: null },
        ],
        scenes: [{ sceneId: 'shot', startSec: 0, endSec: 20, label: 'Chorus' }],
        devArtifacts: [{ id: 'guide', version: 1, file: 'guide.html', mimeType: 'text/html' }],
        // The art review looks at the renders, character sheet first.
        castAndSets: { status: 'approved', plan: { stage: { kind: 'set' }, lead: { kind: 'character' } },
          images: { stage: { status: 'done', imageId: 'stage.png' }, lead: { status: 'done', imageId: 'lead.png' }, broken: { status: 'failed', imageId: null } } },
        productionReview: { draft: {
          cast: 'A dancer', environments: 'Theatre', visualLanguage: 'Ink silhouettes', motionLanguage: 'Slow orbit',
          guideArtifactId: 'guide', lyricsMode: 'vocal', timingStatus: 'provisional', timingNotes: '',
          storyboard: [{ sceneId: 'shot', lyricCueIds: [], action: 'Dancer unfolds', staging: 'Wide theatre', camera: '', transition: 'Fade' }],
        } },
      });
    });
    answers.art = [{ verdict: 'revise', notes: 'The cast is too vague to draw twice.', changes: [{ field: 'cast', text: 'A paper dancer in a red scarf' }] }];
    const closer = { verdict: 'revise', notes: 'The chorus needs a closer shot.', changes: [{ sceneId: 'shot', text: 'Tighter on the scarf' }], fill: [{ sceneId: 'shot', camera: 'Slow push-in' }] };
    answers.storyboard = [closer, closer, { verdict: 'approve', notes: 'Clear.' }];
    answers.final = [{ verdict: 'revise', score: 6, notes: 'The ending drags.', issues: [{ atSec: 18, text: 'Static hold' }] }];

    await service.startAutonomousVideo({ prompt: 'p', tools: ['code:render'], authoring: { providerId: 'example', model: 'example-code' }, orchestrator: ORCHESTRATOR },
      { autoApproveAuthorized: true });
    await settled('failed');
    expect(runOf()).toMatchObject({ errorCode: 'ORCHESTRATOR_REVISION_FAILED', error: expect.stringContaining('planner offline') });
    expect(store.get('mv-auto').productionReview.approvals?.storyboard).toBeFalsy();
    expect(store.get('mv-auto').productionReview.feedback).toEqual([
      expect.objectContaining({ resolution: expect.stringContaining('ask again on Retry') }),
      expect.objectContaining({ text: 'Human request during failed planning' }),
    ]);
    const humanRequest = store.get('mv-auto').productionReview.feedback.at(-1);
    expect(humanRequest.resolvedAt).toBeUndefined();
    store.set('mv-auto', clone(actual.resolveProductionFeedback(store.get('mv-auto'), { feedbackId: humanRequest.id, resolution: 'Human reviewed it.' })));

    await service.resumeAutonomousVideo('mv-auto');
    await vi.waitFor(() => expect(runOf()?.output.renderJobId).toBe('render-1'));
    const project = store.get('mv-auto');
    expect(project.productionReview.draft).toMatchObject({ cast: 'A paper dancer in a red scarf', timingStatus: 'verified',
      storyboard: [{ camera: 'Slow push-in', action: 'Close on the scarf', lyricCueIds: ['c1', 'c2'] }] });
    // The orchestrator's change request was acted on and closed, so it no longer blocks approval.
    expect(project.productionReview.feedback.find((entry) => entry.text === 'Tighter on the scarf' && entry.resolution === 'Revised by the orchestrator.')).toMatchObject({ resolvedAt: expect.any(String) });
    expect(project.productionReview.feedback.find((entry) => entry.text === 'Human note during planning').resolvedAt).toBeUndefined();
    expect(project.lyricCues[1]).toMatchObject({ startSec: 4, endSec: 20, words: [{ w: 'neon', conf: 'interpolated' }, { w: 'home', endSec: 20 }] });
    expect(project.productionReview.approvals).toMatchObject({ art: { approvedBy: 'orchestrator', reviewer: { kind: 'orchestrator', providerId: 'orch' } },
      storyboard: { approvedBy: 'orchestrator' } });
    expect(project.productionReview.alignmentReview.reviewer).toMatchObject({ kind: 'orchestrator', runId: runOf().id });

    // The flagged second goes back as a change request on the film, the document is
    // re-authored with it open, and the film is rendered and watched again.
    doubles.renderVideo.mockResolvedValueOnce({ jobId: 'render-2' });
    doubles.activeRenderJobId.mockResolvedValue('render-2');
    await service.__testing.onRenderEvent({ projectId: 'mv-auto', jobId: 'render-1', status: 'completed' });
    await vi.waitFor(() => expect(runOf().output.renderJobId).toBe('render-2'));
    expect(doubles.generateDocument).toHaveBeenCalledTimes(2);
    expect(store.get('mv-auto').productionReview.feedback.at(-1)).toMatchObject({ stage: 'proof', target: 'final@0:18', text: 'Static hold',
      resolution: 'Re-authored by the orchestrator.', resolvedAt: expect.any(String) });
    await service.__testing.onRenderEvent({ projectId: 'mv-auto', jobId: 'render-2', status: 'completed' });
    await settled('completed');
    // The measured overlay text pass runs before each render of the film.
    expect(reviews()).toEqual(['lyrics:approve', 'style:approve', 'song:approve', 'art:revise', 'art:approve', 'alignment:approve', 'storyboard:revise', 'storyboard:approve', 'text:approve', 'final:revise', 'text:approve', 'final:approve']);
    expect(runOf().orchestration.reviews.at(-3)).toMatchObject({ issues: [{ atSec: 18, text: 'Static hold' }], notes: expect.stringContaining('Judged without frames') });
    expect(doubles.finalReviewFrames.mock.calls.map(([jobId]) => jobId)).toEqual(['render-1', 'render-2']);
    const artCalls = doubles.orchestrate.mock.calls.filter(([{ prompt }]) => prompt.includes('ART DIRECTION'));
    expect(artCalls[0][0].images).toEqual(['/gallery/lead.png', '/gallery/stage.png']);
    expect(runOf().orchestration.reviews.find((r) => r.checkpoint === 'art')).toMatchObject({ visual: true });
  });

  describe('final-video revision of footage', () => {
    const PRODUCTION = { id: 'mvpr-1', limits: { maxGenerations: 40, spendCapUsd: null }, usage: { generations: 10 } };
    beforeEach(() => {
      doubles.startAutoReview = stub('auto-review', async () => ({ run: { id: 'mvar-fix' } }));
      for (const name of ['stopAutoReview', 'cancelAutoReview', 'resumeAutoReview']) doubles[name] = stub(name, async () => ({}));
      service.__setAutonomousDepsForTests(doubles);
    });
    // Runs a footage film to its first final review, which flags 0:04 (and later 0:12).
    const reachFinalReview = async (production = PRODUCTION, beforeFinalReview = () => {}) => {
      doubles.analyzeSong.mockImplementation(async () => {
        Object.assign(store.get('mv-auto'), { scenes: [{ sceneId: 'a', startSec: 0, endSec: 10 }, { sceneId: 'b', startSec: 10, endSec: 20 }] });
      });
      answers.final = [
        { verdict: 'revise', notes: 'The opening stutters.', issues: [{ atSec: 4, text: 'Frozen frame' }] },
        { verdict: 'revise', notes: 'Still soft.', issues: [{ atSec: 12, text: 'Blurry' }] },
      ];
      await service.startAutonomousVideo({ prompt: 'p', tools: ['image:local'], limits: { maxReviewAttempts: 1 }, orchestrator: ORCHESTRATOR }, { autoApproveAuthorized: true });
      await vi.waitFor(() => expect(runOf()?.output.productionRunId).toBe('mvpr-1'));
      store.get('mv-auto').productionRuns = [production];
      await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'completed' } });
      // A finished render is the project's latest, as the render service records it.
      store.get('mv-auto').renderHistoryId = 'render-1';
      beforeFinalReview();
      await service.__testing.onRenderEvent({ projectId: 'mv-auto', jobId: 'render-1', status: 'completed' });
    };
    const rendersAgain = async () => {
      doubles.renderVideo.mockResolvedValueOnce({ jobId: 'render-2' });
      doubles.activeRenderJobId.mockResolvedValue('render-2');
    };

    it('sends flagged footage back through an auto-review it judges, within the generations production left, then stops at the limit', async () => {
      await reachFinalReview();
      await vi.waitFor(() => expect(runOf().output.finalAutoReviewId).toBe('mvar-fix'));
      expect(doubles.startAutoReview).toHaveBeenCalledWith('mv-auto', { startSec: 0, endSec: 10, limits: { maxAttempts: 2, maxGenerations: 30 },
        reviewer: { providerId: 'orch', model: 'judge' } });
      expect(runOf()).toMatchObject({ status: 'running', stages: { produce: { step: 'final-revision' } } });

      await rendersAgain();
      musicVideoEvents.emit('auto-review', { projectId: 'mv-auto', runId: 'mvar-fix', run: { id: 'mvar-fix', status: 'passed' } });
      await vi.waitFor(() => expect(runOf().output.renderJobId).toBe('render-2'));
      await service.__testing.onRenderEvent({ projectId: 'mv-auto', jobId: 'render-2', status: 'completed' });
      await settled('completed');
      expect(doubles.startAutoReview).toHaveBeenCalledOnce();
      expect(reviews().slice(-2)).toEqual(['final:revise', 'final:noted']);
      expect(runOf().orchestration.reviews.at(-1).notes).toMatch(/Revision limit reached/);
    });

    it('ignores a duplicate render completion while its footage revision is running', async () => {
      let staleProject;
      await reachFinalReview(PRODUCTION, () => { staleProject = clone(store.get('mv-auto')); });
      const completion = { projectId: 'mv-auto', jobId: 'render-1', status: 'completed' };
      await service.__testing.onRenderEvent(completion);
      const projects = await import('../projects/projects.js');
      const read = vi.spyOn(projects, 'getProject').mockResolvedValueOnce(staleProject);
      try {
        // A delivery that read before the revision must also lose the serialized write.
        await service.__testing.onRenderEvent(completion);
      } finally {
        read.mockRestore();
      }
      expect(runOf()).toMatchObject({ status: 'running', output: { renderJobId: 'render-1', finalAutoReviewId: 'mvar-fix' },
        stages: { produce: { step: 'final-revision' } } });

      await rendersAgain();
      await service.__testing.onAutoReviewEvent({ projectId: 'mv-auto', runId: 'mvar-fix', run: { status: 'passed' } });
      expect(runOf()).toMatchObject({ status: 'running', output: { renderJobId: 'render-2', finalAutoReviewId: null } });
      await service.__testing.onRenderEvent({ projectId: 'mv-auto', jobId: 'render-2', status: 'completed' });
      await settled('completed');
      expect(doubles.finalReviewFrames.mock.calls.map(([id]) => id)).toEqual(['render-1', 'render-2']);
    });

    it('ignores delayed render completion across the revision handoff and reviews an immediately finished rerender', async () => {
      await reachFinalReview();
      answers.final = [{ verdict: 'approve', notes: 'The revised film is ready.' }];
      const rerenderStarted = Promise.withResolvers();
      const finishRerender = Promise.withResolvers();
      doubles.activeRenderJobId.mockResolvedValue(null);
      doubles.renderVideo.mockImplementationOnce(async (projectId) => {
        rerenderStarted.resolve();
        await finishRerender.promise;
        store.get(projectId).renderHistoryId = 'render-2';
        return { jobId: 'render-2' };
      });

      const rerender = service.__testing.onAutoReviewEvent({ projectId: 'mv-auto', runId: 'mvar-fix', run: { status: 'passed' } });
      await rerenderStarted.promise;
      try {
        // The child has settled, and the next render has no saved id yet.
        expect(runOf().output).toMatchObject({ renderJobId: 'render-1', finalAutoReviewId: null });
        await service.__testing.onRenderEvent({ projectId: 'mv-auto', jobId: 'render-1', status: 'completed' });
        expect(runOf().status).toBe('running');
      } finally {
        finishRerender.resolve();
        await rerender;
      }
      await settled('completed');
      expect(runOf().output).toMatchObject({ renderJobId: 'render-2', finalReviewedJobId: 'render-2' });
      expect(doubles.finalReviewFrames.mock.calls.map(([id]) => id)).toEqual(['render-1', 'render-2']);
      expect(reviews().filter((entry) => entry.startsWith('final:'))).toEqual(['final:revise', 'final:approve']);
    });

    it.each(['failed', 'needs-human'])('parks when the child emits %s before its id is saved', async (status) => {
      doubles.startAutoReview.mockImplementationOnce(async (projectId) => {
        const child = { id: 'mvar-early', status, stopReason: 'The footage draft could not render' };
        store.get(projectId).autoReviews = [child];
        musicVideoEvents.emit('auto-review', { projectId, runId: child.id, run: child });
        return { run: { id: child.id, status: 'running' } };
      });
      await reachFinalReview();
      expect(runOf()).toMatchObject({ status: 'needs-human', errorCode: 'FINAL_REVISION_NEEDS_HUMAN',
        error: expect.stringContaining('The footage draft could not render'),
        output: { finalAutoReviewId: 'mvar-early', finalReviewedJobId: 'render-1' } });
      expect(reviews().at(-1)).toBe('final:revise');
      expect(doubles.renderVideo).toHaveBeenCalledOnce();
    });

    it('renders and reviews once when the terminal event overlaps the stored revision check', async () => {
      const child = { id: 'mvar-early', status: 'passed' };
      doubles.startAutoReview.mockImplementationOnce(async (projectId) => {
        store.get(projectId).autoReviews = [child];
        // This rerender finishes before its own id is saved and immediately needs final review.
        doubles.renderVideo.mockImplementationOnce(async () => {
          store.get(projectId).renderHistoryId = 'render-2';
          return { jobId: 'render-2' };
        });
        return { run: { id: child.id, status: 'running' } };
      });
      const projects = await import('../projects/projects.js');
      const read = projects.getProject;
      let event;
      const readSpy = vi.spyOn(projects, 'getProject').mockImplementation(async (projectId) => {
        const project = await read(projectId);
        if (!event && project.autonomousRun?.output.finalReviewedJobId === 'render-1') {
          event = service.__testing.onAutoReviewEvent({ projectId, runId: child.id, run: child });
        }
        return project;
      });
      try {
        await reachFinalReview();
        expect(event).toBeDefined();
        await event;
        await settled('completed');
        expect(runOf().output).toMatchObject({ finalAutoReviewId: null, finalReviewedJobId: 'render-2' });
        expect(doubles.renderVideo).toHaveBeenCalledTimes(2);
        expect(doubles.finalReviewFrames.mock.calls.map(([id]) => id)).toEqual(['render-1', 'render-2']);
      } finally {
        readSpy.mockRestore();
      }
    });

    it.each([
      ['a dollar budget is set', { ...PRODUCTION, limits: { maxGenerations: 40, spendCapUsd: 5 } }, /dollar budget/],
      ['production spent its generations', { ...PRODUCTION, usage: { generations: 40 } }, /spent its generations/],
    ])('keeps the film without a revision when %s', async (_, production, why) => {
      await reachFinalReview(production);
      await settled('completed');
      expect(doubles.startAutoReview).not.toHaveBeenCalled();
      expect(runOf().orchestration.reviews.at(-1)).toMatchObject({ checkpoint: 'final', verdict: 'noted', notes: expect.stringMatching(why) });
    });

    it('carries Stop, Resume and Cancel through to the revision, and re-renders when Resume finds it already ended', async () => {
      await reachFinalReview();
      await vi.waitFor(() => expect(runOf().output.finalAutoReviewId).toBe('mvar-fix'));
      await service.stopAutonomousVideo('mv-auto');
      expect(doubles.stopAutoReview).toHaveBeenCalledWith('mv-auto', 'mvar-fix');
      await service.resumeAutonomousVideo('mv-auto');
      expect(doubles.resumeAutoReview).toHaveBeenCalledWith('mv-auto', 'mvar-fix');
      expect(runOf()).toMatchObject({ status: 'running', stages: { produce: { step: 'final-revision' } } });

      // The revision ends while the run is stopped (its event is ignored); Resume renders the revised film.
      await service.stopAutonomousVideo('mv-auto');
      doubles.resumeAutoReview.mockRejectedValueOnce(Object.assign(new Error('This run is already canceled'), { code: 'AUTO_REVIEW_CLOSED' }));
      await rendersAgain();
      await service.resumeAutonomousVideo('mv-auto');
      expect(runOf()).toMatchObject({ status: 'running', output: { renderJobId: 'render-2', finalAutoReviewId: null } });

      await service.cancelAutonomousVideo('mv-auto');
      expect(doubles.cancelAutoReview).not.toHaveBeenCalled();
    });

    it('parks for a director when Resume cannot reach the revision for another reason', async () => {
      await reachFinalReview();
      await vi.waitFor(() => expect(runOf().output.finalAutoReviewId).toBe('mvar-fix'));
      await service.stopAutonomousVideo('mv-auto');
      doubles.resumeAutoReview.mockRejectedValueOnce(Object.assign(new Error('database unavailable'), { code: 'DB_DOWN' }));
      await service.resumeAutonomousVideo('mv-auto');
      expect(runOf()).toMatchObject({ status: 'needs-human', errorCode: 'DB_DOWN', error: expect.stringContaining('database unavailable'), output: { finalAutoReviewId: 'mvar-fix' } });
      expect(doubles.renderVideo).toHaveBeenCalledOnce();

      await service.cancelAutonomousVideo('mv-auto');
      expect(doubles.cancelAutoReview).toHaveBeenCalledWith('mv-auto', 'mvar-fix');
    });

    it('parks with the reason when the revision hands off to a human, and renders again once the director resumes', async () => {
      await reachFinalReview();
      await vi.waitFor(() => expect(runOf().output.finalAutoReviewId).toBe('mvar-fix'));
      await service.__testing.onAutoReviewEvent({ projectId: 'mv-auto', runId: 'mvar-fix',
        run: { id: 'mvar-fix', status: 'needs-human', stopReason: 'The clip for scene a cannot be generated automatically' } });
      expect(runOf()).toMatchObject({ status: 'needs-human', errorCode: 'FINAL_REVISION_NEEDS_HUMAN',
        error: expect.stringContaining('cannot be generated automatically'), output: { finalAutoReviewId: 'mvar-fix', renderJobId: 'render-1' } });

      // Resume before the director finished the revision keeps the run parked.
      const closed = () => Object.assign(new Error('This run is needs-human'), { code: 'AUTO_REVIEW_CLOSED' });
      Object.assign(store.get('mv-auto'), { autoReviews: [{ id: 'mvar-fix', status: 'needs-human', attempts: [{ n: 1, revisionId: 'rev-1' }] }],
        revisions: [{ id: 'rev-1', status: 'open' }] });
      doubles.resumeAutoReview.mockRejectedValueOnce(closed());
      await service.resumeAutonomousVideo('mv-auto');
      expect(runOf()).toMatchObject({ status: 'needs-human', errorCode: 'FINAL_REVISION_NEEDS_HUMAN',
        error: expect.stringContaining('Finish or cancel the open revision'), output: { finalAutoReviewId: 'mvar-fix' } });
      expect(doubles.renderVideo).toHaveBeenCalledOnce();

      store.get('mv-auto').revisions[0].status = 'complete';
      doubles.resumeAutoReview.mockRejectedValueOnce(closed());
      await rendersAgain();
      await service.resumeAutonomousVideo('mv-auto');
      expect(runOf()).toMatchObject({ status: 'running', output: { renderJobId: 'render-2', finalAutoReviewId: null } });
    });
  });
});
