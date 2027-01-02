import { resolveContinuityRequest } from '../../lib/video/videoContinuity.js';
import { describe, expect, it } from 'vitest';
import { sanitizeJob } from './sanitizeJob.js';
import { jobMatchesOrigin } from './jobOrigin.js';

describe('sanitizeJob origin (#24582)', () => {
  it('projects ids and enums from the music-video tag, never prompt text', () => {
    const projected = sanitizeJob({ kind: 'video', params: { prompt: 'secret words', musicVideo: {
      projectId: 'p1', sceneId: 's1', slot: 'end', tier: 'final', castKey: 'lead', note: 'secret words', songAudio: false,
    } } });
    expect(projected.origin).toEqual({ app: 'music-video', projectId: 'p1', sceneId: 's1', slot: 'end', castKey: 'lead', tier: 'final' });
    expect(JSON.stringify(projected.origin)).not.toContain('secret');
    expect(projected.params).not.toHaveProperty('musicVideo');
  });

  it('omits origin for an untagged job or a tag without a project id', () => {
    expect(sanitizeJob({ kind: 'video', params: { prompt: 'x' } })).not.toHaveProperty('origin');
    expect(sanitizeJob({ kind: 'video', params: { musicVideo: { sceneId: 's1' } } })).not.toHaveProperty('origin');
  });
});

describe('sanitizeJob', () => {
  it('shows the prompt and model of a waiting reviewed edit', () => {
    // The queue keeps the request of a reviewed edit apart, so that an older PortOS version cannot render it.
    const { params } = sanitizeJob({ kind: 'image', status: 'queued', params: {
      mode: 'codex', prompt: '', modelId: null, referenceImagePaths: [],
      reviewedReferenceRequest: { prompt: 'make the sky darker', modelId: 'example-model', referenceImagePaths: ['/data/image-refs/snapshot-1.png'] },
    } });
    expect(params).toMatchObject({ prompt: 'make the sky darker', modelId: 'example-model' });
  });

  it('projects bounded continuation evidence without worker paths or unsupported nested values', () => {
    const continuation = resolveContinuityRequest({ model: { runtime: 'minimax_h3' }, continuityStrategy: 'frame' });
    const projected = sanitizeJob({ kind: 'video', params: { continuityStrategy: 'frame', continuation: {
      ...continuation, sourceVideoPath: '/private/original.mp4', scratch: '/private/scratch.mp4',
    } } });
    expect(projected.params).toMatchObject({ continuityStrategy: 'frame', continuation });
    expect(JSON.stringify(projected)).not.toContain('/private');
    const malformed = sanitizeJob({ kind: 'video', params: { continuityStrategy: { sourcePath: '/private/input.mp4' }, continuation: {
      ...continuation, actualHistoryFrames: 999999,
    } } });
    expect(malformed.params).not.toHaveProperty('continuation');
    expect(malformed.params).not.toHaveProperty('continuityStrategy');
    const historical = sanitizeJob({ kind: 'video', params: { continuation: {
      ...continuation, backendPin: 'diffusers==0.41.0', unavailableReason: 'The prior adapter lacked a verified history contract.',
    } } });
    expect(historical.params.continuation).toMatchObject({ backendPin: 'diffusers==0.41.0', unavailableReason: 'The prior adapter lacked a verified history contract.' });
    const unsafe = sanitizeJob({ kind: 'video', params: { continuation: {
      ...continuation, backendPin: '/private/runtime', unavailableReason: 'Source missing: /tmp/private-input.mp4',
    } } });
    expect(unsafe.params.continuation).toMatchObject({ backendPin: null, unavailableReason: null });
  });

  it('projects bounded segment receipts without internal mapping or replay paths', () => {
    const receipt = { version: 1, preparedAt: '2026-10-26T00:00:00.000Z', seed: 7,
      childJobId: 'example-child', segmentIndex: 0, segmentCount: 2,
      parameters: { modelId: 'example-h3', width: 320, height: 192, numFrames: 25, fps: 24, steps: 9,
        sourceVideoPath: '/private/source.mp4' },
      executionParent: { jobId: 'example-parent', sourcePath: '/private/worker' },
    };
    const safe = sanitizeJob({ kind: 'video', videoExecutions: [receipt], params: {
      segmentSeeds: [7, null], segmentSeedBase: null, executionQueueJobId: '/private/queue',
      segmentReplayReceipt: { parentJobId: 'example-prior-parent', segments: [receipt], sourcePath: '/private/replay' },
    } });
    expect(safe.videoExecutions).toMatchObject([{ childJobId: 'example-child', segmentIndex: 0, seed: 7 }]);
    expect(safe.params.segmentReplayReceipt).toMatchObject({ parentJobId: 'example-prior-parent', segments: [{ seed: 7 }] });
    expect(JSON.stringify(safe)).not.toMatch(/private|executionParent|segmentSeeds|executionQueueJobId/);
    expect(sanitizeJob({ kind: 'video', videoExecutions: [receipt, receipt] })).not.toHaveProperty('videoExecutions');
  });

  it('projects bounded video execution evidence without raw subprocess data or classifying a signal as OOM', () => {
    const receipt = { version: 1, preparedAt: '2026-10-26T00:00:00.000Z', seed: 7, batchSeeds: [7, 8],
      parameters: { modelId: 'example-h3', width: 768, height: 768, numFrames: 141, fps: 24, steps: 9, sourceImagePath: '/private/example.png' },
      diagnostics: { memory: { peakAllocatedBytes: 8192, raw: '/private/log' }, termination: {
        exitCode: null, signal: 'SIGKILL', reason: 'failed', observedAt: '2026-10-26T00:01:00.000Z', stderr: 'private prompt',
      } },
    };
    const safe = sanitizeJob({ kind: 'video', videoExecution: receipt }).videoExecution;
    expect(safe).toMatchObject({ seed: 7, batchSeeds: [7, 8], diagnostics: { memory: { peakAllocatedBytes: 8192 }, termination: { signal: 'SIGKILL', reason: 'failed' } } });
    expect(JSON.stringify(safe)).not.toMatch(/private|stderr|raw/);
    expect(sanitizeJob({ kind: 'video', videoExecution: { ...receipt, seed: -1 } })).not.toHaveProperty('videoExecution');
    expect(sanitizeJob({ kind: 'video' })).not.toHaveProperty('videoExecution');
  });

  it('exposes requested reference filenames without leaking local paths or inferring missing history', () => {
    const params = { initImagePath: '/private/gallery/source.png', referenceImagePaths: [
      'C:\\private\\refs\\character.png', '/private/refs/character.png', null, '/private/secret.txt',
    ] };
    const local = sanitizeJob({ kind: 'image', params });
    expect(local.requestedInputImages).toEqual([
      { role: 'initImage', filename: 'source.png' },
      { role: 'referenceImages', filename: 'character.png' },
      { role: 'referenceImages', filename: 'character.png' },
    ]);
    expect(local.params).not.toHaveProperty('initImagePath');
    expect(local.params).not.toHaveProperty('referenceImagePaths');
    expect(sanitizeJob({ kind: 'image', params: {} })).not.toHaveProperty('requestedInputImages');
    const remote = sanitizeJob({ kind: 'image', params: { remoteMedia: {
      wireVersion: 1, peerId: 'example-peer', request: { kind: 'image' },
      inputAssets: [{ role: 'referenceImages', path: '/private/gallery/reference.webp' }],
    } } });
    expect(remote.requestedInputImages).toEqual([{ role: 'referenceImages', filename: 'reference.webp' }]);
    expect(JSON.stringify(remote)).not.toContain('/private');
    expect(sanitizeJob({ kind: 'image', params: {} })).not.toHaveProperty('referenceImageFilenames');
    const recorded = sanitizeJob({ kind: 'image', status: 'failed', referenceImageFilenames: ['/private/cast.png', 'set.webp', '../bad.txt', null], params: {} });
    expect(recorded.referenceImageFilenames).toEqual(['cast.png', 'set.webp']);
    expect(JSON.stringify(recorded)).not.toContain('/private');
  });

  it('projects cancellation only while the job is still active', () => {
    const projectCancellation = (status) => sanitizeJob({
      id: 'job-cancel-example',
      kind: 'image',
      status,
      cancelRequested: true,
    }).cancelRequested;

    expect(projectCancellation('running')).toBe(true);
    // Remote cancellation recovery can restore an active job in the queue.
    expect(projectCancellation('queued')).toBe(true);
    expect(projectCancellation('completed')).toBe(false);
    expect(projectCancellation('canceled')).toBe(false);
    expect(projectCancellation('failed')).toBe(false);
  });

  it('projects only validated image execution provenance from a completed result', () => {
    const sanitized = sanitizeJob({
      id: 'image-job',
      kind: 'image',
      status: 'completed',
      result: {
        filename: 'image.png',
        executionProvenance: {
          version: 1,
          state: 'confirmed',
          requestedDevice: 'auto',
          effectiveDevice: 'cuda',
          placement: 'cuda+offload',
          cpuFallback: false,
          runtime: { runtime: 'diffusers-image', versions: { torch: '2.7.0', prompt: 'private' } },
        },
      },
    });
    expect(sanitized.result.executionProvenance).toEqual({
      version: 1,
      state: 'confirmed',
      requestedDevice: 'auto',
      effectiveDevice: 'cuda',
      placement: 'cuda+offload',
      cpuFallback: false,
      runtime: { runtime: 'diffusers-image', versions: { torch: '2.7.0' } },
    });
  });

  it('does not leak an invalid execution marker into the public queue result', () => {
    const sanitized = sanitizeJob({ id: 'image-job', kind: 'image', status: 'completed', result: { executionProvenance: { state: 'confirmed', prompt: 'private' } } });
    expect(sanitized.result).not.toHaveProperty('executionProvenance');
  });

  it('exposes safe video retry configuration fields', () => {
    const sanitized = sanitizeJob({
      id: 'video-job',
      kind: 'video',
      status: 'failed',
      params: {
        modelId: 'example-video-model',
        textEncoderId: 'example-encoder',
        speedProfileId: 'fast',
        chunks: 2,
        chunkPrompts: ['opening', 'climax'],
        contextFrames: 12,
        loras: [{ filename: 'example-style.safetensors', scale: 0.8 }],
        pythonPath: '/private/internal/python',
      },
    });

    expect(sanitized.params).toEqual({
      modelId: 'example-video-model',
      textEncoderId: 'example-encoder',
      // #4875 — a profile OUTRANKS steps/CFG, so a queue row that hid it would
      // display an unused `steps` value and the retry editor would have no way
      // to see (or drop) the schedule actually driving the render.
      speedProfileId: 'fast',
      chunks: 2,
      chunkPrompts: ['opening', 'climax'],
      contextFrames: 12,
      loras: [{ filename: 'example-style.safetensors', scale: 0.8 }],
    });
  });

  it('exposes instrumental mode without leaking authored Music Studio text', () => {
    const job = sanitizeJob({
      id: 'job-1',
      kind: 'audio',
      status: 'running',
      params: {
        prompt: 'safe conditioning prompt',
        lyrics: 'private lyric draft',
        musicStudio: {
          trackId: 'track-1',
          authoredPrompt: 'private source prompt',
          authoredLyrics: 'private lyric draft',
          instrumentalOnly: true,
        },
      },
    });

    expect(job.params.musicStudio).toEqual({ trackId: 'track-1', instrumentalOnly: true });
    expect(job.params).not.toHaveProperty('lyrics');
  });

  it('restores the public prompt without exposing private peer routing fields', () => {
    const sanitized = sanitizeJob({
      id: 'job-example',
      kind: 'audio',
      status: 'queued',
      params: {
        // Blank/nulled by routedJobParams, exactly as the queue persists it —
        // if the fixture carried the model id here too, the marker rebuild
        // below could stop working and this test would still pass.
        prompt: '',
        modelId: null,
        remoteMedia: {
          wireVersion: 1,
          peerId: '00000000-0000-4000-8000-000000000001',
          profile: {
            style: 'orchestral',
            mood: 'triumphant',
            tempo: 'moderate',
            energy: 'high',
            instruments: ['brass', 'strings'],
          },
          request: {
            engine: 'remote-audio',
            modelId: 'example/model',
          },
        },
      },
    });

    expect(sanitized.params).toEqual({
      prompt: 'Instrumental orchestral music with a triumphant mood, moderate tempo, high energy, featuring brass and strings. No vocals or spoken words.',
      modelId: 'example/model',
    });
    expect(sanitized.renderer).toBe('remote');
    expect(sanitized.params).not.toHaveProperty('remoteMedia');
  });

  it('restores an image/video remote job prompt and model from its marker, not from params', () => {
    const sanitized = sanitizeJob({
      id: 'job-image',
      kind: 'image',
      status: 'running',
      params: {
        // Blank/nulled on purpose: the prompt and the model live only inside
        // the versioned marker so an older build that cannot route it fails
        // closed instead of rendering (#4683).
        prompt: '',
        modelId: null,
        width: 512,
        height: 512,
        remoteMedia: {
          wireVersion: 1,
          peerId: '00000000-0000-4000-8000-000000000001',
          request: {
            kind: 'image',
            engine: 'local',
            modelId: 'dev',
            prompt: 'a lighthouse at dusk',
            width: 512,
            height: 512,
          },
        },
      },
    });

    expect(sanitized.params).toEqual({
      prompt: 'a lighthouse at dusk',
      modelId: 'dev',
      width: 512,
      height: 512,
    });
    expect(sanitized.params).not.toHaveProperty('remoteMedia');
    // Job metadata, not a render input — the Render Queue badges this
    // 'remote / dev' rather than claiming a local render produced it.
    expect(sanitized.renderer).toBe('remote');
    expect(sanitized.params).not.toHaveProperty('renderer');
  });

  it('reports a local job as locally rendered', () => {
    const sanitized = sanitizeJob({
      id: 'job-local',
      kind: 'image',
      status: 'running',
      params: { prompt: 'a lighthouse at dusk', modelId: 'dev' },
    });

    expect(sanitized.params).toEqual({ prompt: 'a lighthouse at dusk', modelId: 'dev' });
    expect(sanitized.renderer).toBe('local');
  });

  it('reports a training job carrying a stray marker as local — training has no federated contract', () => {
    const sanitized = sanitizeJob({
      id: 'job-training',
      kind: 'training',
      status: 'running',
      params: {
        runId: 'run-1',
        runtime: 'mflux',
        modelId: 'dev',
        remoteMedia: { wireVersion: 1, request: { modelId: 'peer-model' } },
      },
    });

    expect(sanitized.renderer).toBe('local');
    // The marker must not rewrite a local training job's model either.
    expect(sanitized.params.modelId).toBe('dev');
  });
  it('projects the scheduler execution lane for every video backend, with remote winning', () => {
    const laneOf = (job) => sanitizeJob({ id: 'job', status: 'running', ...job }).executionLane;

    // Local video's mode is a semantic pipeline value, not a backend name.
    expect(laneOf({ kind: 'video', params: { mode: 'text' } })).toBe('gpu');
    expect(laneOf({ kind: 'video', params: { mode: 'grok' } })).toBe('cloud');
    // fal/Reactor were the drift: shipped cloud backends the UI filed as local.
    expect(laneOf({ kind: 'video', params: { mode: 'fal' } })).toBe('cloud');
    expect(laneOf({ kind: 'video', params: { mode: 'reactor' } })).toBe('cloud');
    expect(laneOf({ kind: 'image', params: { mode: 'codex' } })).toBe('cloud');
    expect(laneOf({ kind: 'image', params: { mode: 'local' } })).toBe('gpu');
    // A routed job runs on a peer whatever backend it names.
    expect(laneOf({
      kind: 'video',
      params: { mode: 'fal', remoteMedia: { wireVersion: 1, request: { modelId: 'peer-model' } } },
    })).toBe('remote');
  });

  it('keeps the renderer field alongside the new lane so an older client still reads it', () => {
    const sanitized = sanitizeJob({ id: 'job-fal', kind: 'video', status: 'running', params: { mode: 'fal', modelId: 'provider/video' } });

    expect(sanitized.renderer).toBe('local');
    expect(sanitized.executionLane).toBe('cloud');
  });

  it('explains a queued job held behind an unsettled earlier peer job, and only while queued', () => {
    const peerHold = { reason: 'peer-settling', blockingJobId: 'job-earlier-example', internal: 'x' };
    const held = sanitizeJob({ id: 'job-held-example', kind: 'video', status: 'queued', statusMsg: 'Queued', peerHold });
    expect(held.peerHold).toEqual({ reason: 'peer-settling', blockingJobId: 'job-earlier-example' });
    expect(held.statusMsg).toBe('Waiting for peer to settle an earlier job');
    const running = sanitizeJob({ id: 'job-held-example', kind: 'video', status: 'running', statusMsg: 'Starting', peerHold });
    expect(running).not.toHaveProperty('peerHold');
    expect(running.statusMsg).toBe('Starting');
  });

  it('projects a provider lane hold and drops one that fails its schema', () => {
    const hold = { id: '3f2b8c1e-5a4d-4e9b-8c1f-0a1b2c3d4e5f', scope: 'lane', lane: 'cloud:image:grok', kind: 'image', mode: 'grok',
      classification: 'auth-required', cause: 'not logged in', heldAt: '2026-12-20T00:00:00.000Z', signature: 'never-projected' };
    const projected = sanitizeJob({ id: 'example', kind: 'image', status: 'queued', params: { mode: 'grok' }, hold: { ...hold, heldJobCount: 3 } });
    expect(projected.hold).toMatchObject({ scope: 'lane', lane: 'cloud:image:grok', classification: 'auth-required', heldJobCount: 3 });
    expect(projected.hold).not.toHaveProperty('signature');
    const damaged = sanitizeJob({ id: 'example', kind: 'image', status: 'queued', params: { mode: 'grok' }, hold: { ...hold, classification: 'invented' } });
    expect(damaged).not.toHaveProperty('hold');
  });
});

describe('sanitizeJob origin for Film and Cast & Sets (#24706)', () => {
  it('projects a filmShot tag as a film origin without the draft id', () => {
    const projected = sanitizeJob({ kind: 'image', params: { prompt: 'x', filmShot: { workId: 'w1', draftId: 'd1', shotId: 'sh2' } } });
    expect(projected.origin).toEqual({ app: 'film', workId: 'w1', shotId: 'sh2' });
    expect(projected.params).not.toHaveProperty('filmShot.draftId');
  });

  it('reads the Cast & Sets key from the tag the dispatcher writes', () => {
    const projected = sanitizeJob({ kind: 'image', params: { musicVideo: { projectId: 'p1', castAndSets: { key: 'lead', revision: 3, createdAt: 'x' } } } });
    expect(projected.origin).toEqual({ app: 'music-video', projectId: 'p1', castKey: 'lead' });
  });

  it('projects storyboard panel and mood board note tags as id-only origins', () => {
    const origin = (params) => sanitizeJob({ kind: 'image', params: { prompt: 'secret words', ...params } }).origin;
    expect(origin({ storyboardPanelRender: { storyboardId: 'sb-1', panelId: 'panel-1', nodeId: 'n', runId: 'r' } }))
      .toEqual({ app: 'storyboard', storyboardId: 'sb-1', panelId: 'panel-1' });
    expect(origin({ moodBoardRender: { boardId: 'mb-1', itemId: 'note-1' } }))
      .toEqual({ app: 'mood-board', boardId: 'mb-1', itemId: 'note-1' });
  });

  it('omits a film origin without a work or shot id', () => {
    expect(sanitizeJob({ kind: 'image', params: { filmShot: { workId: 'w1' } } })).not.toHaveProperty('origin');
  });
});

describe('jobMatchesOrigin by film work (#24706)', () => {
  const filmJob = { params: { filmShot: { workId: 'w1', draftId: 'd1', shotId: 'sh1' } } };
  it('matches only the named work', () => {
    expect(jobMatchesOrigin(filmJob, { workId: 'w1' })).toBe(true);
    expect(jobMatchesOrigin(filmJob, { workId: 'w2' })).toBe(false);
    expect(jobMatchesOrigin({ params: { prompt: 'x' } }, { workId: 'w1' })).toBe(false);
    expect(jobMatchesOrigin({ params: { prompt: 'x' } }, {})).toBe(true);
  });
});
