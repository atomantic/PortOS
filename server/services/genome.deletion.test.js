import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

vi.mock('../lib/paths.js', async importOriginal => {
  const { makePathsProxy, lazyTempDataRoot } = await import('../lib/mockPathsDataRoot.js');
  return makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-genome-deletion-') });
});
vi.mock('../lib/fileUtils.js', async importOriginal => {
  const actual = await importOriginal();
  return {
    ...actual,
    readJSONFileStrict: vi.fn(actual.readJSONFileStrict),
    tryReadFile: vi.fn(actual.tryReadFile),
    unlinkGuarded: vi.fn(actual.unlinkGuarded),
  };
});
vi.mock('./mortalLoomStore.js', () => ({
  isMortalLoomEnabled: vi.fn(async () => false),
  mlArrayIfEnabled: vi.fn(async () => null),
  mlGetProfileIfEnabled: vi.fn(async () => null),
}));

const { cleanupTempDataRoots } = await import('../lib/mockPathsDataRoot.js');
const { PATHS, atomicWrite, readJSONFileStrict, tryReadFile, unlinkGuarded } = await import('../lib/fileUtils.js');
const { holdsBackupAssetPublication, acquireBackupSnapshotCut } = await import('../lib/backupSnapshotBoundary.js');
const { deleteGenome, deleteMarker, getGenomeSummary, getSnpIndex, saveMarker, scanCuratedMarkers } = await import('./genome.js');
const { deriveChronotype, getChronotype } = await import('./identity/chronotype.js');
const { deriveLongevity, getLongevity } = await import('./identity/longevity.js');
const { CHRONOTYPE_FILE, LONGEVITY_FILE, GOALS_FILE, SSA_BASELINE_LIFE_EXPECTANCY } = await import('./identity/store.js');
const { mergeChronotype, mergeLongevity } = await import('../lib/digitalTwin/syncMerge.js');
const { getCrossDomainNarrative } = await import('./insightsService.js');
const { createSnapshot, getSnapshot, listSnapshots } = await import('./timeCapsule.js');
const { meatspaceEvents } = await import('./meatspace/meatspaceEvents.js');

const readJSON = async path => JSON.parse(await readFile(path, 'utf8'));
const behavioralData = { preferredWakeTime: '06:00', preferredSleepTime: '22:00', notes: 'Synthetic preference' };
const insightsDir = () => join(PATHS.data, 'insights');
const narrativeFile = () => join(insightsDir(), 'narrative.json');
const snapshotsDir = () => join(PATHS.digitalTwin, 'snapshots');
const snapshotsIndexFile = () => join(snapshotsDir(), 'index.json');
let originalGoals;

beforeEach(async () => {
  await rm(PATHS.digitalTwin, { recursive: true, force: true });
  await mkdir(PATHS.digitalTwin, { recursive: true });
  await rm(PATHS.meatspace, { recursive: true, force: true });
  await mkdir(PATHS.meatspace, { recursive: true });
  await rm(insightsDir(), { recursive: true, force: true });
  originalGoals = {
    birthDate: '2000-01-01',
    goals: [{ id: 'synthetic-goal', title: 'Learn an instrument', status: 'active' }],
    lifeExpectancy: { adjusted: 87.5, longevityAdjustment: 5, cardiovascularAdjustment: 4 },
    timeHorizons: { yearsRemaining: 60 },
    updatedAt: '2026-01-01T00:00:00.000Z'
  };
  await atomicWrite(GOALS_FILE, originalGoals);
  await atomicWrite(CHRONOTYPE_FILE, { behavioralData });
  await atomicWrite(join(PATHS.meatspace, 'genome-raw.txt'), 'rs4753426\t11\t1\tGG\n');
  await atomicWrite(join(PATHS.meatspace, 'genome.json'), {
    uploaded: true,
    filename: 'synthetic-23andme-export.txt',
    snpCount: 4,
    build: 'Build 37',
    savedMarkers: Object.fromEntries([
      ['rs4753426', 'concern'], ['rs762551', 'concern'],
      ['rs2802292', 'beneficial'], ['rs1333049', 'concern']
    ].map(([rsid, status]) => [rsid, { rsid, genotype: 'GG', status, notes: `note-${rsid}` }]))
  });
  await deriveChronotype();
  await deriveLongevity();
});
afterAll(cleanupTempDataRoots);

describe('genome deletion erases derived identity', () => {
  it('persists marker-free scores and recommendations, preserving behavioral inputs and goals', async () => {
    expect((await getChronotype()).recommendations.lastMealCutoff).toBe('19:00');
    expect((await getLongevity()).longevityScore).not.toBe(0);
    expect((await getLongevity()).cardiovascularRisk).not.toBe(0);
    expect((await getSnpIndex()).size).toBe(1);
    const onLongevity = vi.fn(() => expect(holdsBackupAssetPublication()).toBe(true));
    meatspaceEvents.on('death-clock:changed', onLongevity);
    try {
      await expect(deleteGenome()).resolves.toEqual({ success: true });
    } finally {
      meatspaceEvents.off('death-clock:changed', onLongevity);
    }
    expect(onLongevity).toHaveBeenCalledOnce();
    expect(await getGenomeSummary()).toEqual({ uploaded: false });
    expect(await getSnpIndex()).toBeNull();
    const chronotype = await getChronotype();
    expect(chronotype).toMatchObject({
      geneticMarkers: {}, caffeineMarkers: {}, behavioralData,
      type: 'morning', confidence: 0.3,
      scores: { genetic: 0, behavioral: -0.75, composite: -0.75 },
      recommendations: { caffeineCutoff: '14:00', lastMealCutoff: '20:30' }
    });
    expect(Object.keys(chronotype.geneticMarkers)).toHaveLength(0);
    expect(Object.keys(chronotype.caffeineMarkers)).toHaveLength(0);
    expect(await readJSON(CHRONOTYPE_FILE)).toEqual(chronotype);
    const longevity = await getLongevity();
    expect(longevity).toMatchObject({
      longevityMarkers: {}, cardiovascularMarkers: {}, longevityScore: 0,
      cardiovascularRisk: 0, confidence: 0,
      lifeExpectancy: { adjusted: 78.5, longevityAdjustment: 0, cardiovascularAdjustment: 0 }
    });
    expect(Object.keys(longevity.longevityMarkers)).toHaveLength(0);
    expect(Object.keys(longevity.cardiovascularMarkers)).toHaveLength(0);
    expect((await readJSON(LONGEVITY_FILE)).lifeExpectancy).toEqual(longevity.lifeExpectancy);
    const goalsAfter = await readJSON(GOALS_FILE);
    // The document clock advances so the clears win a peer's metadata LWW merge.
    expect(Date.parse(goalsAfter.updatedAt)).toBeGreaterThan(Date.parse(originalGoals.updatedAt));
    expect(goalsAfter).toEqual({ ...originalGoals, lifeExpectancy: null, timeHorizons: null, updatedAt: goalsAfter.updatedAt });
    // A repeated deletion must also succeed when the raw files are already gone.
    await expect(deleteGenome()).resolves.toEqual({ success: true });
    expect((await getChronotype()).behavioralData).toEqual(behavioralData);
  });

  it.each([
    ['genome', { sex: 'male', sexSource: 'genome' }, { sex: undefined, sexSource: undefined }],
    ['manual', { sex: 'female', sexSource: 'manual' }, { sex: 'female', sexSource: 'manual' }],
  ])('handles %s-sourced MeatSpace sex on deletion', async (_label, stored, expected) => {
    const configFile = join(PATHS.meatspace, 'config.json');
    await atomicWrite(configFile, { birthDate: '2000-01-01', ...stored });
    await deleteGenome();
    const config = await readJSON(configFile);
    expect(config.sex).toBe(expected.sex);
    expect(config.sexSource).toBe(expected.sexSource);
    expect(config.birthDate).toBe('2000-01-01');
  });

  it('refuses success when the raw genome cannot be removed', async () => {
    const rawFile = join(PATHS.meatspace, 'genome-raw.txt');
    await rm(rawFile);
    await mkdir(rawFile);
    await expect(deleteGenome()).rejects.toThrow();
    expect((await getGenomeSummary()).uploaded).toBe(true);
    await rm(rawFile, { recursive: true });
  });

  it.each([
    ['marker save', () => saveMarker({ rsid: 'rs4753426', name: 'Synthetic marker', category: 'test' })],
    ['curated scan', scanCuratedMarkers],
  ])('rejects a %s that read the raw genome before deletion', async (_label, mutate) => {
    // Reset the cache first, then reinstate the synthetic fixture on disk so
    // the mutation opens a cold read that can finish after genome deletion.
    const rawFile = join(PATHS.meatspace, 'genome-raw.txt');
    const metaFile = join(PATHS.meatspace, 'genome.json');
    const [raw, meta] = await Promise.all([readFile(rawFile, 'utf8'), readJSON(metaFile)]);
    await deleteGenome();
    await atomicWrite(rawFile, raw);
    await atomicWrite(metaFile, meta);

    const opened = Promise.withResolvers();
    const finish = Promise.withResolvers();
    tryReadFile.mockImplementationOnce(async path => {
      const content = await readFile(path, 'utf8');
      opened.resolve();
      await finish.promise;
      return content;
    });

    const mutation = mutate();
    try {
      await opened.promise;
      await expect(deleteGenome()).resolves.toEqual({ success: true });
    } finally {
      finish.resolve();
      await mutation;
    }
    await expect(mutation).resolves.toEqual({ error: expect.stringMatching(/No genome data uploaded/) });
    await expect(getGenomeSummary()).resolves.toEqual({ uploaded: false });
    await expect(getSnpIndex()).resolves.toBeNull();
    expect(existsSync(metaFile)).toBe(false);
  });

  it('retains the source genome when a derived snapshot cannot be written', async () => {
    await rm(LONGEVITY_FILE);
    await mkdir(LONGEVITY_FILE);
    await expect(deleteGenome()).rejects.toThrow();
    expect((await getGenomeSummary()).uploaded).toBe(true);
    expect(await readFile(join(PATHS.meatspace, 'genome-raw.txt'), 'utf8')).toContain('rs4753426');
    expect(await readJSON(GOALS_FILE)).toEqual(originalGoals);
  });

  it('reports a derived-store read failure instead of replacing behavioral data with defaults', async () => {
    await writeFile(CHRONOTYPE_FILE, '{broken');
    await expect(deleteGenome()).rejects.toMatchObject({ code: 'UNREADABLE_STORE' });
    expect(await readFile(CHRONOTYPE_FILE, 'utf8')).toBe('{broken');
    expect((await getGenomeSummary()).uploaded).toBe(true);
    expect(await readFile(join(PATHS.meatspace, 'genome-raw.txt'), 'utf8')).toContain('rs4753426');
  });

  it('removes insights/narrative.json and strips genome markers from existing Time Capsule snapshots', async () => {
    await atomicWrite(narrativeFile(), {
      text: 'Your genome markers (rs4753426, rs2802292) correlate with evening preferences.',
      previousText: 'Prior narrative mentioning rs762551.',
      generatedAt: '2026-01-02T00:00:00.000Z',
      previousGeneratedAt: '2026-01-01T00:00:00.000Z',
      model: 'example-model'
    });

    // Create a current-format snapshot while genome is uploaded.
    const recent = await createSnapshot('post-upload');
    expect(recent.summary.genomeMarkers).toBe(4);
    const recentBefore = await getSnapshot(recent.id);
    expect(recentBefore.data['genome.json'].savedMarkers).toBeUndefined();
    expect(recentBefore.data['genome.json'].filename).toBeUndefined();
    // New snapshots never carry raw SNP marker maps (#23786).
    expect(recentBefore.data['chronotype.json'].geneticMarkers).toBeUndefined();
    expect(recentBefore.data['longevity.json'].longevityMarkers).toBeUndefined();

    // Seed a legacy snapshot retaining full genome.json with savedMarkers and upload filename.
    const legacyId = '11111111-2222-3333-4444-555555555555';
    const legacyData = {
      'genome.json': {
        uploaded: true,
        filename: 'legacy-23andme-export.txt',
        savedMarkers: {
          rs4753426: { rsid: 'rs4753426', genotype: 'GG', status: 'concern', notes: 'legacy-note' }
        }
      },
      'chronotype.json': await readJSON(CHRONOTYPE_FILE),
      'longevity.json': await readJSON(LONGEVITY_FILE),
      'goals.json': originalGoals,
      'identity.json': { name: 'Example Twin' }
    };
    const legacyDataString = JSON.stringify(legacyData);
    const legacyMeta = {
      id: legacyId,
      label: 'legacy-with-genome',
      description: '',
      createdAt: '2026-01-01T00:00:00.000Z',
      dataHash: createHash('sha256').update(legacyDataString).digest('hex').slice(0, 16),
      sizeBytes: Buffer.byteLength(legacyDataString, 'utf-8'),
      summary: {
        documentCount: 0,
        enabledDocuments: 0,
        markdownFiles: 0,
        goalsCount: 1,
        storiesCount: 0,
        genomeMarkers: 1,
        hasIdentity: true,
        testHistoryCount: 0,
        traits: null,
        confidenceScores: null
      }
    };
    await atomicWrite(join(snapshotsDir(), `${legacyId}.json`), { ...legacyMeta, data: legacyData });
    const preIndex = await readJSON(snapshotsIndexFile());
    preIndex.snapshots.push(legacyMeta);
    await atomicWrite(snapshotsIndexFile(), preIndex);

    await expect(deleteGenome()).resolves.toEqual({ success: true });

    // Narrative cache is removed idempotently.
    expect(existsSync(narrativeFile())).toBe(false);
    expect(await getCrossDomainNarrative()).toEqual({ available: false, reason: 'not_generated' });

    // Both snapshots are stripped on disk and refreshed in snapshots/index.json.
    const listed = await listSnapshots();
    expect(listed.map(s => s.id)).toEqual([recent.id, legacyId]);

    for (const id of [recent.id, legacyId]) {
      const snap = await getSnapshot(id);
      const indexEntry = listed.find(s => s.id === id);
      const serializedData = JSON.stringify(snap.data);
      const expectedHash = createHash('sha256').update(serializedData).digest('hex').slice(0, 16);
      const expectedSize = Buffer.byteLength(serializedData, 'utf-8');

      expect(snap.data['genome.json']).toBeUndefined();
      expect(snap.data['chronotype.json'].geneticMarkers).toEqual({});
      expect(snap.data['chronotype.json'].caffeineMarkers).toEqual({});
      expect(snap.data['chronotype.json'].behavioralData).toEqual(behavioralData);
      expect(snap.data['longevity.json'].longevityMarkers).toEqual({});
      expect(snap.data['longevity.json'].cardiovascularMarkers).toEqual({});
      expect(snap.data['goals.json'].lifeExpectancy).toBeNull();
      expect(snap.data['goals.json'].timeHorizons).toBeNull();
      expect(snap.data['goals.json'].goals).toEqual(originalGoals.goals);
      expect(snap.data['goals.json'].birthDate).toBe(originalGoals.birthDate);

      expect(snap.summary.genomeMarkers).toBe(0);
      expect(snap.dataHash).toBe(expectedHash);
      expect(snap.sizeBytes).toBe(expectedSize);
      expect(indexEntry.summary.genomeMarkers).toBe(0);
      expect(indexEntry.dataHash).toBe(expectedHash);
      expect(indexEntry.sizeBytes).toBe(expectedSize);

      const rawSnapshotText = await readFile(join(snapshotsDir(), `${id}.json`), 'utf8');
      expect(rawSnapshotText).not.toContain('rs4753426');
      expect(rawSnapshotText).not.toContain('rs762551');
      expect(rawSnapshotText).not.toContain('rs2802292');
      expect(rawSnapshotText).not.toContain('rs1333049');
      expect(rawSnapshotText).not.toContain('legacy-23andme-export.txt');
      expect(rawSnapshotText).not.toContain('synthetic-23andme-export.txt');
      expect(rawSnapshotText).not.toContain('legacy-note');
    }

    // Repeated deletion remains idempotent with narrative absent and snapshots already clean.
    await expect(deleteGenome()).resolves.toEqual({ success: true });
    expect(existsSync(narrativeFile())).toBe(false);
  });

  it('retains the source genome if narrative.json cannot be removed', async () => {
    await mkdir(narrativeFile(), { recursive: true });
    await expect(deleteGenome()).rejects.toThrow();
    expect((await getGenomeSummary()).uploaded).toBe(true);
    expect(await readFile(join(PATHS.meatspace, 'genome-raw.txt'), 'utf8')).toContain('rs4753426');
  });

  it('retains the source genome if a Time Capsule snapshot is unreadable', async () => {
    await mkdir(snapshotsDir(), { recursive: true });
    await writeFile(join(snapshotsDir(), 'corrupt-snapshot.json'), '{broken');
    await expect(deleteGenome()).rejects.toMatchObject({ code: 'UNREADABLE_STORE' });
    expect((await getGenomeSummary()).uploaded).toBe(true);
    expect(await readFile(join(PATHS.meatspace, 'genome-raw.txt'), 'utf8')).toContain('rs4753426');
  });

  it.each(['existing snapshots', 'no snapshots directory'])('waits to collect a new snapshot during genome deletion with %s', async state => {
    const before = state === 'existing snapshots' ? await createSnapshot('before deletion') : null;
    const rawFile = join(PATHS.meatspace, 'genome-raw.txt');
    const metaFile = join(PATHS.meatspace, 'genome.json');
    const unlinkStarted = Promise.withResolvers();
    const resumeUnlink = Promise.withResolvers();
    const realUnlink = unlinkGuarded.getMockImplementation();
    unlinkGuarded.mockImplementation(async path => {
      if (path === rawFile) {
        unlinkStarted.resolve();
        await resumeUnlink.promise;
      }
      return realUnlink(path);
    });

    const deletion = deleteGenome();
    let pendingSnapshot;
    try {
      await Promise.race([unlinkStarted.promise, deletion]);
      expect(existsSync(metaFile)).toBe(true);
      if (before) expect((await getSnapshot(before.id)).data['genome.json']).toBeUndefined();

      readJSONFileStrict.mockClear();
      pendingSnapshot = createSnapshot('during deletion');
      // Let an unblocked index writer start collecting while the unlink is paused.
      await new Promise(resolve => setImmediate(resolve));
      expect(readJSONFileStrict.mock.calls.some(([path]) => path === metaFile)).toBe(false);
    } finally {
      resumeUnlink.resolve();
      await Promise.allSettled([deletion, pendingSnapshot]);
      unlinkGuarded.mockImplementation(realUnlink);
    }

    await expect(deletion).resolves.toEqual({ success: true });
    const { id } = await pendingSnapshot;
    const persisted = await getSnapshot(id);
    expect(persisted.data['genome.json']).toBeUndefined();
    expect(persisted.summary.genomeMarkers).toBe(0);
    expect((await listSnapshots()).find(snapshot => snapshot.id === id).summary.genomeMarkers).toBe(0);
  });

  it('defers narrative removal and Time Capsule snapshot stripping while a backup cut is active', async () => {
    await atomicWrite(narrativeFile(), { text: 'Narrative with rs4753426', previousText: null });
    const snap = await createSnapshot('cut-guarded');
    expect(snap.summary.genomeMarkers).toBe(4);

    const release = await acquireBackupSnapshotCut();
    let deletion;
    try {
      deletion = deleteGenome();
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(existsSync(narrativeFile())).toBe(true);
      expect((await getSnapshot(snap.id)).summary.genomeMarkers).toBe(4);
      expect((await listSnapshots())[0].summary.genomeMarkers).toBe(4);
    } finally {
      release();
    }

    await expect(deletion).resolves.toEqual({ success: true });
    expect(existsSync(narrativeFile())).toBe(false);
    expect((await getSnapshot(snap.id)).summary.genomeMarkers).toBe(0);
    expect((await listSnapshots())[0].summary.genomeMarkers).toBe(0);
  });

  it('purges pre-existing insights-narrative run directories while keeping unrelated runs', async () => {
    const narrativeRunDir = join(PATHS.runs, 'legacy-insights-run-1');
    const unrelatedRunDir = join(PATHS.runs, 'unrelated-devtools-run-1');
    await atomicWrite(join(narrativeRunDir, 'metadata.json'), { id: 'legacy-insights-run-1', source: 'insights-narrative' });
    await atomicWrite(join(narrativeRunDir, 'prompt.txt'), 'GENOME HEALTH MARKERS: APOE (e3/e4)');
    await atomicWrite(join(narrativeRunDir, 'output.txt'), 'Legacy narrative mentioning APOE e3/e4');
    await atomicWrite(join(unrelatedRunDir, 'metadata.json'), { id: 'unrelated-devtools-run-1', source: 'devtools' });
    await atomicWrite(join(unrelatedRunDir, 'prompt.txt'), 'Keep this run');

    await expect(deleteGenome()).resolves.toEqual({ success: true });

    expect(existsSync(narrativeRunDir)).toBe(false);
    expect(existsSync(unrelatedRunDir)).toBe(true);
  });
});

describe('individual marker deletion re-derives identity (#27600)', () => {
  it('re-derives chronotype when deleting a sleep or caffeine marker without rewriting longevity', async () => {
    const longevityBefore = await readJSON(LONGEVITY_FILE);
    expect((await getChronotype()).geneticMarkers.mtnr1b).toMatchObject({ rsid: 'rs4753426', genotype: 'GG' });
    expect((await getChronotype()).caffeineMarkers.cyp1a2).toMatchObject({ rsid: 'rs762551', genotype: 'GG' });
    expect((await getChronotype()).recommendations).toMatchObject({ lastMealCutoff: '19:00', caffeineCutoff: '12:00' });

    await expect(deleteMarker('rs4753426')).resolves.toEqual({ success: true });
    const afterSleepDelete = await readJSON(CHRONOTYPE_FILE);
    expect(afterSleepDelete.geneticMarkers).toEqual({});
    expect(afterSleepDelete.caffeineMarkers.cyp1a2).toMatchObject({ rsid: 'rs762551', genotype: 'GG' });
    expect(afterSleepDelete.recommendations).toMatchObject({ lastMealCutoff: '20:30', caffeineCutoff: '12:00' });
    expect(afterSleepDelete.geneticsClearedAt).toBeUndefined();
    expect(await readJSON(LONGEVITY_FILE)).toEqual(longevityBefore);

    await expect(deleteMarker('rs762551')).resolves.toEqual({ success: true });
    const afterCaffeineDelete = await readJSON(CHRONOTYPE_FILE);
    expect(afterCaffeineDelete.geneticMarkers).toEqual({});
    expect(afterCaffeineDelete.caffeineMarkers).toEqual({});
    expect(afterCaffeineDelete.recommendations).toMatchObject({ lastMealCutoff: '20:30', caffeineCutoff: '14:00' });
    expect(afterCaffeineDelete.geneticsClearedAt).toBe(afterCaffeineDelete.derivedAt);
    expect(await readJSON(LONGEVITY_FILE)).toEqual(longevityBefore);
  });

  it('re-derives longevity when deleting a longevity or cardiovascular marker without rewriting chronotype', async () => {
    const chronotypeBefore = await readJSON(CHRONOTYPE_FILE);
    expect((await getLongevity()).longevityMarkers.foxo3a).toMatchObject({ rsid: 'rs2802292', genotype: 'GG' });
    expect((await getLongevity()).cardiovascularMarkers.cad9p21).toMatchObject({ rsid: 'rs1333049', genotype: 'GG' });

    await expect(deleteMarker('rs2802292')).resolves.toEqual({ success: true });
    const afterLongevityDelete = await readJSON(LONGEVITY_FILE);
    expect(afterLongevityDelete.longevityMarkers).toEqual({});
    expect(afterLongevityDelete.cardiovascularMarkers.cad9p21).toMatchObject({ rsid: 'rs1333049', genotype: 'GG' });
    expect(afterLongevityDelete.longevityScore).toBe(0);
    expect(afterLongevityDelete.lifeExpectancy.longevityAdjustment).toBe(0);
    expect(afterLongevityDelete.cardiovascularRisk).toBe(1);
    expect(afterLongevityDelete.geneticsClearedAt).toBeUndefined();
    expect(await readJSON(CHRONOTYPE_FILE)).toEqual(chronotypeBefore);

    await expect(deleteMarker('rs1333049')).resolves.toEqual({ success: true });
    const afterCardioDelete = await readJSON(LONGEVITY_FILE);
    expect(afterCardioDelete.longevityMarkers).toEqual({});
    expect(afterCardioDelete.cardiovascularMarkers).toEqual({});
    expect(afterCardioDelete.cardiovascularRisk).toBe(0);
    expect(afterCardioDelete.confidence).toBe(0);
    expect(afterCardioDelete.lifeExpectancy).toMatchObject({
      adjusted: SSA_BASELINE_LIFE_EXPECTANCY,
      longevityAdjustment: 0,
      cardiovascularAdjustment: 0,
    });
    expect(afterCardioDelete.geneticsClearedAt).toBe(afterCardioDelete.derivedAt);
    expect(await readJSON(CHRONOTYPE_FILE)).toEqual(chronotypeBefore);
  });

  it('does not rewrite chronotype or longevity when deleting an unrelated marker', async () => {
    const { id } = await saveMarker({ rsid: 'rs9999999', genotype: 'AA', name: 'Unrelated', category: 'traits' });
    const chronotypeBefore = await readFile(CHRONOTYPE_FILE, 'utf8');
    const longevityBefore = await readFile(LONGEVITY_FILE, 'utf8');

    await expect(deleteMarker(id)).resolves.toEqual({ success: true });

    expect(await readFile(CHRONOTYPE_FILE, 'utf8')).toBe(chronotypeBefore);
    expect(await readFile(LONGEVITY_FILE, 'utf8')).toBe(longevityBefore);
  });

  it('converges last-marker deletion across peers and lets a later re-addition supersede geneticsClearedAt', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // Seed marker-only records (no behavioral overrides, no birthDate) so marker-free records have hasSignal === false.
      vi.setSystemTime(new Date('2026-06-01T12:00:00.000Z'));
      await atomicWrite(CHRONOTYPE_FILE, { behavioralData: null });
      await atomicWrite(GOALS_FILE, { ...originalGoals, birthDate: null });
      await deriveChronotype();
      await deriveLongevity();
      const stalePeerChronotype = await readJSON(CHRONOTYPE_FILE);
      const stalePeerLongevity = await readJSON(LONGEVITY_FILE);

      // Delete all chronotype and longevity markers individually at a later timestamp.
      vi.setSystemTime(new Date('2026-06-01T12:05:00.000Z'));
      await deleteMarker('rs4753426');
      await deleteMarker('rs762551');
      await deleteMarker('rs2802292');
      await deleteMarker('rs1333049');
      const clearedChronotype = await readJSON(CHRONOTYPE_FILE);
      const clearedLongevity = await readJSON(LONGEVITY_FILE);

      expect(clearedChronotype.geneticsClearedAt).toBe(clearedChronotype.derivedAt);
      expect(clearedLongevity.geneticsClearedAt).toBe(clearedLongevity.derivedAt);

      // Neither peer resurrects the deleted markers; both converge to the marker-free state.
      expect(mergeChronotype(clearedChronotype, stalePeerChronotype)).toEqual({ merged: clearedChronotype, changed: false });
      expect(mergeChronotype(stalePeerChronotype, clearedChronotype)).toEqual({ merged: clearedChronotype, changed: true });
      expect(mergeLongevity(clearedLongevity, stalePeerLongevity, SSA_BASELINE_LIFE_EXPECTANCY)).toEqual({
        merged: clearedLongevity,
        changed: false,
      });
      expect(mergeLongevity(stalePeerLongevity, clearedLongevity, SSA_BASELINE_LIFE_EXPECTANCY)).toEqual({
        merged: clearedLongevity,
        changed: true,
      });

      // Re-adding markers later drops geneticsClearedAt and supersedes the cleared peer copy.
      vi.setSystemTime(new Date('2026-06-01T12:10:00.000Z'));
      await saveMarker({ rsid: 'rs4753426', genotype: 'GG', status: 'concern', name: 'MTNR1B', category: 'sleep' });
      await saveMarker({ rsid: 'rs2802292', genotype: 'GG', status: 'beneficial', name: 'FOXO3A', category: 'longevity' });
      const readdedChronotype = await deriveChronotype();
      const readdedLongevity = await deriveLongevity();

      expect(readdedChronotype.geneticsClearedAt).toBeUndefined();
      expect(readdedChronotype.geneticMarkers.mtnr1b).toMatchObject({ rsid: 'rs4753426', genotype: 'GG' });
      expect(readdedLongevity.geneticsClearedAt).toBeUndefined();
      expect(readdedLongevity.longevityMarkers.foxo3a).toMatchObject({ rsid: 'rs2802292', genotype: 'GG' });

      expect(mergeChronotype(clearedChronotype, readdedChronotype)).toEqual({ merged: readdedChronotype, changed: true });
      expect(mergeChronotype(readdedChronotype, clearedChronotype)).toEqual({ merged: readdedChronotype, changed: false });
      expect(mergeLongevity(clearedLongevity, readdedLongevity, SSA_BASELINE_LIFE_EXPECTANCY)).toEqual({
        merged: readdedLongevity,
        changed: true,
      });
      expect(mergeLongevity(readdedLongevity, clearedLongevity, SSA_BASELINE_LIFE_EXPECTANCY)).toEqual({
        merged: readdedLongevity,
        changed: false,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
