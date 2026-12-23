import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getIssue: vi.fn(),
  getTrack: vi.fn(),
  loadHistory: vi.fn(),
  hasAudioStream: vi.fn(),
  resolveMusicTrackPath: vi.fn(),
  previewVoiceOver: vi.fn(),
}));

vi.mock('../../lib/fileUtils.js', async importOriginal => ({
  ...await importOriginal(),
  PATHS: { videos: '/tmp/example-videos', music: '/tmp/example-music' },
}));
vi.mock('../../lib/ffmpeg.js', async importOriginal => ({
  ...await importOriginal(),
  hasAudioStream: (...args) => mocks.hasAudioStream(...args),
}));
vi.mock('../pipeline/issues.js', async importOriginal => ({
  ...await importOriginal(),
  getIssue: (...args) => mocks.getIssue(...args),
}));
vi.mock('../pipeline/audioMux.js', async importOriginal => ({
  ...await importOriginal(),
  resolveMusicTrackPath: (...args) => mocks.resolveMusicTrackPath(...args),
}));
vi.mock('../pipeline/voiceOverPreview.js', () => ({
  previewVoiceOver: (...args) => mocks.previewVoiceOver(...args),
}));
vi.mock('../tracks/index.js', () => ({
  getTrack: (...args) => mocks.getTrack(...args),
}));
vi.mock('../videoGen/history.js', () => ({
  loadHistory: (...args) => mocks.loadHistory(...args),
}));

import { previewDirectorVoices } from './voiceOverPreview.js';
import { ServerError } from '../../lib/errorHandler.js';
import { ERR_NOT_FOUND, issueError } from '../pipeline/issuesShared.js';

describe('previewDirectorVoices', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getIssue.mockResolvedValue(null);
    mocks.getTrack.mockResolvedValue(null);
    mocks.loadHistory.mockResolvedValue([]);
    mocks.hasAudioStream.mockResolvedValue(true);
    mocks.resolveMusicTrackPath.mockImplementation(async name => (name ? `/tmp/example-music/${name}` : null));
    mocks.previewVoiceOver.mockResolvedValue(Buffer.from('preview-bytes'));
  });

  it('previews without a deleted source issue, but not through a database outage', async () => {
    mocks.getTrack.mockResolvedValue({ id: 'track-1', audioFilename: 'theme.wav' });
    const project = {
      sourceIssueId: 'iss-deleted',
      targetDurationSeconds: 12,
      videoDraft: { audio: { mode: 'imported', trackId: 'track-1' } },
    };
    mocks.getIssue.mockRejectedValueOnce(issueError('Issue not found: iss-deleted', ERR_NOT_FOUND));
    await previewDirectorVoices(project, { startSec: 0 });
    expect(mocks.previewVoiceOver).toHaveBeenCalledTimes(1);

    mocks.getIssue.mockRejectedValueOnce(new ServerError('down', { status: 503, code: 'DATABASE_UNAVAILABLE' }));
    await expect(previewDirectorVoices(project, { startSec: 0 })).rejects.toMatchObject({ status: 503 });
  });

  it('rejects silent mode with 409', async () => {
    const project = {
      targetDurationSeconds: 10,
      videoDraft: { audio: { mode: 'silent' } },
    };
    await expect(previewDirectorVoices(project, { startSec: 0 })).rejects.toMatchObject({ status: 409 });
    expect(mocks.previewVoiceOver).not.toHaveBeenCalled();
  });

  it('uses the imported track as master and rejects with 409 when unavailable', async () => {
    mocks.getTrack.mockResolvedValue({ id: 'track-1', audioFilename: 'theme.wav' });
    const project = {
      targetDurationSeconds: 12,
      videoDraft: { audio: { mode: 'imported', trackId: 'track-1' } },
    };
    await previewDirectorVoices(project, { startSec: 1 });
    expect(mocks.previewVoiceOver).toHaveBeenCalledWith(project, expect.objectContaining({
      startSec: 1,
      master: '/tmp/example-music/theme.wav',
      beds: [],
      durationSec: 12,
    }));

    mocks.resolveMusicTrackPath.mockResolvedValueOnce(null);
    await expect(previewDirectorVoices(project, { startSec: 1 })).rejects.toMatchObject({ status: 409 });
  });

  it('collects non-muted native clip beds with accurate offsets for directive plans', async () => {
    mocks.loadHistory.mockResolvedValue([
      { id: 'clip-1', filename: 'a.mp4' },
      { id: 'clip-2', filename: 'b.mp4' },
      { id: 'clip-3', filename: 'c.mp4' },
    ]);
    mocks.hasAudioStream.mockImplementation(async path => !path.endsWith('b.mp4'));
    const project = {
      targetDurationSeconds: 9,
      directive: { goal: 'Example' },
      plan: {
        steps: [
          { toolName: 'media_enqueueVideoJob', result: { jobId: 'clip-1' }, args: { params: { durationSeconds: 3 } } },
          { toolName: 'media_enqueueVideoJob', result: { jobId: 'clip-2' }, args: { params: { durationSeconds: 2 } } },
          { toolName: 'media_enqueueVideoJob', result: { jobId: 'clip-3' }, args: { params: { durationSeconds: 4 } } },
        ],
      },
      treatment: {
        scenes: [{ renderedJobId: 'clip-3', muteAudio: true }],
      },
      videoDraft: { audio: { mode: 'native' } },
    };
    await previewDirectorVoices(project, { startSec: 0 });
    expect(mocks.previewVoiceOver).toHaveBeenCalledWith(project, expect.objectContaining({
      master: null,
      beds: [{ assetPath: '/tmp/example-videos/a.mp4', offsetSec: 0, startSec: 0, durationSec: 3 }],
    }));
  });

  it('collects legacy uploaded-track and generated cue beds when videoDraft audio is absent', async () => {
    mocks.getIssue.mockResolvedValue({
      stages: {
        audio: {
          audioMode: 'generated',
          cues: [{ id: 'cue-1', arc: 'full', trackFilename: 'cue-1.wav', gain: 0.4 }],
          lines: [],
        },
      },
    });
    const project = {
      sourceIssueId: 'issue-1',
      targetDurationSeconds: 10,
      treatment: { scenes: [] },
    };
    await previewDirectorVoices(project, { startSec: 0 });
    expect(mocks.previewVoiceOver).toHaveBeenCalledWith(project, expect.objectContaining({
      master: null,
      durationSec: 10,
      beds: [expect.objectContaining({
        startSec: 0,
        durationSec: 10,
        volume: 0.4,
        fadeInSec: 1.5,
        fadeOutSec: 1.5,
      })],
    }));
  });

  it('skips native clip beds when legacy issue audioMode is silent', async () => {
    mocks.getIssue.mockResolvedValue({
      stages: { audio: { audioMode: 'silent', lines: [] } },
    });
    const project = {
      sourceIssueId: 'issue-1',
      targetDurationSeconds: 6,
      treatment: {
        scenes: [{ order: 0, status: 'accepted', renderedJobId: 'clip-1', durationSeconds: 6 }],
      },
    };
    await previewDirectorVoices(project, { startSec: 0 });
    expect(mocks.loadHistory).not.toHaveBeenCalled();
    expect(mocks.previewVoiceOver).toHaveBeenCalledWith(project, expect.objectContaining({
      master: null,
      beds: [],
    }));
  });
});
