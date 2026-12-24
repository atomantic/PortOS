import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BRIEF,
  calls,
  clone,
  doubles,
  musicVideoEvents,
  runOf,
  service,
  SONG_SOURCE,
  settled,
  store,
  stub,
} from './autonomousService.testFixtures.js';

describe('startAutonomousVideo', () => {
  it('creates an autonomous-mode project from the prompt alone and runs to the production hand-off', async () => {
    const { project, run } = await service.startAutonomousVideo({ prompt: 'a courier crosses a rainy city', tools: ['image:local', 'video:local'], models: { 'image:local': 'flux2-dev' } });
    expect(project.mode).toBe('autonomous');
    expect(project.automation).toMatchObject({ tools: ['image:local', 'video:local'], checkins: { castAndSets: 'auto' } });
    expect(run).toMatchObject({ status: 'running', stage: 'brief' });

    // Production is delegated, so the run stays "running" at the produce stage.
    await vi.waitFor(() => expect(calls).toContain('production'));
    expect(calls).toEqual(['createProject', 'brief', 'updateProject', 'lyrics', 'board', 'updateProject', 'suno', 'track', 'probe', 'attach', 'updateProject', 'analyze', 'production']);
    expect(runOf()).toMatchObject({ status: 'running', stage: 'produce' });
    expect(runOf().output).toMatchObject({ trackId: 'track-1', moodBoardId: 'board-1', productionRunId: 'mvpr-1', sunoSongIds: ['song-a', 'song-b'] });
    // The made song gets its own single cover design, ready in the publishing kit.
    expect(doubles.designCoverArt).toHaveBeenCalledWith('mv-auto', { providerId: null, model: null, onlyIfMissing: true });
    expect(doubles.startProduction).toHaveBeenCalledWith('mv-auto', expect.objectContaining({
      pool: [{ kind: 'image', mode: 'local', model: 'flux2-dev' }, { kind: 'video', mode: 'local' }],
      limits: { maxGenerations: 40, maxReviewAttempts: 3 },
    }));
    // The song title renames the project; the track carries the prompt/lyrics Suno was given.
    expect(store.get('mv-auto').name).toBe('Neon Rain');
    expect(doubles.attachAudio).toHaveBeenCalledWith('track-1', 'music-song-a.mp3', expect.objectContaining({ source: 'suno', durationSec: 187, sunoSongId: 'song-a' }));
  });

  it('reuses the imported Suno audio and saved cut if activating the excerpt fails', async () => {
    const cut = { filename: 'excerpt.m4a', window: { startSec: 15, endSec: 55 } };
    doubles.trimSunoMaster = vi.fn(async () => cut);
    doubles.attachAudio.mockImplementationOnce(async () => ({})).mockRejectedValueOnce(new Error('Track write interrupted'));
    service.__setAutonomousDepsForTests(doubles);
    await service.startAutonomousVideo({ prompt: 'short film', targetDurationSec: 40 });
    await settled('failed');
    expect(runOf()).toMatchObject({ stage: 'song', output: { sunoCut: cut, sunoTrackId: 'track-1' } });
    expect(doubles.analyzeSong).not.toHaveBeenCalled();

    await service.resumeAutonomousVideo('mv-auto');
    await vi.waitFor(() => expect(calls).toContain('production'));
    expect(doubles.generateSunoSong).toHaveBeenCalledOnce();
    expect(doubles.trimSunoMaster).toHaveBeenCalledOnce();
    expect(doubles.createTrack).toHaveBeenCalledOnce();
    expect(doubles.attachAudio).toHaveBeenLastCalledWith('track-1', cut.filename, expect.objectContaining({ durationSec: 40 }));
    expect(doubles.writeLyrics).toHaveBeenCalledWith(expect.objectContaining({ targetSeconds: 40, request: 'short film' }));
  });

  it('transcribes the song to MIDI after analysis when the brief asks', async () => {
    doubles.transcribeMidi = stub('midi', async (project) => {
      store.get(project.id).midiTranscription = { filename: 'song-midi.mid', model: 'medium' };
      return { type: 'complete', filename: 'song-midi.mid', midiTranscription: { filename: 'song-midi.mid' } };
    });
    service.__setAutonomousDepsForTests(doubles);
    await service.startAutonomousVideo({ prompt: 'a courier crosses a rainy city', transcribeMidi: true });
    await vi.waitFor(() => expect(calls).toContain('production'));
    expect(calls.slice(calls.indexOf('analyze'))).toEqual(['analyze', 'midi', 'production']);
    expect(runOf().brief.transcribeMidi).toBe(true);
  });

  it('carries on from the beat analysis when the MIDI runtime is missing', async () => {
    doubles.transcribeMidi = stub('midi', async () => { throw new Error('MuScriptor runtime not found'); });
    service.__setAutonomousDepsForTests(doubles);
    await service.startAutonomousVideo({ prompt: 'a courier crosses a rainy city', transcribeMidi: true });
    await vi.waitFor(() => expect(calls).toContain('production'));
    expect(runOf().status).toBe('running');
  });

  it('skips the MIDI step when the brief does not ask for it', async () => {
    doubles.transcribeMidi = stub('midi', async () => ({ type: 'complete' }));
    service.__setAutonomousDepsForTests(doubles);
    await service.startAutonomousVideo({ prompt: 'a courier crosses a rainy city' });
    await vi.waitFor(() => expect(calls).toContain('production'));
    expect(doubles.transcribeMidi).not.toHaveBeenCalled();
  });

  it('names the imported Suno song on its track only after a backup cut is released (#9982)', async () => {
    const { acquireBackupSnapshotCut } = await import('../../../lib/backupSnapshotBoundary.js');
    const release = await acquireBackupSnapshotCut();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await service.startAutonomousVideo({ prompt: 'a courier crosses a rainy city' });
      await vi.waitFor(() => expect(calls).toContain('probe'));
      await vi.advanceTimersByTimeAsync(100);
      expect(doubles.attachAudio).not.toHaveBeenCalled();
      release();
      await vi.waitFor(() => expect(doubles.attachAudio).toHaveBeenCalledOnce());
    } finally {
      release();
      vi.useRealTimers();
    }
  });

  it('resolves the direction LLM once per text stage: brief and lyrics run on the resolved TUI route, effort included, and the route is recorded (#9545)', async () => {
    const route = { providerId: 'claude-tui', model: 'opus', effort: 'high', transport: 'tui', source: 'tui-preferred' };
    doubles.resolveLlm.mockResolvedValue({ provider: { id: 'claude-tui' }, selectedModel: 'opus', route });
    const { project } = await service.startAutonomousVideo({ prompt: 'p', providerId: 'cloud', model: 'big', effort: 'low' });
    expect(project.automation.llm).toEqual({ providerId: 'cloud', model: 'big', effort: 'low' });
    await vi.waitFor(() => expect(calls).toContain('production'));

    // The run's pin is what gets resolved, per stage; what the resolver returns is what runs.
    const runPins = { llm: { providerId: 'cloud', model: 'big', effort: 'low' }, llmStages: null };
    expect(doubles.resolveLlm).toHaveBeenCalledWith({ stage: 'brief', automation: runPins });
    expect(doubles.resolveLlm).toHaveBeenCalledWith({ stage: 'lyrics', automation: runPins });
    expect(doubles.draftCreativeBrief).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'claude-tui', model: 'opus', effort: 'high' }));
    expect(doubles.writeLyrics).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'claude-tui', model: 'opus', effort: 'high' }));
    expect(runOf().output).toMatchObject({ briefRoute: route, lyricsRoute: route });
  });

  it('drafts lyrics on the lyrics stage\'s model, then reviews and revises them on the review stage\'s model, and the checkpoint shows the revision', async () => {
    const llmStages = { lyrics: { providerId: 'local-llm', model: 'small' }, lyricsReview: { providerId: 'cloud', model: 'big', effort: 'high' } };
    const routeOf = (pin, source) => ({ providerId: pin.providerId, model: pin.model, effort: pin.effort || null, transport: 'api', source });
    // A resolver double honoring the stage pin, like llmRoute.js does.
    doubles.resolveLlm.mockImplementation(async ({ stage, automation }) => {
      const pin = automation.llmStages?.[stage];
      return pin ? { provider: { id: pin.providerId }, selectedModel: pin.model, route: routeOf(pin, 'stage') } : { provider: null, route: null };
    });
    doubles.reviewLyrics = stub('review', async () => ({ lyrics: '[verse]\nrain against the glass', notes: 'Tightened the verse.' }));
    service.__setAutonomousDepsForTests(doubles);
    const steps = [];
    const onEvent = ({ run }) => { if (run.stages.lyrics.step) steps.push(run.stages.lyrics.step); };
    musicVideoEvents.on('autonomous', onEvent);
    try {
      const { project } = await service.startAutonomousVideo({ prompt: 'p', llmStages, checkpoints: ['lyrics'] });
      // The stage pins also reach the project's brief for the stages production runs later.
      expect(project.automation.llmStages).toEqual({ lyrics: { ...llmStages.lyrics, effort: null }, lyricsReview: llmStages.lyricsReview });
      await settled('awaiting-approval');
    } finally {
      musicVideoEvents.off('autonomous', onEvent);
    }
    expect(calls).toEqual(['createProject', 'brief', 'updateProject', 'lyrics', 'review']);
    expect(doubles.writeLyrics).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'local-llm', model: 'small', request: 'p' }));
    expect(doubles.reviewLyrics).toHaveBeenCalledWith(expect.objectContaining({
      lyrics: '[verse]\nrain on glass', description: BRIEF.musicalDescription, request: 'p', providerId: 'cloud', model: 'big', effort: 'high',
    }));
    expect(steps).toEqual(expect.arrayContaining(['draft', 'review']));
    // The checkpoint parks on the revision, keeping the draft and the critique beside it.
    expect(runOf()).toMatchObject({ awaiting: 'lyrics', stages: { lyrics: { status: 'done', step: null } } });
    expect(runOf().output).toMatchObject({
      lyricsDraft: '[verse]\nrain on glass', lyrics: '[verse]\nrain against the glass', lyricsReviewNotes: 'Tightened the verse.',
      lyricsRoute: routeOf(llmStages.lyrics, 'stage'), lyricsReviewRoute: routeOf(llmStages.lyricsReview, 'stage'),
    });
    // Each stage's route is kept on the project brief too.
    expect(store.get('mv-auto').automation.routes).toMatchObject({ lyrics: { providerId: 'local-llm' }, lyricsReview: { providerId: 'cloud' } });

    // Approving sends the revised lyrics to Suno.
    await service.resumeAutonomousVideo('mv-auto');
    await vi.waitFor(() => expect(calls).toContain('production'));
    expect(doubles.generateSunoSong.mock.calls[0][0].lyrics).toBe('[verse]\nrain against the glass');
  });

  it('skips the lyric review unless the brief asks for it, and reviews on the direction LLM when only the toggle is set', async () => {
    doubles.reviewLyrics = stub('review', async () => ({ lyrics: '[verse]\nrevised', notes: '' }));
    service.__setAutonomousDepsForTests(doubles);
    await service.startAutonomousVideo({ prompt: 'p', providerId: 'cloud', model: 'big' });
    await vi.waitFor(() => expect(calls).toContain('production'));
    expect(calls).not.toContain('review');
    expect(runOf().output).not.toHaveProperty('lyricsDraft');
    expect(runOf().output.lyrics).toBe('[verse]\nrain on glass');

    await service.__testing.settleBackground();
    store.clear();
    calls.length = 0;
    await service.startAutonomousVideo({ prompt: 'p', providerId: 'cloud', model: 'big', lyricsReview: true });
    await vi.waitFor(() => expect(calls).toContain('production'));
    // No registry route resolves here, so both passes run on the run's own direction pin.
    expect(doubles.reviewLyrics).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'cloud', model: 'big' }));
    expect(runOf().output).toMatchObject({ lyricsDraft: '[verse]\nrain on glass', lyrics: '[verse]\nrevised', lyricsReviewNotes: '' });
  });

  it('retries only the review when the review fails after the draft was stored', async () => {
    doubles.reviewLyrics = vi.fn()
      .mockRejectedValueOnce(new Error('review provider down'))
      .mockResolvedValueOnce({ lyrics: '[verse]\nrevised', notes: 'ok' });
    service.__setAutonomousDepsForTests(doubles);
    await service.startAutonomousVideo({ prompt: 'p', lyricsReview: true });
    await settled('failed');
    expect(runOf().output.lyricsDraft).toBe('[verse]\nrain on glass');
    await service.resumeAutonomousVideo('mv-auto');
    await vi.waitFor(() => expect(calls).toContain('production'));
    expect(doubles.writeLyrics).toHaveBeenCalledTimes(1);
    expect(runOf().output.lyrics).toBe('[verse]\nrevised');
  });

  it('falls back to the run\'s own pin when the provider registry cannot be read', async () => {
    doubles.resolveLlm.mockRejectedValue(new Error('registry down'));
    await service.startAutonomousVideo({ prompt: 'p', providerId: 'cloud', model: 'big' });
    await vi.waitFor(() => expect(calls).toContain('production'));
    expect(doubles.draftCreativeBrief).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'cloud', model: 'big' }));
    expect(runOf().output.briefRoute).toBeUndefined();
  });

  it('threads the authoring effort into code generation for a code-only brief', async () => {
    await service.startAutonomousVideo({ prompt: 'p', tools: ['code:render'], authoring: { providerId: 'prov', model: 'm', effort: 'medium' } });
    await vi.waitFor(() => expect(calls).toContain('render'));
    expect(doubles.generateDocument).toHaveBeenCalledWith('mv-auto', { providerId: 'prov', model: 'm', effort: 'medium' });
  });

  it('sends the Cast & Sets check-in to review only when the cast checkpoint is chosen', async () => {
    const { project } = await service.startAutonomousVideo({ prompt: 'p', checkpoints: ['cast'] });
    expect(project.automation.checkins.castAndSets).toBe('review');
    await vi.waitFor(() => expect(calls).toContain('production')); // let the background run finish before the next test resets the doubles
  });

  it('reuses an existing mood board instead of generating one', async () => {
    await service.startAutonomousVideo({ prompt: 'p', moodBoardId: 'board-existing' });
    await vi.waitFor(() => expect(calls).toContain('production'));
    expect(calls).not.toContain('board');
    expect(runOf().output.moodBoardId).toBe('board-existing');
    expect(doubles.updateProject).toHaveBeenCalledWith('mv-auto', expect.objectContaining({ visualSpec: { moodBoardId: 'board-existing' } }));
  });

  // Uniquely catches a character style chosen at start not reaching the project or the brief.
  it('casts a chosen character style on the new project and writes the brief around that lead', async () => {
    await service.startAutonomousVideo({ prompt: 'p', guidance: 'Keep it short', characterStyleId: 'claudia-slopcore' });
    await vi.waitFor(() => expect(calls).toContain('production'));
    expect(doubles.createProject).toHaveBeenCalledWith(expect.objectContaining({ concept: { prompt: 'p', characterStyleId: 'claudia-slopcore' } }));
    const { guidance } = doubles.draftCreativeBrief.mock.calls[0][0];
    expect(guidance).toMatch(/^Keep it short\n\nThe video stars Claudia \(Claudia slopcore character style\)/);
  });

  it('rejects a blank prompt', async () => {
    await expect(service.startAutonomousVideo({ prompt: '   ' })).rejects.toMatchObject({ status: 400 });
    expect(calls).toEqual([]);
  });
});

describe('starting on an existing project\'s song (fromProjectId)', () => {
  beforeEach(() => {
    store.set('mv-src', clone(SONG_SOURCE));
    doubles.getTrack = vi.fn(async () => ({ id: 'track-src', title: 'Example Song', prompt: 'track style', lyrics: 'rain on glass' }));
    service.__setAutonomousDepsForTests(doubles);
  });

  it.each([{ endSec: 20, blocked: false }, { endSec: 21, blocked: true }])(
    'compiles the code-first board with the direction model (blocked: $blocked)', async ({ endSec, blocked }) => {
      const { prepareProductionReview } = await import('../production/productionReviewService.js');
      const runner = await import('../../promptRunner.js');
      const llm = { providerId: 'fixture-direction', model: 'fixture-model' };
      const provider = { id: llm.providerId, type: 'api', enabled: true };
      const resolve = vi.spyOn(runner, 'resolveProviderAndModel').mockResolvedValue({ provider, selectedModel: llm.model });
      const generate = vi.spyOn(runner, 'runPromptThroughProvider').mockResolvedValue({
        text: JSON.stringify({ shots: [{ index: 1, focalSubject: 'Paper skyline', mode: 'cutaway', route: 'code-2d',
          medium: 'procedural', mediumRationale: 'Animate the section motif.' }] }),
      });
      const policy = { strategy: 'code-first', maxGeneratedVideoPercent: 20 };
      store.set('mv-src', { ...clone(SONG_SOURCE), mediaMode: 'code-images-video', productionPolicy: policy });
      prepareProductionReview.mockImplementationOnce(async (id) => {
        Object.assign(store.get(id), {
          scenes: [
            { sceneId: 'opening', startSec: 0, endSec: 10, prompt: 'Keep this authored prompt' },
            { sceneId: 'ending', startSec: 10, endSec },
          ],
          treatment: { revision: 1, shotDirections: [
            { sceneId: 'opening', medium: 'procedural', mediumRationale: 'Open in code.', mediumPinned: true },
          ] },
        });
      });
      try {
        const { project } = await service.startAutonomousVideo({ prompt: 'Animate the song', fromProjectId: 'mv-src',
          mediaMode: 'code-images-video', checkpoints: [], llm });
        expect(project.productionPolicy).toEqual(policy);
        await service.__testing.settleBackground();
        if (blocked) {
          expect(runOf()).toMatchObject({ status: 'needs-human', errorCode: 'MEDIUM_PLAN_UNRESOLVED', error: expect.stringContaining('valid final-edit interval') });
          expect(runOf().output.mediumPlanCompile.blockers).toEqual([
            { sceneId: 'ending', blocking: true, message: expect.stringContaining('valid final-edit interval') },
          ]);
          expect(doubles.startProduction).not.toHaveBeenCalled();
          expect(store.get('mv-auto').treatment.appliedRevision).toBeNull();
          await service.resumeAutonomousVideo('mv-auto');
          await service.__testing.settleBackground();
          expect(runOf().status).toBe('needs-human');
        } else {
          expect(runOf().output.productionRunId).toBe('mvpr-1');
          expect(store.get('mv-auto')).toMatchObject({
            treatment: { revision: 2, appliedRevision: 2, shotDirections: [
              { sceneId: 'opening', medium: 'procedural', mediumPinned: true, mediumRationale: 'Open in code.' },
              { sceneId: 'ending', medium: 'procedural', mediumRationale: 'Animate the section motif.' },
            ] },
            scenes: [{ prompt: 'Keep this authored prompt' }, { sceneId: 'ending' }],
          });
        }
        expect(prepareProductionReview).toHaveBeenCalledWith('mv-auto', { seedMediumPlan: false });
        expect(generate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ provider, model: llm.model, source: 'music-video-treatment' }));
        expect(runOf().output.mediumPlanCompile).toMatchObject({ revision: 2, source: 'ai', ...llm });
      } finally {
        generate.mockRestore();
        resolve.mockRestore();
      }
    },
  );

  // Uniquely catches a reused footage song turning code-first when the request names the footage mode itself.
  it('keeps the source song\'s production policy when the request names a footage media mode, but not a code-only one', async () => {
    const { project } = await service.startAutonomousVideo({ prompt: 'p', fromProjectId: 'mv-src', mediaMode: 'code-images-video' });
    expect(project.productionPolicy).toMatchObject({ strategy: 'legacy', maxGeneratedVideoPercent: 100 });
    store.delete('mv-auto');
    const { project: codeOnly } = await service.startAutonomousVideo({ prompt: 'p', fromProjectId: 'mv-src', mediaMode: 'code-only' });
    expect(codeOnly.productionPolicy).toMatchObject({ strategy: 'code-first', maxGeneratedVideoPercent: 0 });
  });

  // Uniquely catches the install's video pin (fal, say) planning lip-sync shots the run's own video tool cannot render.
  it('sets the project\'s video settings from the run\'s own video tool', async () => {
    doubles.localVideoTakesSongAudio.mockResolvedValue(true);
    const { project } = await service.startAutonomousVideo({ prompt: 'p', fromProjectId: 'mv-src', tools: ['image:local', 'video:local'], models: { 'video:local': 'example-ltx' } });
    expect(project.videoSettings).toEqual({ backend: 'local', modelId: 'example-ltx', generationMode: 'suppliedAudio' });
    expect(doubles.localVideoTakesSongAudio).toHaveBeenCalledWith('example-ltx');
    store.delete('mv-auto');
    const { project: stills } = await service.startAutonomousVideo({ prompt: 'p', fromProjectId: 'mv-src', tools: ['image:local'] });
    expect(stills.videoSettings).toEqual({ backend: 'local', generationMode: 'image' });
  });

  // Uniquely catches a reused song re-running lyrics/Suno/analysis or the new project inheriting the source's look.
  it('copies only the song, writes no lyrics, makes no song, skips analysis, and leaves the source untouched', async () => {
    const { project, run } = await service.startAutonomousVideo({ prompt: 'skatepark at golden hour', fromProjectId: 'mv-src', checkpoints: ['lyrics', 'song', 'style'] });
    expect(project).toMatchObject({ name: 'Example Song (Auto)', trackId: 'track-src', status: 'analyzed',
      audioAnalysis: SONG_SOURCE.audioAnalysis, lyricCues: SONG_SOURCE.lyricCues, vocalStemFilename: 'vocals.wav', lyricAlignSource: 'vocal-stem' });
    expect(project.concept).toEqual({ prompt: 'skatepark at golden hour', songStyle: 'post-punk, driving drums, -metal' });
    // The source has no policy of its own, so it is a legacy footage project, and so is the copy.
    expect(project).toMatchObject({ mediaMode: 'code-images-video', productionPolicy: { strategy: 'legacy', maxGeneratedVideoPercent: 100 } });
    for (const key of ['visualSpec', 'castAndSets', 'treatment', 'filmLook']) expect(project[key]).toBeUndefined();
    expect(project.scenes).toBeUndefined();
    expect(run.brief).toMatchObject({ checkpoints: ['style'], instrumental: false, songFrom: { projectId: 'mv-src', title: 'Example Song' } });
    expect(run.output).toMatchObject({ trackId: 'track-src', lyrics: 'rain on glass', songSource: 'reused' });

    await settled('awaiting-approval');
    await service.resumeAutonomousVideo('mv-auto');
    await vi.waitFor(() => expect(calls).toContain('production'));
    expect(calls).toEqual(['createProject', 'brief', 'board', 'updateProject', 'production']);
    expect(doubles.draftCreativeBrief).toHaveBeenCalledWith(expect.objectContaining({
      song: { title: 'Example Song', style: 'post-punk, driving drums, -metal', lyrics: 'rain on glass' },
    }));
    // The brief designs the video; the song keeps its own title and style.
    expect(runOf().output).toMatchObject({ title: 'Example Song', sunoStyle: 'post-punk, driving drums, -metal' });
    expect(runOf().stages).toMatchObject({ lyrics: { status: 'done' }, song: { status: 'done' }, analyze: { status: 'done' } });
    expect(store.get('mv-auto').name).toBe('Example Song (Auto)');
    expect(store.get('mv-src')).toEqual(SONG_SOURCE);
    await expect(service.resumeAutonomousVideo('mv-auto', { retakeSong: true })).rejects.toMatchObject({ status: 409 });
  });

  it('treats a reused track whose lyrics are only Suno section tags or start with [Instrumental] as instrumental', async () => {
    store.set('mv-src', { ...clone(SONG_SOURCE), lyricCues: [] });
    doubles.getTrack.mockResolvedValueOnce({
      id: 'track-src',
      title: 'Dusty Pulse',
      prompt: 'analog lo-fi',
      lyrics: '[Instrumental]\n\n[Intro - soft sequenced analog arpeggio pulse, dusty lo-fi]\n[Outro - tape fade]',
    });
    const { run } = await service.startAutonomousVideo({ prompt: 'p', fromProjectId: 'mv-src' });
    expect(run.brief.instrumental).toBe(true);
    expect(run.output.lyrics).toBe('');

    store.delete('mv-auto');
    doubles.getTrack.mockResolvedValueOnce({
      id: 'track-src',
      title: 'Section Tags Only',
      prompt: 'ambient',
      lyrics: '[Intro - warm pad]\n[Bridge - synth swell]\n[Outro]',
    });
    const { run: tagsOnly } = await service.startAutonomousVideo({ prompt: 'p', fromProjectId: 'mv-src' });
    expect(tagsOnly.brief.instrumental).toBe(true);
    expect(tagsOnly.output.lyrics).toBe('');

    store.delete('mv-auto');
    const vocalLyrics = '[Instrumental]\n\n[Verse 1]\nWalking down the rain-slicked street';
    doubles.getTrack.mockResolvedValueOnce({
      id: 'track-src',
      title: 'Vocal With Instrumental Intro',
      prompt: 'indie rock',
      lyrics: vocalLyrics,
    });
    const { run: vocal } = await service.startAutonomousVideo({ prompt: 'p', fromProjectId: 'mv-src' });
    expect(vocal.brief.instrumental).toBe(false);
    expect(vocal.output.lyrics).toBe(vocalLyrics);
  });

  it('refuses a missing source or one with no song before creating anything', async () => {
    await expect(service.startAutonomousVideo({ prompt: 'p', fromProjectId: 'mv-missing' })).rejects.toMatchObject({ status: 404 });
    store.set('mv-src', { ...clone(SONG_SOURCE), trackId: null });
    await expect(service.startAutonomousVideo({ prompt: 'p', fromProjectId: 'mv-src' })).rejects.toMatchObject({ status: 409, code: 'NO_SONG' });
    expect(calls).toEqual([]);
  });
});

describe('song sub-step', () => {
  it('records the Suno sub-step on the run, pushes it over the autonomous event, and clears it when the stage settles', async () => {
    const pushed = [];
    const onEvent = (event) => pushed.push(event.run.stages.song.step);
    musicVideoEvents.on('autonomous', onEvent);
    try {
      doubles.generateSunoSong.mockImplementationOnce(async (_fields, opts) => {
        await opts.onSubmitted(['song-a', 'song-b']);
        opts.onProgress('exporting');
        await vi.waitFor(() => expect(runOf().stages.song.step).toBe('exporting'));
        return { songId: 'song-a', songIds: ['song-a', 'song-b'], filename: 'music-song-a.mp3' };
      });
      await service.startAutonomousVideo({ prompt: 'p' });
      await vi.waitFor(() => expect(calls).toContain('production'));
    } finally {
      musicVideoEvents.off('autonomous', onEvent);
    }
    expect(pushed).toContain('exporting');
    expect(runOf().stages.song).toMatchObject({ status: 'done', step: null });
  });
});

describe('failure and retry', () => {
  it('parks needs-human on a signed-out Suno, then retries that stage with the same inputs', async () => {
    doubles.generateSunoSong.mockImplementationOnce(async () => {
      throw Object.assign(new Error('Sign in to Suno'), { code: 'PUBLISH_LOGIN_REQUIRED' });
    });
    await service.startAutonomousVideo({ prompt: 'p' });
    await settled('needs-human');
    expect(runOf()).toMatchObject({ stage: 'song', errorCode: 'PUBLISH_LOGIN_REQUIRED' });
    expect(runOf().stages.song.status).toBe('failed');
    // The earlier stages' output survived: nothing is re-drafted on retry.
    const briefCalls = calls.filter((c) => c === 'brief').length;

    await service.resumeAutonomousVideo('mv-auto');
    await vi.waitFor(() => expect(calls).toContain('production'));
    expect(calls.filter((c) => c === 'brief').length).toBe(briefCalls);
    expect(runOf().stages.song.status).toBe('done');
  });

  it('keeps the submitted Suno songs when the download fails, so a retry reuses them', async () => {
    doubles.generateSunoSong.mockImplementationOnce(async (_f, opts) => {
      await opts.onSubmitted(['song-a', 'song-b']);
      throw new Error('did not finish rendering');
    });
    await service.startAutonomousVideo({ prompt: 'p' });
    await settled('failed');
    expect(runOf().output.sunoSongIds).toEqual(['song-a', 'song-b']);

    await service.resumeAutonomousVideo('mv-auto');
    await vi.waitFor(() => expect(calls).toContain('production'));
    expect(doubles.generateSunoSong).toHaveBeenLastCalledWith(expect.any(Object), expect.objectContaining({ songIds: ['song-a', 'song-b'] }));
  });

  it('refuses to resume a finished run and to start a second advance of a live one', async () => {
    await service.startAutonomousVideo({ prompt: 'p' });
    await vi.waitFor(() => expect(runOf()?.output.productionRunId).toBe('mvpr-1'));
    await expect(service.resumeAutonomousVideo('mv-auto')).rejects.toMatchObject({ code: 'ALREADY_RUNNING' });
    await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'completed' } });
    await service.__testing.onRenderEvent({ projectId: 'mv-auto', jobId: 'render-1', status: 'completed' });
    await expect(service.resumeAutonomousVideo('mv-auto')).rejects.toMatchObject({ code: 'NOT_RESUMABLE' });
  });
});

describe('local song source (#9473)', () => {
  it('runs end to end with Suno never touched: the track exists first, the render lands on it, then analysis', async () => {
    doubles.generateSunoSong.mockRejectedValue(new Error('Suno must not be used'));
    await service.startAutonomousVideo({ prompt: 'p', songSource: 'local', instrumental: false });
    await vi.waitFor(() => expect(calls).toContain('production'));
    expect(calls).toEqual(['createProject', 'brief', 'updateProject', 'lyrics', 'board', 'updateProject', 'track', 'local', 'updateProject', 'analyze', 'production']);
    expect(doubles.generateLocalSong).toHaveBeenCalledWith(expect.objectContaining({
      trackId: 'track-1', title: 'Neon Rain', lyrics: '[verse]\nrain on glass', instrumental: false,
      prompt: 'Synthwave with a melancholic arc\n\nsynthwave, dreamy, 100 bpm',
    }));
    expect(runOf().output).toMatchObject({ trackId: 'track-1', localTrackId: 'track-1', localSongJobId: 'job-local', songSource: 'local' });
    expect(store.get('mv-auto').trackId).toBe('track-1');
  });

  it('retries a failed render on the same track and job instead of creating a second track', async () => {
    doubles.generateLocalSong.mockImplementationOnce(async ({ onSubmitted }) => {
      await onSubmitted('job-local');
      throw new Error('out of memory');
    });
    await service.startAutonomousVideo({ prompt: 'p', songSource: 'local' });
    await settled('failed');
    await service.resumeAutonomousVideo('mv-auto');
    await vi.waitFor(() => expect(calls).toContain('production'));
    expect(calls.filter((c) => c === 'track')).toHaveLength(1);
    expect(doubles.generateLocalSong).toHaveBeenLastCalledWith(expect.objectContaining({ trackId: 'track-1', jobId: 'job-local' }));
  });

  it('falls back to the local engine when the brief opts in and Suno cannot take the request', async () => {
    doubles.generateSunoSong.mockImplementationOnce(async () => {
      throw Object.assign(new Error('Sign in to Suno'), { code: 'PUBLISH_LOGIN_REQUIRED' });
    });
    await service.startAutonomousVideo({ prompt: 'p', localFallback: true });
    await vi.waitFor(() => expect(calls).toContain('production'));
    expect(calls).toContain('local');
    expect(runOf().output).toMatchObject({ songSource: 'local', songFallbackReason: 'Sign in to Suno', trackId: 'track-1' });
  });

  it('does not fall back without the opt-in, nor after Suno already took credits for the request', async () => {
    doubles.generateSunoSong.mockImplementationOnce(async () => {
      throw Object.assign(new Error('Sign in to Suno'), { code: 'PUBLISH_LOGIN_REQUIRED' });
    });
    await service.startAutonomousVideo({ prompt: 'p' });
    await settled('needs-human');
    expect(calls).not.toContain('local');
  });

  it('keeps the Suno songs when the download fails even with the fallback on', async () => {
    doubles.generateSunoSong.mockImplementationOnce(async (_f, opts) => {
      await opts.onSubmitted(['song-a']);
      throw new Error('did not finish rendering');
    });
    await service.startAutonomousVideo({ prompt: 'p', localFallback: true });
    await settled('failed');
    expect(calls).not.toContain('local');
    expect(runOf().output.sunoSongIds).toEqual(['song-a']);
  });

  it.each(['stopAutonomousVideo', 'cancelAutonomousVideo'])('aborts a Suno export through %s and preserves its submitted ids without attaching audio', async (action) => {
    let signal;
    let ended = false;
    doubles.generateSunoSong.mockImplementationOnce(async (_fields, opts) => {
      signal = opts.signal;
      await opts.onSubmitted(['song-a', 'song-b']);
      try {
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
      } finally { ended = true; }
    });
    await service.startAutonomousVideo({ prompt: 'p', localFallback: true });
    await vi.waitFor(() => expect(runOf()?.output.sunoSongIds).toEqual(['song-a', 'song-b']));
    await service[action]('mv-auto');
    await vi.waitFor(() => expect(ended).toBe(true));
    expect(signal.aborted).toBe(true);
    expect(runOf()).toMatchObject({ status: action === 'stopAutonomousVideo' ? 'stopped' : 'canceled', output: { sunoSongIds: ['song-a', 'song-b'] } });
    expect(doubles.createTrack).not.toHaveBeenCalled();
    expect(doubles.generateLocalSong).not.toHaveBeenCalled();
  });

  it.each([false, true])('settles a stopped Suno attempt before resuming, honoring a later Cancel (%s)', async (cancelWhileWaiting) => {
    let rejectPending;
    doubles.generateSunoSong.mockImplementationOnce(async (_fields, opts) => {
      await opts.onSubmitted(['song-a', 'song-b']);
      return new Promise((_, reject) => { rejectPending = reject; });
    });
    await service.startAutonomousVideo({ prompt: 'example' });
    await vi.waitFor(() => expect(rejectPending).toBeTypeOf('function'));
    await service.stopAutonomousVideo('mv-auto');
    const resumed = service.resumeAutonomousVideo('mv-auto');
    const result = cancelWhileWaiting
      ? expect(resumed).rejects.toMatchObject({ code: 'NOT_RESUMABLE' })
      : expect(resumed).resolves.toMatchObject({ run: { status: 'running' } });
    if (cancelWhileWaiting) await service.cancelAutonomousVideo('mv-auto');
    expect(doubles.generateSunoSong).toHaveBeenCalledTimes(1);
    rejectPending(new Error('Export cancelled by earlier Stop'));
    await result;
    if (cancelWhileWaiting) {
      expect(runOf().status).toBe('canceled');
      expect(doubles.generateSunoSong).toHaveBeenCalledTimes(1);
    } else {
      await vi.waitFor(() => expect(calls).toContain('production'));
      expect(doubles.generateSunoSong).toHaveBeenCalledTimes(2);
      expect(doubles.generateSunoSong).toHaveBeenLastCalledWith(expect.any(Object), expect.objectContaining({ songIds: ['song-a', 'song-b'] }));
      expect(runOf()).toMatchObject({ status: 'running', error: null });
    }
  });

  it('cancels the queued render on stop and leaves the run stopped, not failed', async () => {
    let release;
    doubles.generateLocalSong.mockImplementationOnce(async ({ onSubmitted }) => {
      await onSubmitted('job-local');
      await new Promise((resolve) => { release = resolve; });
      throw new Error('The local song was canceled');
    });
    await service.startAutonomousVideo({ prompt: 'p', songSource: 'local' });
    await vi.waitFor(() => expect(runOf()?.output.localSongJobId).toBe('job-local'));
    await service.stopAutonomousVideo('mv-auto');
    expect(doubles.cancelLocalSong).toHaveBeenCalledWith('job-local');
    release();
    await new Promise((resolve) => setTimeout(resolve, 20)); // the aborted stage settles in the background
    expect(runOf()).toMatchObject({ status: 'stopped', stage: 'song' });
    expect(runOf().stages.song.status).toBe('running');
  });

  it('cancels a render queued after the run was already stopped, so no orphan job keeps the GPU busy', async () => {
    let queued;
    doubles.generateLocalSong.mockImplementationOnce(async ({ onSubmitted }) => {
      await new Promise((resolve) => { queued = resolve; }); // engine pick / enqueue still in flight
      await onSubmitted('job-late');
      return { filename: 'song.wav' };
    });
    await service.startAutonomousVideo({ prompt: 'p', songSource: 'local' });
    await vi.waitFor(() => expect(queued).toBeTypeOf('function'));
    await service.stopAutonomousVideo('mv-auto');
    expect(doubles.cancelLocalSong).not.toHaveBeenCalled(); // nothing was queued yet
    queued();
    await vi.waitFor(() => expect(doubles.cancelLocalSong).toHaveBeenCalledWith('job-late'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(runOf()).toMatchObject({ status: 'stopped', stage: 'song' });
    expect(calls).not.toContain('analyze');
  });

  it('resumes a run canceled at the local song stage with a fresh render, preserving brief, checkpoints, and reviewer pin (#22082)', async () => {
    let release;
    doubles.generateLocalSong
      .mockImplementationOnce(async ({ onSubmitted }) => {
        await onSubmitted('job-canceled');
        await new Promise((resolve) => { release = resolve; });
        throw new Error('The local song was canceled');
      })
      .mockImplementationOnce(async ({ jobId, onSubmitted }) => {
        expect(jobId).toBeNull();
        await onSubmitted('job-retried');
        return { trackId: 'track-1', filename: 'song.wav', jobId: 'job-retried' };
      });
    await service.startAutonomousVideo({
      prompt: 'p',
      songSource: 'local',
      checkpoints: ['song'],
      llmStages: { review: { providerId: 'prov-1', model: 'm-1' } },
    });
    await vi.waitFor(() => expect(runOf()?.output.localSongJobId).toBe('job-canceled'));
    await service.cancelAutonomousVideo('mv-auto');
    expect(doubles.cancelLocalSong).toHaveBeenCalledWith('job-canceled');
    release();
    await service.__testing.settleBackground();
    expect(runOf()).toMatchObject({ status: 'canceled', stage: 'song' });

    const { run: resumed } = await service.resumeAutonomousVideo('mv-auto');
    expect(resumed).toMatchObject({ status: 'running', stage: 'song' });
    await settled('awaiting-approval');
    expect(runOf()).toMatchObject({
      status: 'awaiting-approval',
      awaiting: 'song',
      output: { trackId: 'track-1', localSongJobId: 'job-retried' },
      brief: {
        prompt: 'p',
        checkpoints: ['song'],
        llmStages: { review: { providerId: 'prov-1', model: 'm-1' } },
      },
    });
    expect(calls.filter((c) => c === 'track')).toHaveLength(1);
    expect(doubles.generateLocalSong).toHaveBeenCalledTimes(2);
  });

  it.each(['brief', 'lyrics', 'style', 'song', 'analyze', 'produce'])('allows resuming a canceled run at the %s stage (#22082)', async (stage) => {
    await service.startAutonomousVideo({ prompt: 'p', checkpoints: ['lyrics'] });
    await settled('awaiting-approval');
    const project = store.get('mv-auto');
    project.autonomousRun = { ...project.autonomousRun, status: 'canceled', awaiting: null, stage };
    const { run } = await service.resumeAutonomousVideo('mv-auto');
    expect(run.status).toBe('running');
    await service.__testing.settleBackground();
  });
});

describe('events and process pinning', () => {
  it('publishes every change over the autonomous event', async () => {
    const seen = [];
    const listener = (e) => seen.push(e.run.status);
    musicVideoEvents.on('autonomous', listener);
    await service.startAutonomousVideo({ prompt: 'p', checkpoints: ['song'] });
    await settled('awaiting-approval');
    musicVideoEvents.off('autonomous', listener);
    expect(seen[0]).toBe('running');
    expect(seen.at(-1)).toBe('awaiting-approval');
  });

  it('shows a run pinned to another server process as interrupted and does not advance it', async () => {
    await service.startAutonomousVideo({ prompt: 'p', checkpoints: ['lyrics'] });
    await settled('awaiting-approval');
    const stale = { ...runOf(), status: 'running', processId: 'proc-from-before-restart' };
    store.set('mv-auto', { ...store.get('mv-auto'), autonomousRun: stale });
    expect(service.presentAutonomousRun(stale).interrupted).toBe(true);
    const before = calls.length;
    await service.__testing.advance('mv-auto');
    expect(calls.length).toBe(before);
  });
});
