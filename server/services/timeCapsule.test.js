/**
 * Time capsule snapshot store — corrupt/missing files must not crash ops (#7010).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, statSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, unlink: vi.fn(actual.unlink) };
});

vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-time-capsule-') }));

const ml = vi.hoisted(() => ({ enabled: false, goals: async () => null }));
vi.mock('./mortalLoomStore.js', () => ({
  isMortalLoomEnabled: async () => ml.enabled,
  mlArrayIfEnabled: async () => ml.goals(),
}));

const { PATHS } = await import('../lib/fileUtils.js');
const {
  listSnapshots,
  createSnapshot,
  getSnapshot,
  updateSnapshot,
  deleteSnapshot,
  compareSnapshots,
  stripGenomeFromSnapshots,
} = await import('./timeCapsule.js');

const twinDir = () => PATHS.digitalTwin;
const snapshotsDir = () => join(twinDir(), 'snapshots');
const indexPath = () => join(snapshotsDir(), 'index.json');

function resetTwinDir() {
  rmSync(twinDir(), { recursive: true, force: true });
  mkdirSync(twinDir(), { recursive: true });
}

function writeTwinJson(name, value) {
  writeFileSync(join(twinDir(), name), typeof value === 'string' ? value : JSON.stringify(value));
}

function readIndex() {
  return JSON.parse(readFileSync(indexPath(), 'utf-8'));
}

beforeAll(() => {
  resetTwinDir();
});

beforeEach(() => {
  resetTwinDir();
});

afterAll(() => cleanupTempDataRoots());

describe('listSnapshots', () => {
  it('returns an empty list when the index file is missing', async () => {
    await expect(listSnapshots()).resolves.toEqual([]);
  });

  it('returns an empty list when the index file is empty', async () => {
    mkdirSync(snapshotsDir(), { recursive: true });
    writeFileSync(indexPath(), '');
    await expect(listSnapshots()).resolves.toEqual([]);
  });

  it('returns an empty list when the index file is invalid JSON', async () => {
    mkdirSync(snapshotsDir(), { recursive: true });
    writeFileSync(indexPath(), '{not-json');
    await expect(listSnapshots()).resolves.toEqual([]);
  });

  it('returns an empty list when snapshots is not an array', async () => {
    mkdirSync(snapshotsDir(), { recursive: true });
    writeFileSync(indexPath(), JSON.stringify({ snapshots: 'nope' }));
    await expect(listSnapshots()).resolves.toEqual([]);
  });

  it('rebuilds the listing from on-disk snapshot files when the index is corrupt', async () => {
    mkdirSync(snapshotsDir(), { recursive: true });
    const kept = {
      id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      label: 'kept',
      createdAt: '2026-01-02T00:00:00.000Z',
      data: { 'identity.json': { name: 'Example Twin' } },
    };
    writeFileSync(join(snapshotsDir(), `${kept.id}.json`), JSON.stringify(kept));
    writeFileSync(indexPath(), '{truncated');

    const listed = await listSnapshots();
    expect(listed).toEqual([{
      id: kept.id,
      label: 'kept',
      createdAt: kept.createdAt,
    }]);
  });
});

describe('createSnapshot', () => {
  it('omits a malformed twin JSON file and still writes the snapshot', async () => {
    writeTwinJson('identity.json', { name: 'Example Twin' });
    writeTwinJson('goals.json', '{truncated');
    writeTwinJson('notes.md', '# Notes');

    const snapshot = await createSnapshot('baseline', 'first capture');

    expect(snapshot.label).toBe('baseline');
    expect(snapshot.summary.hasIdentity).toBe(true);
    expect(snapshot.summary.goalsCount).toBe(0);
    expect(snapshot.summary.markdownFiles).toBe(1);

    const stored = await getSnapshot(snapshot.id);
    expect(stored.data['identity.json']).toEqual({ name: 'Example Twin' });
    expect(stored.data['goals.json']).toBeUndefined();
    expect(stored.data.documents['notes.md']).toBe('# Notes');
    expect(readIndex().snapshots).toHaveLength(1);
    if (process.platform !== 'win32') {
      expect(statSync(snapshotsDir()).mode & 0o777).toBe(0o700);
      expect(statSync(indexPath()).mode & 0o777).toBe(0o600);
      expect(statSync(join(snapshotsDir(), `${snapshot.id}.json`)).mode & 0o777).toBe(0o600);
    }
  });

  it('recovers from a corrupt index instead of crashing', async () => {
    mkdirSync(snapshotsDir(), { recursive: true });
    writeFileSync(indexPath(), '');
    writeTwinJson('identity.json', { name: 'Example Twin' });

    const snapshot = await createSnapshot('recovered');
    expect(snapshot.id).toBeTruthy();
    expect(readIndex().snapshots.map(s => s.id)).toEqual([snapshot.id]);
  });

  it('keeps prior snapshot files in the index when creating after corruption', async () => {
    mkdirSync(snapshotsDir(), { recursive: true });
    const kept = {
      id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      label: 'kept',
      createdAt: '2026-01-01T00:00:00.000Z',
      data: { 'identity.json': { name: 'Example Twin' } },
    };
    writeFileSync(join(snapshotsDir(), `${kept.id}.json`), JSON.stringify(kept));
    writeFileSync(indexPath(), '{truncated');
    writeTwinJson('identity.json', { name: 'Example Twin' });

    const snapshot = await createSnapshot('after-corrupt');
    expect(readIndex().snapshots.map(s => s.id).sort()).toEqual([kept.id, snapshot.id].sort());
  });

  it('skips a markdown directory that would fail a TOCTOU stat-then-read', async () => {
    mkdirSync(join(twinDir(), 'journal.md'), { recursive: true });
    writeTwinJson('identity.json', { name: 'Example Twin' });

    const snapshot = await createSnapshot('no-md-dir');
    expect(snapshot.summary.markdownFiles).toBe(0);
    expect((await getSnapshot(snapshot.id)).data.documents).toBeUndefined();
  });

  it('keeps both snapshots when two creates overlap', async () => {
    writeTwinJson('identity.json', { name: 'Example Twin' });
    const [a, b] = await Promise.all([
      createSnapshot('one'),
      createSnapshot('two'),
    ]);
    const listed = await listSnapshots();
    expect(listed).toHaveLength(2);
    expect(listed.map(s => s.id).sort()).toEqual([a.id, b.id].sort());
  });
});

describe('goals with MortalLoom sync (#26661)', () => {
  const local = { birthDate: '1990-01-01', goals: [{ id: 'g1', title: 'Old title', status: 'active' }] };
  const goalsFile = () => join(twinDir(), 'goals.json');
  const capturedGoals = async () => (await getSnapshot((await createSnapshot('Example')).id)).data['goals.json'];
  const titles = (doc) => doc.goals.map(goal => goal.title);
  afterEach(() => { ml.enabled = false; ml.goals = async () => null; });

  it('holds the synced goals, not the older local file', async () => {
    writeFileSync(goalsFile(), JSON.stringify(local));
    ml.enabled = true;
    ml.goals = async () => [{ id: 'g1', title: 'New title' }, { id: 'g2', title: 'Only in MortalLoom' }];
    const goals = await capturedGoals();
    expect(titles(goals)).toEqual(['New title', 'Only in MortalLoom']);
    expect(goals.birthDate).toBe('1990-01-01');

    ml.goals = async () => [];
    expect((await capturedGoals()).goals).toEqual([]);
  });

  it('leaves the file out when there are no goals anywhere', async () => {
    ml.enabled = true;
    ml.goals = async () => [];
    expect(await capturedGoals()).toBeUndefined();
  });

  it('uses the local file, with one log line, when the store cannot be read', async () => {
    writeFileSync(goalsFile(), JSON.stringify(local));
    ml.enabled = true;
    ml.goals = async () => { throw new Error('MortalLoom store unreadable for key: goals'); };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await capturedGoals()).toEqual(local);
    expect(warn.mock.calls).toEqual([[expect.stringContaining('used the local goals file')]]);
    warn.mockRestore();
  });

  it('copies the local file unchanged with sync off', async () => {
    writeFileSync(goalsFile(), JSON.stringify(local));
    expect(await capturedGoals()).toEqual(local);
  });
});

describe('genome capture', () => {
  const meatspaceGenomePath = () => join(PATHS.meatspace, 'genome.json');
  beforeEach(() => {
    rmSync(meatspaceGenomePath(), { force: true });
  });
  const writeMeatspaceGenome = (value) => {
    mkdirSync(PATHS.meatspace, { recursive: true });
    writeFileSync(meatspaceGenomePath(), JSON.stringify(value));
  };

  it('captures only aggregate genome summary counts and omits raw savedMarkers and filename', async () => {
    writeMeatspaceGenome({
      uploaded: true,
      uploadedAt: '2026-01-01T00:00:00.000Z',
      filename: 'private-23andme-export.txt',
      snpCount: 500000,
      build: 'Build 37',
      lastScanAt: '2026-01-02T00:00:00.000Z',
      savedMarkers: {
        rs1: { rsid: 'rs1', genotype: 'GG', status: 'beneficial', notes: 'private-note' },
        rs2: { rsid: 'rs2', genotype: 'CT', status: 'concern' },
        rs3: { rsid: 'rs3', genotype: null, status: 'not_found' }
      }
    });

    const snapshot = await createSnapshot('with genome');

    expect(snapshot.summary.genomeMarkers).toBe(2);
    const stored = await getSnapshot(snapshot.id);
    expect(stored.data['genome.json']).toEqual({
      uploaded: true,
      uploadedAt: '2026-01-01T00:00:00.000Z',
      snpCount: 500000,
      build: 'Build 37',
      markerCount: 2,
      statusCounts: { beneficial: 1, typical: 0, concern: 1, major_concern: 0, not_found: 1 },
      lastScanAt: '2026-01-02T00:00:00.000Z'
    });
    expect(stored.data['genome.json'].savedMarkers).toBeUndefined();
    expect(stored.data['genome.json'].filename).toBeUndefined();
    const raw = JSON.stringify(stored);
    expect(raw).not.toContain('private-23andme-export.txt');
    expect(raw).not.toContain('private-note');
    expect(raw).not.toContain('rs1');
  });

  it('omits raw SNP marker maps from chronotype and longevity while keeping derived fields', async () => {
    writeTwinJson('chronotype.json', {
      type: 'morning',
      confidence: 0.5,
      scores: { genetic: 1, behavioral: 0, composite: 0.5 },
      geneticMarkers: { mtnr1b: { rsid: 'rs10830963', genotype: 'GG', status: 'typical' } },
      caffeineMarkers: { cyp1a2: { rsid: 'rs762551', genotype: 'AA', status: 'beneficial' } },
      recommendations: { caffeineCutoff: '14:00' }
    });
    writeTwinJson('longevity.json', {
      longevityMarkers: { foxo3a: { rsid: 'rs2802292', genotype: 'GG', status: 'beneficial' } },
      cardiovascularMarkers: { cad9p21: { rsid: 'rs1333049', genotype: 'CC', status: 'concern' } },
      longevityScore: 1,
      lifeExpectancy: { baseline: 78.5, adjusted: 81.5 }
    });

    const snapshot = await createSnapshot('no raw markers');
    const stored = await getSnapshot(snapshot.id);

    expect(stored.data['chronotype.json']).toEqual({
      type: 'morning',
      confidence: 0.5,
      scores: { genetic: 1, behavioral: 0, composite: 0.5 },
      recommendations: { caffeineCutoff: '14:00' }
    });
    expect(stored.data['longevity.json']).toEqual({
      longevityScore: 1,
      lifeExpectancy: { baseline: 78.5, adjusted: 81.5 }
    });
    const raw = JSON.stringify(stored);
    expect(raw).not.toContain('rs10830963');
    expect(raw).not.toContain('rs762551');
    expect(raw).not.toContain('rs2802292');
    expect(raw).not.toContain('rs1333049');
  });

  it('captures a chronotype stored with the old CRY1 sign as it is now (#26793)', async () => {
    writeTwinJson('chronotype.json', {
      type: 'morning', confidence: 0.1, scores: { genetic: -1 }, derivedAt: '2026-01-01T00:00:00.000Z',
      geneticMarkers: { cry1: { rsid: 'rs2287161', genotype: 'GG', status: 'concern', signal: -1 } },
    });
    const { id } = await createSnapshot('old sign');
    expect((await getSnapshot(id)).data['chronotype.json']).toMatchObject({ type: 'evening', scores: { genetic: 1 } });
  });

  it('records zero genome markers when no genome file exists', async () => {
    const snapshot = await createSnapshot('no genome');

    expect(snapshot.summary.genomeMarkers).toBe(0);
    const stored = await getSnapshot(snapshot.id);
    expect(stored.data['genome.json']).toBeUndefined();
  });

  it('counts autobiography stories from the real stories file shape and reports the change in Compare', async () => {
    const before = await createSnapshot('no stories');
    mkdirSync(join(twinDir(), 'autobiography'), { recursive: true });
    writeTwinJson('autobiography/stories.json', {
      version: 1,
      stories: [{ id: 'a' }, { id: 'b' }],
      usedPrompts: [],
      deletedStories: []
    });
    const after = await createSnapshot('two stories');

    expect(after.summary.storiesCount).toBe(2);
    const diff = await compareSnapshots(before.id, after.id);
    expect(diff.changes).toContainEqual({ field: 'Autobiography stories', before: 0, after: 2 });
  });

  it('reports each changed trait by name, and none when only the analysis was run again (#26132)', async () => {
    const traits = {
      bigFive: { O: 0.8, C: 0.6 },
      valuesHierarchy: [{ value: 'Honesty', priority: 1 }, { value: 'Family', priority: 2 }],
      communicationProfile: { formality: 3, verbosity: 5, emojiUsage: 'rare' },
      lastAnalyzed: '2026-01-01T00:00:00.000Z',
      analysisVersion: '1.0',
    };
    const save = (next) => writeTwinJson('meta.json', { documents: [], traits: next });
    save(traits);
    const first = await createSnapshot('first');
    save({ ...traits, lastAnalyzed: '2026-02-01T00:00:00.000Z', analysisVersion: '1.1' });
    const again = await createSnapshot('analyzed again');
    save({
      ...traits,
      bigFive: { O: 0.7, C: 0.6 },
      valuesHierarchy: [{ value: 'Honesty', priority: 2 }, { value: 'Family', priority: 1 }],
      communicationProfile: { formality: 3, verbosity: 5, emojiUsage: 'rare', preferredTone: 'warm' },
    });
    const later = await createSnapshot('later');

    expect(first.summary).not.toHaveProperty('confidenceScores');
    expect((await compareSnapshots(first.id, again.id)).changes).toEqual([]);
    expect((await compareSnapshots(first.id, later.id)).changes).toEqual([
      { field: 'Openness', before: '80/100', after: '70/100' },
      { field: 'Values in order', before: 'Honesty, Family', after: 'Family, Honesty' },
      { field: 'Preferred tone', before: null, after: 'warm' },
    ]);
  });

  it('names the goals and stories that were added, removed or changed (#26610)', async () => {
    mkdirSync(join(twinDir(), 'autobiography'), { recursive: true });
    const save = (goals, stories) => {
      writeTwinJson('goals.json', { goals, updatedAt: new Date().toISOString() });
      writeTwinJson(join('autobiography', 'stories.json'), { version: '1.0.0', stories });
    };
    const goal = { id: 'g1', title: 'Learn the cello', status: 'active', horizon: '5-year', category: 'mastery', urgency: 0.4 };
    const story = { id: 's1', promptText: 'What did the street look like?', content: 'Gravel.' };
    const custom = { id: 's2', promptText: '', content: 'Cut grass and long evenings. '.repeat(4) };
    const compare = async (a, b) => (await compareSnapshots(a.id, b.id)).changes;

    const noFiles = await createSnapshot('no goals or stories');
    save([goal, { id: 'g2', title: 'Plant a tree', status: 'active' }], [story]);
    const first = await createSnapshot('first');
    // What PortOS itself writes: a new urgency, a defaulted date, a time stamp.
    save([{ ...goal, urgency: 0.6, targetDate: null, updatedAt: '2026-02-01' }, { id: 'g2', title: 'Plant a tree', status: 'active' }],
      [{ ...story, updatedAt: '2026-02-01' }]);
    const same = await createSnapshot('same');
    save([{ ...goal, status: 'completed' }, { id: 'g3', title: 'Write a book', status: 'active' }],
      [{ ...story, content: 'Gravel and long shadows.' }, custom]);
    const later = await createSnapshot('later');

    expect(await compare(first, same)).toEqual([]);
    expect(await compare(first, later)).toEqual([
      { field: 'Autobiography stories', before: 1, after: 2 },
      { field: 'Goals added', value: ['Write a book'] },
      { field: 'Goals removed', value: ['Plant a tree'] },
      { field: 'Goals changed', value: ['Learn the cello'] },
      { field: 'Stories added', value: ['Cut grass and long evenings. Cut grass and long evenings. Cu…'] },
      { field: 'Stories changed', value: ['What did the street look like?'] },
    ]);
    expect(await compare(noFiles, first)).toEqual([
      { field: 'Goals', before: 0, after: 2 },
      { field: 'Autobiography stories', before: 0, after: 1 },
    ]);
  });

  it('lists the older capsule as "before" whichever id is passed first (#26660)', async () => {
    const save = (goals) => writeTwinJson('goals.json', { goals, updatedAt: '2026-01-01' });
    const goal = { id: 'g1', title: 'Learn the cello', status: 'active' };
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      save([goal]);
      const older = await createSnapshot('older');
      vi.setSystemTime(new Date('2026-02-01T00:00:00.000Z'));
      save([goal, { id: 'g2', title: 'Plant a tree', status: 'active' }]);
      const newer = await createSnapshot('newer');

      const forward = await compareSnapshots(older.id, newer.id);
      const backward = await compareSnapshots(newer.id, older.id);

      expect(backward).toEqual(forward);
      expect(backward.snapshot1.id).toBe(older.id);
      expect(backward.snapshot2.id).toBe(newer.id);
      expect(backward.changes).toContainEqual({ field: 'Goals added', value: ['Plant a tree'] });
      expect(backward.changes).not.toContainEqual(expect.objectContaining({ field: 'Goals removed' }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives the same comparison in either order when both capsules share a creation time (#26660)', async () => {
    const goal = { id: 'g1', title: 'Learn the cello', status: 'active' };
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      writeTwinJson('goals.json', { goals: [goal], updatedAt: '2026-01-01' });
      const a = await createSnapshot('first');
      writeTwinJson('goals.json', { goals: [], updatedAt: '2026-01-01' });
      const b = await createSnapshot('second');

      expect(await compareSnapshots(a.id, b.id)).toEqual(await compareSnapshots(b.id, a.id));
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a genome marker change between snapshots taken before and after upload', async () => {
    const before = await createSnapshot('before upload');
    writeMeatspaceGenome({ savedMarkers: { rs1: { id: 'rs1' } } });
    const after = await createSnapshot('after upload');

    const diff = await compareSnapshots(before.id, after.id);

    expect(diff.changes).toContainEqual({ field: 'Genome markers', before: 0, after: 1 });
  });

  it('stripGenomeFromSnapshots returns zero without creating snapshots dir when absent', async () => {
    await expect(stripGenomeFromSnapshots()).resolves.toEqual({ updated: 0 });
    expect(existsSync(snapshotsDir())).toBe(false);
  });

  it('stripGenomeFromSnapshots scrubs genetic fields, updates index metadata, and is idempotent', async () => {
    const derivedAt = '2026-01-02T00:00:00.000Z';
    const behavioralData = { preferredWakeTime: '06:30' };
    const personality = { status: 'complete', label: 'Personality', updatedAt: derivedAt };
    writeTwinJson('identity.json', {
      name: 'Example Twin',
      sections: {
        genome: { status: 'complete', label: 'Genome', markerCount: 1, updatedAt: derivedAt },
        longevity: { status: 'complete', label: 'Longevity', markerCount: 2, adjustedLifeExpectancy: 85, confidence: 0.75 },
        personality
      }
    });
    writeTwinJson('chronotype.json', {
      type: 'intermediate',
      confidence: 0.6,
      scores: { genetic: 1, behavioral: -1, composite: 0 },
      geneticMarkers: { mtnr1b: { rsid: 'rs4753426', genotype: 'GG', status: 'concern' } },
      caffeineMarkers: { cyp1a2: { rsid: 'rs762551', genotype: 'AA', status: 'beneficial' } },
      behavioralData,
      recommendations: {
        wakeTime: '07:00',
        mealNote: 'MTNR1B variant — earlier meals may improve glucose response',
        caffeineNote: 'CYP1A2 fast metabolizer',
        lastMealCutoff: '19:00',
        caffeineCutoff: '16:00'
      },
      derivedAt
    });
    writeTwinJson('longevity.json', {
      longevityMarkers: { foxo3a: { rsid: 'rs2802292', genotype: 'GG', status: 'beneficial' } },
      cardiovascularMarkers: { cad9p21: { rsid: 'rs1333049', genotype: 'CC', status: 'concern' } },
      longevityScore: 1,
      cardiovascularRisk: 0.5,
      lifeExpectancy: { baseline: 78.5, adjusted: 81.5, longevityAdjustment: 5, cardiovascularAdjustment: -2 },
      timeHorizons: { yearsRemaining: 55 },
      confidence: 0.75,
      derivedAt
    });
    writeTwinJson('goals.json', {
      birthDate: '2000-01-01',
      goals: [{ id: 'g1', title: 'Read more' }],
      lifeExpectancy: { adjusted: 85 },
      timeHorizons: { yearsRemaining: 59 }
    });
    writeMeatspaceGenome({ uploaded: true, savedMarkers: { rs1: { rsid: 'rs1', status: 'typical' } } });

    const snap = await createSnapshot('pre-delete');
    const beforeHash = snap.dataHash;
    const snapshotPath = join(snapshotsDir(), `${snap.id}.json`);
    if (process.platform !== 'win32') {
      chmodSync(snapshotPath, 0o644);
      chmodSync(indexPath(), 0o644);
    }

    await expect(stripGenomeFromSnapshots()).resolves.toEqual({ updated: 1 });

    if (process.platform !== 'win32') {
      expect(statSync(snapshotPath).mode & 0o777).toBe(0o600);
      expect(statSync(indexPath()).mode & 0o777).toBe(0o600);
    }
    const after = await getSnapshot(snap.id);
    expect(after.data['genome.json']).toBeUndefined();
    expect(after.data['chronotype.json']).toEqual({
      type: 'morning',
      confidence: 0.3,
      scores: { genetic: 0, behavioral: -1, composite: -1 },
      geneticMarkers: {},
      caffeineMarkers: {},
      behavioralData,
      recommendations: {
        wakeTime: '06:30',
        sleepTime: '22:00',
        peakFocusStart: '08:00',
        peakFocusEnd: '12:00',
        exerciseWindow: '06:30-08:00',
        windDownStart: '20:30',
        caffeineCutoff: '14:00',
        caffeineNote: 'Typical metabolism — moderate afternoon cutoff',
        lastMealCutoff: '20:30',
        mealNote: 'Standard meal timing recommendation'
      },
      derivedAt
    });
    expect(after.data['longevity.json']).toEqual({
      longevityMarkers: {},
      cardiovascularMarkers: {},
      longevityScore: 0,
      cardiovascularRisk: 0,
      lifeExpectancy: { baseline: 78.5, adjusted: 78.5, longevityAdjustment: 0, cardiovascularAdjustment: 0 },
      timeHorizons: null,
      confidence: 0,
      derivedAt
    });
    expect(after.data['identity.json']).toEqual({
      name: 'Example Twin',
      sections: {
        genome: { status: 'unavailable', label: 'Genome', updatedAt: null },
        longevity: { status: 'unavailable', label: 'Longevity', updatedAt: null },
        personality
      }
    });
    expect(after.data['goals.json']).toEqual({
      birthDate: '2000-01-01',
      goals: [{ id: 'g1', title: 'Read more' }],
      lifeExpectancy: null,
      timeHorizons: null
    });
    expect(after.summary.genomeMarkers).toBe(0);
    expect(after.dataHash).not.toBe(beforeHash);
    expect(after.sizeBytes).toBe(Buffer.byteLength(JSON.stringify(after.data)));

    const [indexed] = await listSnapshots();
    expect(indexed.summary.genomeMarkers).toBe(0);
    expect(indexed.dataHash).toBe(after.dataHash);
    expect(indexed.sizeBytes).toBe(after.sizeBytes);

    // Second pass is a no-op.
    await expect(stripGenomeFromSnapshots()).resolves.toEqual({ updated: 0 });
  });

  it('scrubs derived fields from snapshots whose genome and marker maps were already cleared', async () => {
    const behavioralData = { preferredWakeTime: '06:30', preferredSleepTime: 2200 };
    writeTwinJson('chronotype.json', {
      geneticMarkers: {},
      caffeineMarkers: {},
      behavioralData,
      scores: { genetic: 1, behavioral: -1, composite: 0 }
    });
    const snap = await createSnapshot('previously scrubbed');
    expect(snap.summary.genomeMarkers).toBe(0);

    await expect(stripGenomeFromSnapshots()).resolves.toEqual({ updated: 1 });

    const after = await getSnapshot(snap.id);
    expect(after.data['chronotype.json']).toMatchObject({
      behavioralData,
      scores: { genetic: 0, behavioral: -1, composite: -1 }
    });
    await expect(stripGenomeFromSnapshots()).resolves.toEqual({ updated: 0 });
  });

  it('stripGenomeFromSnapshots rebuilds a corrupt index from scrubbed snapshot files', async () => {
    writeMeatspaceGenome({ uploaded: true, savedMarkers: { rs1: { rsid: 'rs1', status: 'typical' } } });
    const snap = await createSnapshot('corrupt-index-case');
    writeFileSync(indexPath(), '{truncated');

    await expect(stripGenomeFromSnapshots()).resolves.toEqual({ updated: 1 });
    const listed = await listSnapshots();
    expect(listed).toHaveLength(1);
    expect(listed[0].id).toBe(snap.id);
    expect(listed[0].summary.genomeMarkers).toBe(0);
  });

  it('stripGenomeFromSnapshots fails closed on an unreadable snapshot without mutating others', async () => {
    writeMeatspaceGenome({ uploaded: true, savedMarkers: { rs1: { rsid: 'rs1', status: 'typical' } } });
    const snap = await createSnapshot('valid-snap');
    writeFileSync(join(snapshotsDir(), 'broken.json'), '{truncated');

    await expect(stripGenomeFromSnapshots()).rejects.toMatchObject({ code: 'UNREADABLE_STORE' });
    expect((await getSnapshot(snap.id)).summary.genomeMarkers).toBe(1);
  });

  it('stripGenomeFromSnapshots reconciles stale index hash/size/marker metadata on retry', async () => {
    writeMeatspaceGenome({ uploaded: true, savedMarkers: { rs1: { rsid: 'rs1', status: 'typical' } } });
    const snap = await createSnapshot('retry-index-sync');
    await stripGenomeFromSnapshots();
    const cleaned = await getSnapshot(snap.id);

    // Simulate a prior crash between snapshot rewrite and index.json update.
    const index = readIndex();
    index.snapshots[0] = {
      ...index.snapshots[0],
      dataHash: 'stale00000000000',
      sizeBytes: 999999,
      summary: { ...index.snapshots[0].summary, genomeMarkers: 1 }
    };
    writeFileSync(indexPath(), JSON.stringify(index));

    await expect(stripGenomeFromSnapshots()).resolves.toEqual({ updated: 0 });
    const [reconciled] = await listSnapshots();
    expect(reconciled.summary.genomeMarkers).toBe(0);
    expect(reconciled.dataHash).toBe(cleaned.dataHash);
    expect(reconciled.sizeBytes).toBe(cleaned.sizeBytes);
  });
});

describe('getSnapshot / deleteSnapshot', () => {
  it('returns null for a corrupt snapshot file instead of throwing', async () => {
    mkdirSync(snapshotsDir(), { recursive: true });
    writeFileSync(join(snapshotsDir(), 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.json'), '{nope');
    await expect(getSnapshot('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')).resolves.toBeNull();
  });

  it('deletes from a recovered empty index without throwing', async () => {
    mkdirSync(snapshotsDir(), { recursive: true });
    writeFileSync(indexPath(), '{truncated');
    await expect(deleteSnapshot('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')).resolves.toBe(false);
  });

  it('logs the snapshot id prefix for creation and deletion', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const snapshot = await createSnapshot('Private example label');
      await deleteSnapshot(snapshot.id);
      expect(log.mock.calls).toEqual([
        [`📸 Time capsule created: ${snapshot.id.slice(0, 8)}`],
        [`🗑️ Time capsule deleted: ${snapshot.id.slice(0, 8)}`],
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it('removes a snapshot from the index and disk', async () => {
    writeTwinJson('identity.json', { name: 'Example Twin' });
    const snapshot = await createSnapshot('keep-me');
    expect(existsSync(join(snapshotsDir(), `${snapshot.id}.json`))).toBe(true);

    await expect(deleteSnapshot(snapshot.id)).resolves.toBe(true);
    await expect(listSnapshots()).resolves.toEqual([]);
    expect(existsSync(join(snapshotsDir(), `${snapshot.id}.json`))).toBe(false);
  });

  it('keeps a failed deletion visible and retryable, while tolerating an already missing file', async () => {
    const snapshot = await createSnapshot('retry-delete');
    const error = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    vi.mocked(fsPromises.unlink).mockRejectedValueOnce(error);

    await expect(deleteSnapshot(snapshot.id)).rejects.toBe(error);
    expect((await listSnapshots()).map(s => s.id)).toEqual([snapshot.id]);
    expect(await getSnapshot(snapshot.id)).toMatchObject({ id: snapshot.id });

    // A file removed outside PortOS can still have its stale listing deleted.
    rmSync(join(snapshotsDir(), `${snapshot.id}.json`));
    await expect(deleteSnapshot(snapshot.id)).resolves.toBe(true);
    await expect(listSnapshots()).resolves.toEqual([]);
  });
});

it('changes the label and notes of a snapshot in its file and in the list, and nothing else', async () => {
  writeTwinJson('meta.json', { documents: [] });
  const created = await createSnapshot('Sprng', 'Old notes');
  await createSnapshot('Other');
  const { data } = await getSnapshot(created.id);

  const edited = { ...created, label: 'Spring', description: 'After the move' };
  await expect(updateSnapshot(created.id, { label: 'Spring', description: 'After the move' })).resolves.toEqual(edited);
  await expect(getSnapshot(created.id)).resolves.toEqual({ ...edited, data });
  expect((await listSnapshots()).map(({ label }) => label)).toEqual(['Other', 'Spring']);
  await expect(updateSnapshot('missing', { label: 'None', description: '' })).resolves.toBeNull();
});
