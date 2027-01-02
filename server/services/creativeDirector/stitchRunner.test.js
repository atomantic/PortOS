/**
 * The stitch is where a failed in-place audio mux used to become a USER-VISIBLE
 * data-loss-shaped bug (#7237): `maybeMuxPipelineAudio` is awaited inside
 * `runStitch`'s try, so a throw out of the mux landed in the catch that writes
 * `status: 'failed'` — a successfully rendered and stitched episode was orphaned
 * on disk, never recorded as `finalVideoId`, and never added to its collection,
 * with a raw `EPERM: ... rename` as the user-facing reason.
 *
 * This pins the degradation contract at that boundary: the mux is best-effort,
 * so an install failure must cost the audio overlay and nothing else.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdir, rm, writeFile, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const TEST_HOME = join(tmpdir(), `portos-stitchrunner-test-${process.pid}-${Date.now()}`);
const VIDEOS_DIR = join(TEST_HOME, 'videos');

const FINAL_ENTRY = { id: 'render-job-1', filename: 'episode.mp4' };
const EPISODE_BYTES = 'the-stitched-episode';
const MUXED_BYTES = 'the-muxed-episode';

let cdProject;
const updateProjectCalls = [];
const addCollectionItemMock = vi.fn();
const createTimelineProjectMock = vi.fn();
const updateTimelineProjectMock = vi.fn();
const getTimelineProjectMock = vi.fn();
const renderTimelineMock = vi.fn();
let renderJobStatus = { status: 'running' };
let issue;
let issueError;
let ffmpegWritesOutput = false;

vi.mock('../../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../../lib/fileUtils.js');
  return { ...actual, PATHS: { ...actual.PATHS, videos: VIDEOS_DIR, audio: join(TEST_HOME, 'audio') } };
});

vi.mock('./local.js', () => ({
  getProject: async () => cdProject,
  updateProject: async (id, patch) => {
    updateProjectCalls.push(patch);
    cdProject = { ...cdProject, ...patch };
  },
}));

vi.mock('./orchestrator.js', () => ({
  buildTimelineClips: () => [{ clipId: 'clip-1', inSec: 0, outSec: 5 }, { clipId: 'clip-2', inSec: 0, outSec: 5 }],
}));

vi.mock('../videoTimeline/local.js', () => ({
  createProject: (...a) => createTimelineProjectMock(...a),
  updateProject: async (...a) => updateTimelineProjectMock(...a),
  renderProject: (...a) => renderTimelineMock(...a),
  getProject: (...a) => getTimelineProjectMock(...a),
  getRenderJobStatus: () => renderJobStatus,
}));

vi.mock('../videoGen/history.js', () => ({ loadHistory: async () => [FINAL_ENTRY] }));
vi.mock('../mediaCollections.js', () => ({ addItem: (...a) => addCollectionItemMock(...a) }));

vi.mock('../pipeline/issues.js', async () => {
  const actual = await vi.importActual('../pipeline/issues.js');
  return { ...actual, getIssue: async () => { if (issueError) throw issueError; return issue; } };
});

// The real `installEncodedVideo` and `runFfmpegProcess` are pulled through —
// only the binary lookup and the spawn are faked, so the rollback under test is
// the production one.
vi.mock('../../lib/ffmpeg.js', async () => {
  const actual = await vi.importActual('../../lib/ffmpeg.js');
  return { ...actual, findFfmpeg: async () => '/usr/local/bin/ffmpeg' };
});

// The fake ffmpeg exits 0; whether it PRODUCES its output file is the switch
// between the two cases below. Withholding the file makes the in-place install
// the step that fails, which is the shape of the Windows
// `rename`-onto-an-existing-destination failure this guards.
vi.mock('../../lib/childProcess.js', async () => {
  const actual = await vi.importActual('../../lib/childProcess.js');
  return {
    ...actual,
    spawn: (_bin, args) => {
      const listeners = {};
      Promise.resolve().then(async () => {
        if (ffmpegWritesOutput) {
          const fsp = await import('node:fs/promises');
          await fsp.writeFile(args[args.length - 1], Buffer.from(MUXED_BYTES)).catch(() => {});
        }
        listeners.close?.(0, null);
      });
      return {
        stderr: { on: () => {} },
        on: (event, cb) => { listeners[event] = cb; },
        kill: () => {},
      };
    },
  };
});

// The real voice cache runs; only the voice engine is faked.
const synthesizeMock = vi.fn();
vi.mock('../voice/tts.js', async (importActual) => ({ ...(await importActual()), synthesize: (...a) => synthesizeMock(...a) }));
vi.mock('../pipeline/audio.js', async (importActual) => ({ ...(await importActual()), listAllVoices: async () => [{ id: 'piper:example' }] }));

const { runStitch } = await import('./stitchRunner.js');
const { pcmToWavBuffer } = await import('../../lib/chiptuneRender.js');
const { acquireBackupSnapshotCut } = await import('../../lib/backupSnapshotBoundary.js');

beforeEach(async () => {
  updateProjectCalls.length = 0;
  addCollectionItemMock.mockReset();
  addCollectionItemMock.mockResolvedValue(undefined);
  createTimelineProjectMock.mockReset();
  createTimelineProjectMock.mockResolvedValue({ id: 'timeline-1' });
  updateTimelineProjectMock.mockReset();
  getTimelineProjectMock.mockReset();
  getTimelineProjectMock.mockResolvedValue(null);
  renderTimelineMock.mockReset();
  renderTimelineMock.mockResolvedValue({ jobId: FINAL_ENTRY.id });
  synthesizeMock.mockReset();
  synthesizeMock.mockResolvedValue({ wav: pcmToWavBuffer(new Float32Array(24000)) });
  renderJobStatus = { status: 'running' };
  ffmpegWritesOutput = false;
  issueError = null;
  cdProject = {
    id: 'cd-1',
    name: 'Ep 1',
    workspace: 'series',
    collectionId: 'coll-1',
    sourceIssueId: 'issue-1',
  };
  // 'silent' with no VO lines is the single-mux path: muxStripAudio and nothing
  // else, so a failure here can only be the in-place install.
  issue = { stages: { audio: { audioMode: 'silent', lines: [] } } };
  await rm(TEST_HOME, { recursive: true, force: true }).catch(() => {});
  await mkdir(VIDEOS_DIR, { recursive: true });
  await writeFile(join(VIDEOS_DIR, FINAL_ENTRY.filename), Buffer.from(EPISODE_BYTES));
});

afterEach(async () => {
  await rm(TEST_HOME, { recursive: true, force: true }).catch(() => {});
});

describe('runStitch — audio mux is best-effort', () => {
  it('mixes a standalone project line into the final cut without an issue', async () => {
    cdProject.sourceIssueId = null;
    cdProject.voiceOverLines = [{ id: 'one', text: 'Spoken.', voice: 'piper:example', startSec: 1.5, gainDb: -3, duck: true }];
    ffmpegWritesOutput = true;
    await runStitch(cdProject.id);
    expect(updateProjectCalls.at(-1)).toMatchObject({ status: 'complete' });
    expect(await readFile(join(VIDEOS_DIR, FINAL_ENTRY.filename), 'utf8')).toBe(MUXED_BYTES);
  });

  it('keeps the cut and records why when the source issue cannot be read', async () => {
    issueError = new Error('database unavailable');
    ffmpegWritesOutput = true;
    await runStitch('cd-1');
    expect(updateProjectCalls.at(-1)).toMatchObject({
      finalVideoId: FINAL_ENTRY.id, status: 'complete', failureReason: expect.stringContaining('database unavailable'),
    });
    expect(await readFile(join(VIDEOS_DIR, FINAL_ENTRY.filename), 'utf8')).toBe(EPISODE_BYTES);
  });

  it('names the placed lines whose recording is from old words', async () => {
    const line = (text, offsetSec) => ({
      text, offsetSec, audioFilename: 'vo-one.wav', voiceIdOverride: 'piper:example', renderedFrom: { text: 'Old words.', voiceId: 'piper:example' },
    });
    issue = { stages: { audio: { audioMode: 'per-clip', lines: [line('Old words.', 0), line('New words.', 2), line('Unplaced.', null)] } } };
    ffmpegWritesOutput = true;
    await runStitch('cd-1');
    expect(updateProjectCalls.at(-1)).toMatchObject({ status: 'complete', failureReason: expect.stringContaining('(line 2)') });
  });

  it('treats a deleted source issue as absent', async () => {
    issueError = Object.assign(new Error('Issue not found'), { code: 'PIPELINE_ISSUE_NOT_FOUND' });
    await runStitch('cd-1');
    expect(updateProjectCalls.at(-1)).toMatchObject({ status: 'complete', failureReason: null });
  });

  it('completes the stitch when the in-place audio install fails', async () => {
    await runStitch('cd-1');

    const final = updateProjectCalls.at(-1);
    expect(final).toMatchObject({ finalVideoId: FINAL_ENTRY.id, status: 'complete', failureReason: null });
    // The regression wrote status:'failed' with the raw rename errno.
    expect(updateProjectCalls.some((p) => p.status === 'failed')).toBe(false);
    // The episode still reaches its collection.
    expect(addCollectionItemMock).toHaveBeenCalledWith('coll-1', { kind: 'video', ref: FINAL_ENTRY.id });
    // The rendered episode is intact and nothing was stranded beside it.
    expect(await readFile(join(VIDEOS_DIR, FINAL_ENTRY.filename), 'utf8')).toBe(EPISODE_BYTES);
    expect(await readdir(VIDEOS_DIR)).toEqual([FINAL_ENTRY.filename]);
  });

  it('installs the muxed episode over the original when the mux succeeds', async () => {
    // The same path with the install able to land, so the failure case above is
    // a real branch rather than a mux that never does anything either way.
    ffmpegWritesOutput = true;
    await runStitch('cd-1');

    expect(updateProjectCalls.at(-1)).toMatchObject({ finalVideoId: FINAL_ENTRY.id, status: 'complete' });
    expect(await readFile(join(VIDEOS_DIR, FINAL_ENTRY.filename), 'utf8')).toBe(MUXED_BYTES);
    expect(await readdir(VIDEOS_DIR)).toEqual([FINAL_ENTRY.filename]);
  });
});

it('keeps the recorded video and final-cut settlement behind an active backup cut', async () => {
  ffmpegWritesOutput = true;
  const release = await acquireBackupSnapshotCut();
  const work = runStitch('cd-1');
  try {
    await vi.waitFor(async () => expect((await readdir(VIDEOS_DIR)).some(name => name.includes('.silent.'))).toBe(true));
    expect(await readFile(join(VIDEOS_DIR, FINAL_ENTRY.filename), 'utf8')).toBe(EPISODE_BYTES);
    expect(cdProject.status).toBe('stitching');
    expect(cdProject.finalVideoId).toBeUndefined();
  } finally { release(); }
  await work;
  expect(cdProject).toMatchObject({ finalVideoId: FINAL_ENTRY.id, status: 'complete' });
  expect(await readFile(join(VIDEOS_DIR, FINAL_ENTRY.filename), 'utf8')).toBe(MUXED_BYTES);
  expect(await readdir(VIDEOS_DIR)).toEqual([FINAL_ENTRY.filename]);
});

describe('runStitch — timeline reuse, failure handling, and audio modes', () => {
  it('reuses an existing persisted timeline project without creating a duplicate', async () => {
    cdProject.timelineProjectId = 'timeline-existing';
    getTimelineProjectMock.mockResolvedValueOnce({ id: 'timeline-existing' });
    ffmpegWritesOutput = true;

    await runStitch('cd-1');

    expect(getTimelineProjectMock).toHaveBeenCalledWith('timeline-existing');
    expect(createTimelineProjectMock).not.toHaveBeenCalled();
    expect(updateProjectCalls.some(patch => 'timelineProjectId' in patch)).toBe(false);
    expect(updateProjectCalls.at(-1)).toMatchObject({ finalVideoId: FINAL_ENTRY.id, status: 'complete' });
  });

  it('keeps the placement of each scene in a reused timeline, by take and else by place, so attachments hold', async () => {
    cdProject.timelineProjectId = 'timeline-1';
    getTimelineProjectMock.mockResolvedValue({ id: 'timeline-1', segments: [
      { type: 'clip', clipId: 'clip-2', placementId: 'second' }, { type: 'clip', clipId: 'an-older-take', placementId: 'other' },
    ] });
    await runStitch('cd-1');
    expect(updateTimelineProjectMock).toHaveBeenCalledWith('timeline-1', { segments: [
      { type: 'clip', clipId: 'clip-1', inSec: 0, outSec: 5 },
      { type: 'clip', clipId: 'clip-2', inSec: 0, outSec: 5, placementId: 'second' },
    ], canvas: null, fps: null });

    getTimelineProjectMock.mockResolvedValue({ id: 'timeline-1', segments: [
      { type: 'clip', clipId: 'an-older-take', placementId: 'first' }, { type: 'clip', clipId: 'clip-2', placementId: 'second' },
    ] });
    await runStitch('cd-1');
    expect(updateTimelineProjectMock.mock.lastCall[1].segments.map((segment) => segment.placementId)).toEqual(['first', 'second']);
  });

  it('fast-fails the stitch when the timeline render reports an error', async () => {
    renderJobStatus = { status: 'error', error: 'encoder crashed' };

    await runStitch('cd-1');

    expect(updateProjectCalls.at(-1)).toEqual({ status: 'failed', failureReason: 'encoder crashed' });
    expect(addCollectionItemMock).not.toHaveBeenCalled();
  });

  it('preserves clip audio untouched in per-clip mode with no VO lines and in generated mode with no rendered cues', async () => {
    issue = { stages: { audio: { audioMode: 'per-clip', lines: [], music: { trackFilename: 'stale.wav' } } } };
    await runStitch('cd-1');
    expect(updateProjectCalls.at(-1)).toMatchObject({ finalVideoId: FINAL_ENTRY.id, status: 'complete' });
    expect(await readFile(join(VIDEOS_DIR, FINAL_ENTRY.filename), 'utf8')).toBe(EPISODE_BYTES);

    issue = { stages: { audio: { audioMode: 'generated', cues: [{ id: 'c1' }], lines: [] } } };
    await runStitch('cd-1');
    expect(updateProjectCalls.at(-1)).toMatchObject({ finalVideoId: FINAL_ENTRY.id, status: 'complete' });
    expect(await readFile(join(VIDEOS_DIR, FINAL_ENTRY.filename), 'utf8')).toBe(EPISODE_BYTES);
  });
});

it('pauses before the clips are joined when a line within the film has no voice, and resumes after the fix', async () => {
  cdProject.sourceIssueId = null;
  const line = { id: 'one', text: 'The storm is over.', voice: 'piper:example', startSec: 4 };
  const late = { id: 'late', text: 'After the film.', voice: 'piper:removed', startSec: 12 };
  cdProject.voiceOverLines = [line, late];
  ffmpegWritesOutput = true;
  synthesizeMock.mockRejectedValueOnce(new Error('The voice engine stopped.'));

  await runStitch('cd-1');
  expect(cdProject).toMatchObject({ status: 'paused', failureReason: expect.stringMatching(/“The storm is over\.” at 0:04\.00: The voice engine stopped\./) });
  expect(cdProject.failureReason).not.toContain('After the film');
  expect(cdProject.finalVideoId).toBeUndefined();
  expect(renderTimelineMock).not.toHaveBeenCalled();

  // Resume calls the stitch again: the scenes are done, so only the joined film renders.
  await runStitch('cd-1');
  expect(cdProject).toMatchObject({ status: 'complete', failureReason: null, finalVideoId: FINAL_ENTRY.id });
  expect(await readFile(join(VIDEOS_DIR, FINAL_ENTRY.filename), 'utf8')).toBe(MUXED_BYTES);
});
