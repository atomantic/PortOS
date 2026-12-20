import { describe, it, expect, vi, afterAll, afterEach } from 'vitest';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../../lib/mockPathsDataRoot.js';

vi.mock('../../lib/paths.js', async (original) => makePathsProxy(await original(), { dataRoot: () => lazyTempDataRoot('mv-song-revision-unit-') }));
vi.mock('../settings.js', () => ({ getSettings: vi.fn(async () => ({})) }));

const store = await import('./projects/projects.js');
const service = await import('./songRevision.js');
const { presentProjectForRead } = await import('./projects/projectPresentation.js');

const fields = { title: 'Example song', style: 'Bright synth pop', lyrics: '[Verse]\nA new morning', instrumental: false };
const startRetime = vi.fn(async () => ({ jobId: 'retime-job' }));

const setDeps = (overrides = {}) => service.__setSongRevisionDepsForTests({ startRetime, ...overrides });

async function createForkWithRevision(songRevision) {
  const source = await store.createProject({ name: 'Example source', uploadedAudioFilename: 'original.m4a' });
  const fork = await store.createProject({ name: 'Example fork', uploadedAudioFilename: 'original.m4a' });
  await store.mutateProjectRecord(fork.id, (p) => ({
    project: {
      ...p,
      parentProjectId: source.id,
      songRevision: {
        id: 'mvsr-test-1',
        fields,
        status: 'draft',
        songIds: [],
        candidates: [],
        sequence: 1,
        createdAt: '2026-01-01T00:00:00.000Z',
        ...songRevision,
      },
    },
  }));
  return store.getProject(fork.id);
}

afterEach(async () => {
  await service.__testing.settle();
  setDeps();
  startRetime.mockClear();
});

afterAll(cleanupTempDataRoots);

describe('songRevision restart recovery', () => {
  it('recovers stranded generating revision with captured songIds and keeps candidates selectable and resumable', async () => {
    const fork = await createForkWithRevision({
      status: 'generating',
      submitted: true,
      songIds: ['take-a', 'take-b'],
      candidates: [{ songId: 'take-a', filename: 'take-a.m4a' }],
    });

    const recovered = await service.recoverInterruptedSongRevisions();
    expect(recovered).toBeGreaterThanOrEqual(1);

    const updated = await store.getProject(fork.id);
    expect(updated.songRevision.status).toBe('failed');
    expect(updated.songRevision.error).toMatch(/song IDs were captured/i);
    expect(updated.songRevision.sequence).toBe(2);
    expect(updated.songRevision.songIds).toEqual(['take-a', 'take-b']);
    expect(updated.songRevision.candidates).toEqual([{ songId: 'take-a', filename: 'take-a.m4a' }]);

    // Captured candidate is immediately selectable now that status transitioned to failed.
    setDeps();
    const selected = await service.selectSongRevision(fork.id, updated.songRevision.id, 'take-a');
    expect(selected.project.songRevision.status).toBe('selected');
    expect(selected.project.uploadedAudioFilename).toBe('take-a.m4a');
  });

  it('recovers stranded generating revision without songIds and unblocks editing while guarding duplicate Create', async () => {
    const fork = await createForkWithRevision({
      status: 'generating',
      submitted: true,
      songIds: [],
      candidates: [],
    });

    await service.recoverInterruptedSongRevisions();

    const updated = await store.getProject(fork.id);
    expect(updated.songRevision.status).toBe('failed');
    expect(updated.songRevision.error).toMatch(/before Suno returned song IDs/i);

    // Retrying the ambiguous submission still refuses duplicate Create.
    await expect(service.generateSongRevision(fork.id, updated.songRevision.id))
      .rejects.toMatchObject({ status: 409, code: 'SONG_SUBMISSION_UNKNOWN' });

    // Saving a new draft is unblocked and archives the failed revision.
    const next = await service.saveSongRevision(fork.id, { ...fields, title: 'Retry draft' });
    expect(next.project.songRevision.status).toBe('draft');
    expect(next.project.songRevisionHistory.at(-1)).toMatchObject({ id: updated.songRevision.id, status: 'failed' });
  });

  it('recovers stranded generating revision interrupted before submission so retry succeeds', async () => {
    const fork = await createForkWithRevision({
      status: 'generating',
      submitted: false,
      songIds: [],
      candidates: [],
    });

    await service.recoverInterruptedSongRevisions();
    const updated = await store.getProject(fork.id);
    expect(updated.songRevision.status).toBe('failed');
    expect(updated.songRevision.error).toMatch(/before submission/i);

    const generate = vi.fn(async (_fields, opts) => {
      if (!opts.songIds) await opts.onSubmitted(['take-c']);
      return { songId: 'take-c', filename: 'take-c.m4a' };
    });
    setDeps({ generate });
    await service.generateSongRevision(fork.id, updated.songRevision.id);
    await service.__testing.settle();
    expect((await store.getProject(fork.id)).songRevision.status).toBe('review');
  });

  it('recovers stranded retime.status = running when no alignment job is active', async () => {
    const fork = await createForkWithRevision({
      status: 'selected',
      baseline: { cues: [], scenes: [] },
      retime: { status: 'running', error: null },
    });

    setDeps({ getActiveLyricAlignJobId: () => null });
    const recovered = await service.recoverInterruptedSongRevisions();
    expect(recovered).toBeGreaterThanOrEqual(1);

    const updated = await store.getProject(fork.id);
    expect(updated.songRevision.status).toBe('selected');
    expect(updated.songRevision.retime.status).toBe('failed');
    expect(updated.songRevision.retime.error).toMatch(/interrupted by a server restart/i);
  });

  it('does not touch genuinely active in-flight generation or active retime jobs', async () => {
    const genFork = await createForkWithRevision({ status: 'draft' });
    const entered = Promise.withResolvers();
    const held = Promise.withResolvers();
    setDeps({
      generate: async (_fields, opts) => {
        await opts.onSubmitted(['take-live']);
        entered.resolve();
        await held.promise;
        return { songId: 'take-live', filename: 'take-live.m4a' };
      },
    });
    await service.generateSongRevision(genFork.id, genFork.songRevision.id);
    await entered.promise;

    const retimeFork = await createForkWithRevision({
      status: 'selected',
      baseline: { cues: [], scenes: [] },
      retime: { status: 'running', error: null },
    });
    setDeps({ getActiveLyricAlignJobId: (id) => (id === retimeFork.id ? 'live-align-job' : null) });

    await service.recoverInterruptedSongRevisions();
    expect((await store.getProject(genFork.id)).songRevision.status).toBe('generating');
    expect((await store.getProject(retimeFork.id)).songRevision.retime.status).toBe('running');

    // Read-time reconciliation also leaves active jobs alone.
    const readGen = await service.reconcileInterruptedSongRevision(await store.getProject(genFork.id));
    const readRetime = await service.reconcileInterruptedSongRevision(await store.getProject(retimeFork.id));
    expect(readGen.songRevision.status).toBe('generating');
    expect(readRetime.songRevision.retime.status).toBe('running');

    held.resolve();
    await service.__testing.settle();
    expect((await store.getProject(genFork.id)).songRevision.status).toBe('review');
  });

  it('reconciles stranded generating and retime states on project read via presentProjectForRead', async () => {
    const genFork = await createForkWithRevision({
      status: 'generating',
      submitted: true,
      songIds: ['take-x'],
      candidates: [],
    });
    const retimeFork = await createForkWithRevision({
      status: 'selected',
      baseline: { cues: [], scenes: [] },
      retime: { status: 'running', error: null },
    });

    setDeps({ getActiveLyricAlignJobId: () => null });
    const presentedGen = await presentProjectForRead(await store.getProject(genFork.id));
    const presentedRetime = await presentProjectForRead(await store.getProject(retimeFork.id));

    expect(presentedGen.songRevision.status).toBe('failed');
    expect(presentedGen.songRevision.error).toMatch(/song IDs were captured/i);
    expect((await store.getProject(genFork.id)).songRevision.status).toBe('failed');

    expect(presentedRetime.songRevision.retime.status).toBe('failed');
    expect(presentedRetime.songRevision.retime.error).toMatch(/interrupted by a server restart/i);
    expect((await store.getProject(retimeFork.id)).songRevision.retime.status).toBe('failed');
  });

  it('unblocks direct saveSongRevision and selectSongRevision on stranded generating state without a prior read', async () => {
    const forkForSelect = await createForkWithRevision({
      status: 'generating',
      submitted: true,
      songIds: ['take-a'],
      candidates: [{ songId: 'take-a', filename: 'take-a.m4a' }],
    });
    setDeps();
    const selected = await service.selectSongRevision(forkForSelect.id, forkForSelect.songRevision.id, 'take-a');
    expect(selected.project.songRevision.status).toBe('selected');

    const forkForSave = await createForkWithRevision({
      status: 'generating',
      submitted: true,
      songIds: [],
      candidates: [],
    });
    const saved = await service.saveSongRevision(forkForSave.id, { ...fields, title: 'Fresh draft' });
    expect(saved.project.songRevision.status).toBe('draft');
    expect(saved.project.songRevisionHistory.at(-1).status).toBe('failed');
  });
});
