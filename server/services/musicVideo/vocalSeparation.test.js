import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CANCEL_ALREADY_TERMINAL } from '../../lib/cancelResponse.js';
import {
  attachVocalSeparationSseClient, cancelVocalSeparation, getActiveVocalSeparationJobId, startVocalSeparation,
} from './vocalSeparation.js';

vi.mock('../../lib/backupSnapshotBoundary.js', () => ({ withBackupAssetPublication: (work) => work() }));
vi.mock('./projects/projects.js', () => ({ getProject: vi.fn() }));
vi.mock('../stemSeparation/demucsRuntime.js', async (importOriginal) => {
  const actual = await importOriginal();
  const plan = actual._demucsRuntimePlan({ platform: 'linux', arch: 'x64' });
  return { ...actual, ensureDemucsRuntime: (options) => actual.ensureDemucsRuntime({ ...options, plan }) };
});

const projectId = 'project';
let audioPath;
let dataRoot;
vi.mock('../../lib/paths.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, PATHS: { ...actual.PATHS, get data() { return dataRoot; }, get music() { return join(dataRoot, 'music'); } } };
});
const project = { id: projectId, name: 'Example Video', trackId: 'song' };
const updated = { ...project, vocalStemFilename: 'vocals.wav' };
const success = { success: true };

const nextTerminalFrame = (jobId) => {
  const { promise, resolve } = Promise.withResolvers();
  const res = Object.assign(new EventEmitter(), {
    writeHead: vi.fn(), end: vi.fn(),
    write: (data) => {
      const frame = JSON.parse(data.slice('data: '.length));
      if (frame.type !== 'progress') {
        res.emit('close');
        resolve(frame);
      }
    },
  });
  expect(attachVocalSeparationSseClient(jobId, res)).toBe(true);
  return promise;
};

function dependencies(run) {
  return {
    getProject: vi.fn(async () => project),
    resolveMaster: vi.fn(async () => audioPath),
    attachLibraryVocalStem: vi.fn(async (_id, { filename }) => {
      expect(existsSync(join(dataRoot, 'music', filename))).toBe(true);
      return updated;
    }),
    resolveBasePython: async () => 'python3.11',
    cudaAvailable: async () => true,
    run: vi.fn(run),
  };
}

const isSeparation = (args) => args[0].endsWith('separate_demucs.py');

async function writeVocals(args) {
  const out = args[args.indexOf('-o') + 1];
  await mkdir(out, { recursive: true });
  await Promise.all(['vocals.wav', 'no_vocals.wav'].map((file) => writeFile(join(out, file), 'fixture')));
}

let dir;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'portos-vocal-test-'));
  dataRoot = join(dir, 'data');
  audioPath = join(dir, 'example-song.wav');
  await writeFile(audioPath, 'source fixture');
  vi.stubEnv('PORTOS_DEMUCS_VENV_DIR', dir);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

describe('vocal-separation lifecycle', () => {
  it('reuses an active job and publishes the stem after accelerator failure and CPU retry', async () => {
    const accelerator = Promise.withResolvers();
    const deps = dependencies(async (_bin, args) => {
      if (!isSeparation(args)) return success;
      if (args[args.indexOf('-d') + 1] !== 'cpu') return accelerator.promise;
      await writeVocals(args);
      return success;
    });
    const { jobId } = await startVocalSeparation(projectId, { deps });
    const terminal = nextTerminalFrame(jobId);
    expect(getActiveVocalSeparationJobId(projectId)).toBe(jobId);
    await expect(startVocalSeparation(projectId, { deps })).resolves.toEqual({ jobId, reused: true });
    accelerator.resolve({ success: false, error: 'fixture accelerator failure' });

    await expect(terminal).resolves.toEqual({ type: 'complete', project: updated });
    const devices = deps.run.mock.calls.filter(([, args]) => isSeparation(args))
      .map(([, args]) => args[args.indexOf('-d') + 1]);
    expect(devices).toEqual([expect.stringMatching(/^(cuda|mps)$/), 'cpu']);
    expect(deps.attachLibraryVocalStem).toHaveBeenCalledExactlyOnceWith(projectId, {
      filename: expect.stringMatching(/vocals\.wav$/), sourcePath: audioPath,
    });
    expect(getActiveVocalSeparationJobId(projectId)).toBeNull();
    expect(cancelVocalSeparation(jobId)).toBe(CANCEL_ALREADY_TERMINAL);
  });

  it.each(['venv', 'pip'])('cancels during %s without waiting for the child to close', async (stage) => {
    const started = Promise.withResolvers();
    const closed = Promise.withResolvers();
    const deps = dependencies(async (_bin, args, _onLine, { signal }) => {
      if (!args.includes(stage)) return success;
      started.resolve(signal);
      return closed.promise;
    });
    const { jobId } = await startVocalSeparation(projectId, { deps });
    const terminal = nextTerminalFrame(jobId);
    const signal = await started.promise;

    try {
      expect(cancelVocalSeparation(jobId)).toBe(true);
      await expect(terminal).resolves.toEqual({ type: 'canceled' });
      expect(signal.aborted).toBe(true);
      expect(getActiveVocalSeparationJobId(projectId)).toBeNull();
      expect(deps.attachLibraryVocalStem).not.toHaveBeenCalled();
    } finally {
      closed.resolve({ success: false, error: 'cancelled' });
    }
  });

  it('rejects the stem when the project song changes before attachment', async () => {
    const deps = dependencies(async (_bin, args) => {
      if (isSeparation(args)) await writeVocals(args);
      return success;
    });
    deps.getProject.mockResolvedValueOnce(project).mockResolvedValue({ ...project, trackId: 'replacement-song' });
    const { jobId } = await startVocalSeparation(projectId, { deps });

    await expect(nextTerminalFrame(jobId)).resolves.toMatchObject({ type: 'error', code: 'MUSIC_VIDEO_AUDIO_CHANGED' });
    expect(deps.attachLibraryVocalStem).not.toHaveBeenCalled();
    expect(getActiveVocalSeparationJobId(projectId)).toBeNull();
  });
});
