import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

vi.mock('../../lib/paths.js', async (importOriginal) => {
  const { makePathsProxy, lazyTempDataRoot } = await import('../../lib/mockPathsDataRoot.js');
  return makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-twin-derived-sync-') });
});
vi.mock('../genome.js', () => ({ getGenomeSummary: vi.fn() }));
vi.mock('../mortalLoomStore.js', () => ({ mlArrayIfEnabled: vi.fn(async () => null), mlGetProfileIfEnabled: vi.fn(async () => null) }));

const { cleanupTempDataRoots } = await import('../../lib/mockPathsDataRoot.js');
const { atomicWrite, PATHS } = await import('../../lib/fileUtils.js');
const { getGenomeSummary } = await import('../genome.js');
const { applyDigitalTwinRemote, getDigitalTwinSnapshot } = await import('./digital-twin-sync.js');
const { deriveChronotype, getChronotype, updateChronotypeBehavioral } = await import('../identity/chronotype.js');
const { deriveLongevity, getLongevity } = await import('../identity/longevity.js');
const { CHRONOTYPE_FILE, LONGEVITY_FILE, GOALS_FILE, IDENTITY_FILE } = await import('../identity/store.js');
const { meatspaceEvents } = await import('../meatspace/meatspaceEvents.js');

const earlier = '2026-01-01T00:00:00.000Z';
const later = '2026-01-02T00:00:00.000Z';
const genome = {
  uploaded: true,
  savedMarkers: Object.fromEntries([
    ['rs4753426', 'concern'],
    ['rs762551', 'concern'],
    ['rs2802292', 'beneficial'],
    ['rs1333049', 'concern'],
  ].map(([rsid, status]) => [rsid, { rsid, status, genotype: 'GG' }])),
};
const readJSON = async (path) => JSON.parse(await readFile(path, 'utf8'));

beforeEach(async () => {
  await rm(PATHS.digitalTwin, { recursive: true, force: true });
  await rm(join(PATHS.data, 'insights'), { recursive: true, force: true });
  await rm(PATHS.runs, { recursive: true, force: true });
  await mkdir(PATHS.digitalTwin, { recursive: true });
  getGenomeSummary.mockReset().mockResolvedValue({ uploaded: false });
});
afterEach(() => vi.useRealTimers());
afterAll(cleanupTempDataRoots);

describe('derived Digital Twin peer sync', () => {
  it.skipIf(process.platform === 'win32')('rewrites peer identity and observed evidence with owner-only permissions', async () => {
    const chronotypeObservedFile = join(PATHS.digitalTwin, 'chronotype-observed.json');
    const tasteObservedFile = join(PATHS.digitalTwin, 'taste-observed.json');
    const files = [IDENTITY_FILE, CHRONOTYPE_FILE, LONGEVITY_FILE, chronotypeObservedFile, tasteObservedFile];
    for (const file of files) {
      await writeFile(file, '{}');
      await chmod(file, 0o644);
    }
    await expect(applyDigitalTwinRemote({
      identity: { name: 'Example Twin', updatedAt: later },
      chronotype: { derivedAt: later, behavioralData: { preferredWakeTime: '10:00' } },
      longevity: { derivedAt: later, lifeExpectancy: { adjusted: 80 } },
      chronotypeObserved: { derivedAt: later, sampleSize: 8 },
      tasteObserved: { derivedAt: later, windows: { month: { listen: { total: 4 } } } },
    })).resolves.toEqual({ applied: true, count: 5 });
    for (const file of files) expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it('replaces newer idle defaults with coherent genome-derived snapshots and preserves the change event', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(earlier);
    getGenomeSummary.mockResolvedValue(genome);
    const chronotype = await updateChronotypeBehavioral({ preferredWakeTime: '10:00' });
    const longevity = await deriveLongevity('2000-01-01');

    await rm(CHRONOTYPE_FILE);
    await rm(LONGEVITY_FILE);
    vi.setSystemTime(later);
    getGenomeSummary.mockResolvedValue({ uploaded: false });
    await atomicWrite(GOALS_FILE, { birthDate: '2000-01-01' });
    const idleChronotype = await getChronotype();
    const idleLongevity = await getLongevity();
    expect(idleChronotype.type).toBe('intermediate');
    expect(idleLongevity.lifeExpectancy.adjusted).toBe(78.5);
    expect(idleLongevity.timeHorizons).toBeTruthy();

    const onLongevity = vi.fn();
    meatspaceEvents.on('death-clock:changed', onLongevity);
    try {
      await expect(applyDigitalTwinRemote({ chronotype, longevity })).resolves.toEqual({ applied: true, count: 2 });
      expect(await readJSON(CHRONOTYPE_FILE)).toEqual(chronotype);
      expect(await readJSON(LONGEVITY_FILE)).toEqual(longevity);
      expect(chronotype.recommendations.caffeineCutoff).toBe('12:00');
      expect(longevity.lifeExpectancy.adjusted).toBe(79.5);
      await expect(applyDigitalTwinRemote({ chronotype: idleChronotype, longevity: idleLongevity }))
        .resolves.toEqual({ applied: false, count: 0 });
      expect(onLongevity).toHaveBeenCalledOnce();
    } finally {
      meatspaceEvents.off('death-clock:changed', onLongevity);
    }
  });

  it('keeps the synced markers, or their erasure, when a machine without the genome derives again', async () => {
    getGenomeSummary.mockResolvedValue(genome);
    const populated = { chronotype: await deriveChronotype(), longevity: await deriveLongevity('2000-01-01') };

    getGenomeSummary.mockResolvedValue({ uploaded: false });
    const derived = { chronotype: await deriveChronotype(), longevity: await deriveLongevity('1990-01-01') };
    expect(derived.chronotype).toMatchObject({ geneticMarkers: populated.chronotype.geneticMarkers, caffeineMarkers: populated.chronotype.caffeineMarkers });
    expect(derived.longevity).toMatchObject({ longevityMarkers: populated.longevity.longevityMarkers, lifeExpectancy: populated.longevity.lifeExpectancy });

    // Deleted here, then derived again: a machine that still has the old records must not bring them back.
    await deriveChronotype({ withoutGenetics: true });
    await deriveLongevity(undefined, { withoutGenetics: true });
    await deriveChronotype();
    await deriveLongevity('1990-01-01');
    await applyDigitalTwinRemote(populated);
    expect((await getChronotype()).geneticMarkers).toEqual({});
    expect((await getLongevity()).longevityMarkers).toEqual({});
  });

  it('propagates a behavioral edit wholesale using the actual instant of each derivation', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime('2026-01-02T00:30:00.000Z');
    const original = await updateChronotypeBehavioral({ preferredWakeTime: '06:00', preferredSleepTime: '21:00' });
    vi.setSystemTime('2026-01-02T01:30:00.000Z');
    const edited = await updateChronotypeBehavioral({ preferredWakeTime: '10:00', preferredSleepTime: '01:00' });
    expect(edited.type).toBe('evening');
    expect(edited.scores.composite).toBe(1);

    await atomicWrite(CHRONOTYPE_FILE, { ...original, derivedAt: '2026-01-02T02:30:00+02:00' });
    await expect(applyDigitalTwinRemote({ chronotype: edited })).resolves.toEqual({ applied: true, count: 1 });
    expect(await getChronotype()).toEqual(edited);
  });

  it.each([
    ['chronotype', CHRONOTYPE_FILE, deriveChronotype],
    ['longevity', LONGEVITY_FILE, deriveLongevity],
  ])('serializes %s sync behind an in-flight local derivation', async (key, path, derive) => {
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    getGenomeSummary.mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      return genome;
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(earlier);
    const localWrite = derive();
    await started.promise;

    const signal = key === 'chronotype' ? { geneticMarkers: { clockGene: {} } } : { longevityMarkers: { foxo3a: {} } };
    const remote = { derivedAt: later, ...signal };
    let sync;
    try {
      // A separate published file proves the sync has started while the derive is blocked.
      const identity = { updatedAt: later };
      sync = applyDigitalTwinRemote({ identity, [key]: remote });
      await vi.waitFor(async () => expect(await readJSON(IDENTITY_FILE)).toEqual(identity));
      await expect(readJSON(path)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      release.resolve();
      await Promise.all([localWrite, sync]);
    }
    expect(await readJSON(path)).toEqual(remote);
  });

  it('rejects a behavioral edit on unreadable storage and leaves the bytes intact', async () => {
    await writeFile(CHRONOTYPE_FILE, '{');
    await expect(updateChronotypeBehavioral({ preferredWakeTime: '10:00' }))
      .rejects.toMatchObject({ code: 'UNREADABLE_STORE' });
    expect(await readFile(CHRONOTYPE_FILE, 'utf8')).toBe('{');
  });

  it('propagates a newer genetics erasure to a peer and never resurrects peer markers (both directions)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(earlier);
    getGenomeSummary.mockResolvedValue(genome);
    await deriveChronotype();
    await deriveLongevity('2000-01-01');
    const peer = { chronotype: await readJSON(CHRONOTYPE_FILE), longevity: await readJSON(LONGEVITY_FILE) };
    expect(Object.keys(peer.longevity.longevityMarkers).length).toBeGreaterThan(0);

    vi.setSystemTime(later);
    await deriveChronotype({ withoutGenetics: true });
    await deriveLongevity(undefined, { withoutGenetics: true });
    const cleared = { chronotype: await readJSON(CHRONOTYPE_FILE), longevity: await readJSON(LONGEVITY_FILE) };
    expect(cleared.chronotype.geneticsClearedAt).toBe(later);
    expect(cleared.longevity.geneticsClearedAt).toBe(later);

    // Deleting machine pulls the stale peer: local erasure survives.
    await applyDigitalTwinRemote(peer);
    expect(await readJSON(CHRONOTYPE_FILE)).toEqual(cleared.chronotype);
    expect(await readJSON(LONGEVITY_FILE)).toEqual(cleared.longevity);

    // Peer pulls the erased snapshot: erasure wins over its populated record.
    await writeFile(CHRONOTYPE_FILE, JSON.stringify(peer.chronotype));
    await writeFile(LONGEVITY_FILE, JSON.stringify(peer.longevity));
    await applyDigitalTwinRemote(cleared);
    expect(await readJSON(CHRONOTYPE_FILE)).toEqual(cleared.chronotype);
    expect(await readJSON(LONGEVITY_FILE)).toEqual(cleared.longevity);
  });

  it('propagates observedClearedAt for observed taste and chronotype in both directions without resurrecting stale prose', async () => {
    const tasteFile = join(PATHS.digitalTwin, 'taste-observed.json');
    const chronoFile = join(PATHS.digitalTwin, 'chronotype-observed.json');
    const stalePeer = {
      tasteObserved: {
        source: 'observed',
        derivedAt: earlier,
        windows: { month: { listen: { total: 9 }, watch: { total: 0 } } },
        interpretation: { text: 'Stale interpretation', generatedAt: earlier },
      },
      chronotypeObserved: { source: 'observed', derivedAt: earlier, sampleSize: 14, observedType: 'evening' },
    };
    const cleared = {
      tasteObserved: {
        source: 'observed',
        derivedAt: later,
        observedClearedAt: later,
        windows: { month: { listen: { total: 0 }, watch: { total: 0 } } },
      },
      chronotypeObserved: {
        source: 'observed',
        derivedAt: later,
        observedClearedAt: later,
        sampleSize: 0,
        observedType: null,
      },
    };

    // Deleting machine pulls the stale peer: erasure survives.
    await writeFile(tasteFile, JSON.stringify(cleared.tasteObserved));
    await writeFile(chronoFile, JSON.stringify(cleared.chronotypeObserved));
    await expect(applyDigitalTwinRemote(stalePeer)).resolves.toEqual({ applied: false, count: 0 });
    expect(await readJSON(tasteFile)).toEqual(cleared.tasteObserved);
    expect(await readJSON(chronoFile)).toEqual(cleared.chronotypeObserved);

    // Stale peer pulls the erased snapshot: erasure clears populated rollups and prose.
    await writeFile(tasteFile, JSON.stringify(stalePeer.tasteObserved));
    await writeFile(chronoFile, JSON.stringify(stalePeer.chronotypeObserved));
    await expect(applyDigitalTwinRemote(cleared)).resolves.toEqual({ applied: true, count: 2 });
    expect(await readJSON(tasteFile)).toEqual(cleared.tasteObserved);
    expect(await readJSON(chronoFile)).toEqual(cleared.chronotypeObserved);
  });

  async function seedLocalGenomeDerivedCopies(chronotype, longevity) {
    const snapshotsDir = join(PATHS.digitalTwin, 'snapshots');
    const snapshotId = 'snap-genome-1';
    const snapshotFile = join(snapshotsDir, `${snapshotId}.json`);
    const indexFile = join(snapshotsDir, 'index.json');
    const narrativeFile = join(PATHS.data, 'insights', 'narrative.json');
    const narrativeRunDir = join(PATHS.runs, 'run-insights-1');
    const otherRunDir = join(PATHS.runs, 'run-other-1');

    const meta = {
      id: snapshotId,
      label: 'Pre-erasure',
      createdAt: earlier,
      dataHash: 'deadbeef00000000',
      sizeBytes: 512,
      summary: { genomeMarkers: 4 },
    };
    const snapshot = {
      ...meta,
      data: {
        'chronotype.json': chronotype,
        'longevity.json': longevity,
        'goals.json': {
          birthDate: '2000-01-01',
          lifeExpectancy: longevity.lifeExpectancy,
          timeHorizons: longevity.timeHorizons,
        },
        'identity.json': {
          sections: {
            genome: { status: 'available', label: 'Genome', updatedAt: earlier },
            longevity: { status: 'available', label: 'Longevity', updatedAt: earlier },
          },
        },
      },
    };
    await mkdir(snapshotsDir, { recursive: true });
    await writeFile(snapshotFile, JSON.stringify(snapshot));
    await writeFile(indexFile, JSON.stringify({ snapshots: [meta] }));
    await mkdir(join(PATHS.data, 'insights'), { recursive: true });
    await writeFile(narrativeFile, JSON.stringify({ generatedAt: earlier, text: 'Genetic cross-domain narrative' }));
    await mkdir(narrativeRunDir, { recursive: true });
    await writeFile(join(narrativeRunDir, 'metadata.json'), JSON.stringify({ source: 'insights-narrative' }));
    await mkdir(otherRunDir, { recursive: true });
    await writeFile(join(otherRunDir, 'metadata.json'), JSON.stringify({ source: 'other-source' }));

    return { snapshotFile, indexFile, narrativeFile, narrativeRunDir, otherRunDir };
  }

  it.each(['chronotype', 'longevity'])('scrubs Time Capsule snapshots, clears narrative.json, and purges insights-narrative runs when %s advances geneticsClearedAt', async (key) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(earlier);
    getGenomeSummary.mockResolvedValue(genome);
    const populatedChrono = await deriveChronotype();
    const populatedLongevity = await deriveLongevity('2000-01-01');

    vi.setSystemTime(later);
    const clearedChrono = await deriveChronotype({ withoutGenetics: true });
    const clearedLongevity = await deriveLongevity(undefined, { withoutGenetics: true });

    // Restore Machine B to pre-erasure state with local snapshots, narrative, and legacy runs.
    await writeFile(CHRONOTYPE_FILE, JSON.stringify(populatedChrono));
    await writeFile(LONGEVITY_FILE, JSON.stringify(populatedLongevity));
    const { snapshotFile, indexFile, narrativeFile, narrativeRunDir, otherRunDir } =
      await seedLocalGenomeDerivedCopies(populatedChrono, populatedLongevity);

    const payload = key === 'chronotype' ? { chronotype: clearedChrono } : { longevity: clearedLongevity };
    await expect(applyDigitalTwinRemote(payload)).resolves.toEqual({ applied: true, count: 1 });

    const scrubbed = await readJSON(snapshotFile);
    expect(scrubbed.data['chronotype.json'].geneticMarkers).toEqual({});
    expect(scrubbed.data['chronotype.json'].caffeineMarkers).toEqual({});
    expect(scrubbed.data['longevity.json'].longevityMarkers).toEqual({});
    expect(scrubbed.data['longevity.json'].cardiovascularMarkers).toEqual({});
    expect(scrubbed.data['longevity.json'].lifeExpectancy.longevityAdjustment).toBe(0);
    expect(scrubbed.data['longevity.json'].lifeExpectancy.cardiovascularAdjustment).toBe(0);
    expect(scrubbed.data['goals.json'].lifeExpectancy).toBeNull();
    expect(scrubbed.data['goals.json'].timeHorizons).toBeNull();
    expect(scrubbed.data['identity.json'].sections.genome.status).toBe('unavailable');
    expect(scrubbed.summary.genomeMarkers).toBe(0);
    expect((await readJSON(indexFile)).snapshots[0].summary.genomeMarkers).toBe(0);

    await expect(stat(narrativeFile)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(narrativeRunDir)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(otherRunDir)).resolves.toBeTruthy();
  });

  it('does not scrub snapshots, narrative.json, or runs on routine updates or already-applied geneticsClearedAt', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(earlier);
    getGenomeSummary.mockResolvedValue(genome);
    const populatedChrono = await deriveChronotype();
    const populatedLongevity = await deriveLongevity('2000-01-01');

    // Routine non-erasure update (no geneticsClearedAt): local copies stay intact.
    const copiesA = await seedLocalGenomeDerivedCopies(populatedChrono, populatedLongevity);
    const routineChrono = { ...populatedChrono, derivedAt: later, behavioralData: { preferredWakeTime: '08:00' } };
    const routineLongevity = { ...populatedLongevity, derivedAt: later };
    await expect(applyDigitalTwinRemote({ chronotype: routineChrono, longevity: routineLongevity }))
      .resolves.toEqual({ applied: true, count: 2 });
    expect((await readJSON(copiesA.snapshotFile)).data['chronotype.json'].geneticMarkers).toEqual(populatedChrono.geneticMarkers);
    expect((await readJSON(copiesA.snapshotFile)).summary.genomeMarkers).toBe(4);
    expect(await readJSON(copiesA.narrativeFile)).toMatchObject({ text: 'Genetic cross-domain narrative' });
    await expect(stat(copiesA.narrativeRunDir)).resolves.toBeTruthy();

    // Idempotent re-sync of an already-applied geneticsClearedAt, and a later behavioral
    // edit carrying the same geneticsClearedAt, must not re-trigger erasure cleanup.
    vi.setSystemTime(later);
    const clearedChrono = await deriveChronotype({ withoutGenetics: true });
    const clearedLongevity = await deriveLongevity(undefined, { withoutGenetics: true });
    const copiesB = await seedLocalGenomeDerivedCopies(populatedChrono, populatedLongevity);

    await expect(applyDigitalTwinRemote({ chronotype: clearedChrono, longevity: clearedLongevity }))
      .resolves.toEqual({ applied: false, count: 0 });
    const behavioralAfterClear = {
      ...clearedChrono,
      derivedAt: '2026-01-03T00:00:00.000Z',
      behavioralData: { preferredWakeTime: '09:30' },
    };
    await expect(applyDigitalTwinRemote({ chronotype: behavioralAfterClear }))
      .resolves.toEqual({ applied: true, count: 1 });

    expect((await readJSON(copiesB.snapshotFile)).data['chronotype.json'].geneticMarkers).toEqual(populatedChrono.geneticMarkers);
    expect((await readJSON(copiesB.snapshotFile)).summary.genomeMarkers).toBe(4);
    expect(await readJSON(copiesB.narrativeFile)).toMatchObject({ text: 'Genetic cross-domain narrative' });
    await expect(stat(copiesB.narrativeRunDir)).resolves.toBeTruthy();
  });
});

describe('retired Digital Twin feedback key on sync', () => {
  it('ignores an older peer feedback payload and never writes feedback.json', async () => {
    const feedbackFile = join(PATHS.digitalTwin, 'feedback.json');
    await expect(applyDigitalTwinRemote({
      identity: { name: 'Example Twin', updatedAt: later },
      feedback: {
        version: '1.0.0',
        entries: [{ id: 'fb-peer', contentType: 'test_response', validation: 'sounds_like_me', contentSnippet: 'peer text', createdAt: later }],
        stats: { totalFeedback: 1, soundsLikeMe: 1, doesntSoundLikeMe: 0 },
        documentWeightAdjustments: {},
        lastCalculatedAt: later,
      },
    })).resolves.toMatchObject({ applied: true });
    await expect(stat(feedbackFile)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await readJSON(IDENTITY_FILE)).name).toBe('Example Twin');
  });

  it('never sends feedback in the outbound snapshot', async () => {
    await writeFile(join(PATHS.digitalTwin, 'feedback.json'), JSON.stringify({ version: '1.0.0', entries: [] }));
    const { data } = await getDigitalTwinSnapshot();
    expect(data).not.toHaveProperty('feedback');
  });
});
