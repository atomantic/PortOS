import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mockNoPeerSync, mockNoPeers, makePathsProxy } from '../lib/mockPathsDataRoot.js';

const TEST_DATA_ROOT = mkdtempSync(join(tmpdir(), 'record-merge-test-'));

vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: TEST_DATA_ROOT }));
vi.mock('./instances.js', () => mockNoPeers());
vi.mock('./instanceIdentity.js', async (importOriginal) => ({ ...await importOriginal(), ensureInstanceId: async () => 'example-instance' }));
vi.mock('./sharing/peerSync.js', () => mockNoPeerSync());

// The catalog links live in PostgreSQL only (recordMerge.db.test.js moves them for real).
const moveUniversePrimitives = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('./catalog/catalogPrimitives.js', () => ({ moveUniversePrimitives }));
// No AI provider is set up here, and a video commission is refused without one.
vi.mock('./creativeDirector/agentBridge.js', () => ({ getStageAssignment: async () => ({}), stageProviderProblem: async () => null }));

let uuidCounter = 0;
vi.mock('node:crypto', async () => {
  const actual = await vi.importActual('node:crypto');
  return { ...actual, randomUUID: () => `0000-${String(++uuidCounter).padStart(8, '0')}` };
});

const merge = await import('./recordMerge.js');
const universeSvc = await import('./universeBuilder.js');
const seriesSvc = await import('./pipeline/series.js');
const issuesSvc = await import('./pipeline/issues.js');
const seasonsSvc = await import('./pipeline/seasons.js');
const collectionsSvc = await import('./mediaCollections.js');
const worksSvc = await import('./writersRoom/local.js');
const commissionsSvc = await import('./creativeCommissions/store.js');
const { resolveCommissionStyleSource } = await import('./creativeCommissions/styleSource.js');
const musicVideoSvc = await import('./musicVideo/projects/projects.js');
const storyboardsSvc = await import('./storyboards/index.js');
const storyBuilderSvc = await import('./storyBuilder/crud.js');
const directorSvc = await import('./creativeDirector/local.js');
const scheduleSvc = await import('./taskSchedule.js');
const loomSvc = await import('./fableLoom/records.js');
const settingsSvc = await import('./settings.js');
const { findLorasByCharacter } = await import('./characterLoraResolver.js');

afterAll(() => rmSync(TEST_DATA_ROOT, { recursive: true, force: true }));

describe('recordMerge — pure union helpers', () => {
  it('unionEntryList dedupes by id, unions imageRefs on match, appends uniques', () => {
    const out = merge.unionEntryList(
      [{ id: 'v1', label: 'A', imageRefs: ['a.png'] }],
      [
        { id: 'v1', label: 'A', imageRefs: ['b.png'] }, // matches v1 → union refs
        { id: 'v2', label: 'B', imageRefs: ['c.png'] }, // unique → appended
      ],
    );
    expect(out).toHaveLength(2);
    expect(out[0].imageRefs).toEqual(['a.png', 'b.png']);
    expect(out[1].id).toBe('v2');
  });

  it('unionEntryList matches by normalized label when id is absent', () => {
    const out = merge.unionEntryList(
      [{ label: 'Crystal Canyon', prompt: 'x' }],
      [{ label: ' crystal canyon ', prompt: 'y' }],
    );
    expect(out).toHaveLength(1); // same label-key → not duplicated
  });

  it('unionEntryList folds same-label entries even when ids differ (cross-install dupes)', () => {
    const out = merge.unionEntryList(
      [{ id: 'local-1', label: 'Crystal Canyon', imageRefs: ['a.png'] }],
      [{ id: 'remote-9', label: ' crystal canyon ', imageRefs: ['b.png'] }],
    );
    expect(out).toHaveLength(1); // different ids, same label → one entry
    expect(out[0].id).toBe('local-1'); // survivor entry kept
    expect(out[0].imageRefs).toEqual(['a.png', 'b.png']); // refs unioned
  });

  it('unionCategories merges keyed map, unioning shared keys and adding loser-only keys', () => {
    const out = merge.unionCategories(
      { landscapes: { kind: 'places', variations: [{ id: 'a', label: 'A' }] } },
      {
        landscapes: { kind: 'places', variations: [{ id: 'b', label: 'B' }] },
        outfits: { kind: 'objects', variations: [{ id: 'c', label: 'C' }] },
      },
    );
    expect(Object.keys(out).sort()).toEqual(['landscapes', 'outfits']);
    expect(out.landscapes.variations).toHaveLength(2);
  });

  it('unionInfluences case-insensitively dedupes embrace/avoid', () => {
    const out = merge.unionInfluences(
      { embrace: ['Moebius'], avoid: ['blurry'] },
      { embrace: ['moebius', 'noir'], avoid: ['lowres'] },
    );
    expect(out.embrace).toEqual(['Moebius', 'noir']);
    expect(out.avoid).toEqual(['blurry', 'lowres']);
  });

  it('buildUniverseUnion reports a scalar conflict when both sides differ', () => {
    const { conflicts, autoResolved, record } = merge.buildUniverseUnion(
      { name: 'Dup', starterPrompt: 'A', logline: '', categories: {}, influences: {}, characters: [], places: [], objects: [] },
      { name: 'Dup', starterPrompt: 'B', logline: 'only-loser', categories: {}, influences: {}, characters: [], places: [], objects: [] },
    );
    expect(conflicts).toEqual([{ field: 'starterPrompt', survivorValue: 'A', loserValue: 'B' }]);
    // logline present only on loser → auto-resolved to loser's value.
    expect(record.logline).toBe('only-loser');
    expect(autoResolved).toContainEqual({ field: 'logline', from: 'loser' });
  });

  it('buildSeriesUnion gap-fills a number-colliding loser season instead of dropping it', () => {
    const { record } = merge.buildSeriesUnion(
      { name: 'S', seasons: [{ number: 1, title: 'S1', summary: '' }] },
      { name: 'S', seasons: [{ number: 1, title: 'loser-title', summary: 'loser summary', episodes: ['e1'] }] },
    );
    // Survivor's season 1 kept (one entry, no duplicate number) but its empty
    // fields are filled from the loser — no silent data loss.
    expect(record.seasons).toHaveLength(1);
    expect(record.seasons[0].title).toBe('S1');            // survivor wins non-empty
    expect(record.seasons[0].summary).toBe('loser summary'); // gap-filled
    expect(record.seasons[0].episodes).toEqual(['e1']);      // gap-filled
  });

  it('buildSeriesUnion preserves a loser-only Writers Room link', () => {
    const { record, autoResolved } = merge.buildSeriesUnion(
      { name: 'S', seasons: [], writersRoomWorkId: '' },
      { name: 'S', seasons: [], writersRoomWorkId: 'wr-123' },
    );
    expect(record.writersRoomWorkId).toBe('wr-123');
    expect(autoResolved).toContainEqual({ field: 'writersRoomWorkId', from: 'loser' });
  });

  it('buildSeriesUnion preserves a loser-only style guide', () => {
    const styleGuide = { tense: 'past', povPerson: 'third-limited', contentRating: 'PG-13' };
    const { record, autoResolved } = merge.buildSeriesUnion(
      { name: 'S', seasons: [], styleGuide: null },
      { name: 'S', seasons: [], styleGuide },
    );
    expect(record.styleGuide).toEqual(styleGuide);
    expect(autoResolved).toContainEqual({ field: 'styleGuide', from: 'loser' });
  });

  it('buildSeriesUnion keeps what only the folded copy has, and never replaces the survivor\'s own', () => {
    const folded = {
      name: 'S', author: 'A. Writer', authorId: 'author-1', factCritical: true, factReference: 'The bridge opened in 1932.',
      primaryManuscriptType: 'prose', exportSettings: { trimSize: '6x9', fontSize: 11 }, editorialCheckConfig: { 'cast.names': { enabled: false } },
      characterArcs: [
        { characterId: 'chr-1', characterName: 'Example Hero', want: 'the crown', need: 'rest', transitions: [{ id: 't1' }] },
        { characterId: 'chr-2', characterName: 'Example Guest', want: 'home' },
      ],
    };
    expect(merge.buildSeriesUnion({ name: 'S', characterArcs: [], exportSettings: null, editorialCheckConfig: {}, factCritical: false, factReference: '' }, folded).record)
      .toMatchObject(folded);

    const own = { name: 'S', author: 'B. Writer', authorId: 'author-2', factReference: 'Mine.', factCritical: false, exportSettings: { trimSize: '5x8' },
      characterArcs: [{ characterId: 'chr-1', characterName: 'Example Hero', want: 'peace', need: '', transitions: [] }] };
    const { record, unionSummary } = merge.buildSeriesUnion(own, folded, { author: 'survivor' });
    expect({ ...own, ...record }).toMatchObject({ author: 'B. Writer', authorId: 'author-2', factReference: 'Mine.', factCritical: false, exportSettings: { trimSize: '5x8', fontSize: 11 } });
    expect(record.characterArcs).toEqual([
      { characterId: 'chr-1', characterName: 'Example Hero', want: 'peace', need: 'rest', transitions: [{ id: 't1' }] },
      folded.characterArcs[1],
    ]);
    expect(unionSummary).toContainEqual({ field: 'Character arcs', survivor: 1, merged: 2, added: 1 });
    expect(merge.buildSeriesUnion(own, folded, { author: 'loser' }).record).toMatchObject({ author: 'A. Writer', authorId: 'author-1' });
  });

  it('buildUniverseUnion applies fieldChoices to resolve conflicts', () => {
    const { conflicts, record } = merge.buildUniverseUnion(
      { name: 'Dup', starterPrompt: 'A', categories: {}, influences: {}, characters: [], places: [], objects: [] },
      { name: 'Dup', starterPrompt: 'B', categories: {}, influences: {}, characters: [], places: [], objects: [] },
      { starterPrompt: 'loser' },
    );
    expect(conflicts).toEqual([]);
    expect(record.starterPrompt).toBe('B');
  });

  it('buildUniverseUnion fieldOverrides beat survivor/loser binary even when both differ', () => {
    const { conflicts, record } = merge.buildUniverseUnion(
      { name: 'Dup', starterPrompt: 'A', categories: {}, influences: {}, characters: [], places: [], objects: [] },
      { name: 'Dup', starterPrompt: 'B', categories: {}, influences: {}, characters: [], places: [], objects: [] },
      { starterPrompt: 'survivor' }, // ignored — override wins
      { starterPrompt: 'A + B unified' },
    );
    expect(conflicts).toEqual([]);
    expect(record.starterPrompt).toBe('A + B unified');
  });

  it('buildUniverseUnion reports a union summary for list fields the folded copy adds to', () => {
    const { unionSummary } = merge.buildUniverseUnion(
      { name: 'Dup', starterPrompt: 'A', categories: {}, influences: { embrace: ['neon'], avoid: [] }, characters: [], places: [], objects: [] },
      { name: 'Dup', starterPrompt: 'A', categories: {}, influences: { embrace: ['rain', 'NEON'], avoid: ['blur'] }, characters: [], places: [], objects: [] },
    );
    // embrace: survivor ['neon'] + loser ['rain','NEON'] → dedupe 'NEON' → ['neon','rain'] (2 total, +1)
    const style = unionSummary.find((r) => r.field === 'Style prompt (embrace)');
    expect(style).toEqual({ field: 'Style prompt (embrace)', survivor: 1, merged: 2, added: 1 });
    // avoid: survivor [] + loser ['blur'] → ['blur'] (1 total, +1)
    const neg = unionSummary.find((r) => r.field === 'Negative prompt (avoid)');
    expect(neg).toEqual({ field: 'Negative prompt (avoid)', survivor: 0, merged: 1, added: 1 });
    // Empty list fields (characters/places/objects/categories/sheets) are omitted.
    expect(unionSummary.map((r) => r.field)).toEqual(['Style prompt (embrace)', 'Negative prompt (avoid)']);
  });

  it('buildUniverseUnion keeps the pictures, notes, names and style material of the folded copy', () => {
    const base = { name: 'W', categories: {}, compositeSheets: [], influences: {}, places: [], objects: [] };
    const survivor = {
      ...base, styleImageRefs: ['current.png'],
      characters: [{ id: 's1', name: 'Ada', physicalDescription: 'Tall', notes: '', imageRefs: ['s.png'], evidence: ['ch. 1'], locked: true, source: 'user' }],
    };
    const loser = {
      ...base, moodBoardId: 'mb-1', visualProfile: { version: 1, generation: { lighting: 'dusk' } }, styleImageRefs: ['older.png'],
      styleReferences: [{ id: 'style-ref-1', title: 'Ink', imageRefs: ['ink.png'] }],
      characters: [
        { id: 'l1', name: 'Ada Vale', aliases: ['Ada', 'Ace'], physicalDescription: 'Short', notes: 'Hates boats', imageRefs: ['l.png'], evidence: [] },
        { id: 'l2', name: 'Bly', source: 'user', imageRefs: ['b.png'] },
      ],
    };
    const { record, unionSummary } = merge.buildUniverseUnion(survivor, loser);
    expect(record.characters).toEqual([
      expect.objectContaining({
        id: 's1', name: 'Ada', aliases: ['Ace', 'Ada Vale'], physicalDescription: 'Tall', notes: 'Hates boats',
        imageRefs: ['l.png', 's.png'], evidence: ['ch. 1'], locked: true,
      }),
      { id: 'l2', name: 'Bly', source: 'user', imageRefs: ['b.png'] },
    ]);
    expect(record).toMatchObject({
      moodBoardId: 'mb-1', visualProfile: loser.visualProfile, styleReferences: loser.styleReferences, styleImageRefs: ['older.png', 'current.png'],
    });
    expect(survivor.characters).toHaveLength(1);
    expect(unionSummary).toContainEqual({ field: 'Characters', survivor: 1, merged: 2, added: 1 });
  });

  it.each([[true, undefined], [undefined, true]])('buildUniverseUnion asks which kind of universe stays when only one is real-world (%s, %s)', (kept, folded) => {
    const base = { name: 'Dup', categories: {}, influences: {}, characters: [], places: [], objects: [] };
    const survivor = { ...base, ...(kept && { factual: kept }) };
    const loser = { ...base, ...(folded && { factual: folded }) };
    expect(merge.buildUniverseUnion(survivor, loser).conflicts).toEqual([{ field: 'factual', survivorValue: !!kept, loserValue: !!folded }]);
    const chosen = merge.buildUniverseUnion(survivor, loser, { factual: 'loser' });
    expect(chosen.conflicts).toEqual([]);
    expect(chosen.record.factual).toBe(!!folded);
    expect(merge.buildUniverseUnion(survivor, survivor).conflicts).toEqual([]);
  });

  it('buildUniverseUnion fieldOverrides honor empty-string clears', () => {
    const { conflicts, record } = merge.buildUniverseUnion(
      { name: 'Dup', starterPrompt: 'A', categories: {}, influences: {}, characters: [], places: [], objects: [] },
      { name: 'Dup', starterPrompt: 'B', categories: {}, influences: {}, characters: [], places: [], objects: [] },
      {},
      { starterPrompt: '' }, // explicit clear via override
    );
    expect(conflicts).toEqual([]);
    expect(record.starterPrompt).toBe('');
  });
});

describe('recordMerge — mergeUniverses (integration)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    rmSync(TEST_DATA_ROOT, { recursive: true, force: true });
    mkdirSync(TEST_DATA_ROOT, { recursive: true });
    uuidCounter = 0;
  });

  const seed = async () => {
    const survivor = await universeSvc.createUniverse({
      name: 'Clandestiny', starterPrompt: 'A',
      influences: { embrace: ['moebius'], avoid: [] },
      categories: { landscapes: { variations: [{ label: 'Canyon', prompt: 'c' }] } },
    });
    const loser = await universeSvc.createUniverse({
      name: 'Clandestiny', starterPrompt: 'A',
      influences: { embrace: ['noir'], avoid: [] },
      categories: { outfits: { variations: [{ label: 'Cloak', prompt: 'k' }] } },
    });
    return { survivor, loser };
  };

  it('dryRun previews union + cascade without writing', async () => {
    const { survivor, loser } = await seed();
    await seriesSvc.createSeries({ name: 'Child', universeId: loser.id });

    const preview = await merge.mergeUniverses(survivor.id, loser.id, {}, { dryRun: true });
    expect(preview.cascade.seriesToRepoint).toHaveLength(1);
    // Union carries the survivor's landscapes + the loser's outfits (plus any
    // default buckets createUniverse seeds).
    expect(Object.keys(preview.preview.categories)).toEqual(expect.arrayContaining(['landscapes', 'outfits']));
    // Nothing was written: loser still live, child still under loser.
    expect((await universeSvc.getUniverse(loser.id)).deleted).toBeFalsy();
  });

  it('executes: unions canon, re-points child series + collection, tombstones loser', async () => {
    const { survivor, loser } = await seed();
    const child = await seriesSvc.createSeries({ name: 'Child', universeId: loser.id });
    const work = await worksSvc.createWork({ title: 'Chapter one', universeId: loser.id });

    // Loser owns a collection with an item; survivor's collection starts empty.
    const loserCol = await collectionsSvc.findOrCreateUniverseCollection({ universeId: loser.id, universeName: 'Clandestiny' });
    await collectionsSvc.bulkUpdateCollectionItems(loserCol.id, { add: [{ kind: 'image', ref: 'loser-pic.png' }] });

    const result = await merge.mergeUniverses(survivor.id, loser.id, {});
    expect(result.merged).toBe(true);

    // Survivor gained the loser's unique category + influence.
    const merged = await universeSvc.getUniverse(survivor.id);
    expect(Object.keys(merged.categories)).toEqual(expect.arrayContaining(['landscapes', 'outfits']));
    expect(merged.influences.embrace).toEqual(expect.arrayContaining(['moebius', 'noir']));

    // Child series re-pointed to survivor.
    expect((await seriesSvc.getSeries(child.id)).universeId).toBe(survivor.id);

    // So is a Writers Room work that names the loser.
    expect((await worksSvc.getWork(work.id)).universeId).toBe(survivor.id);

    // Loser tombstoned.
    await expect(universeSvc.getUniverse(loser.id)).rejects.toMatchObject({ code: universeSvc.ERR_NOT_FOUND });

    // Loser's collection item folded into the survivor's collection.
    const survivorCol = await collectionsSvc.findCollectionByUniverseId(survivor.id);
    expect(survivorCol.items.map((i) => i.ref)).toContain('loser-pic.png');
  });

  it('aborts the cascade before tombstoning when a child re-point fails, and is resumable', async () => {
    const { survivor, loser } = await seed();
    const childA = await seriesSvc.createSeries({ name: 'A', universeId: loser.id });
    const childB = await seriesSvc.createSeries({ name: 'B', universeId: loser.id });

    // Force ONLY the second child's re-point to fail (disk error mid-cascade).
    const realUpdate = seriesSvc.updateSeries;
    const spy = vi.spyOn(seriesSvc, 'updateSeries').mockImplementation((id, patch) =>
      (id === childB.id ? Promise.reject(new Error('disk full')) : realUpdate(id, patch)));

    await expect(merge.mergeUniverses(survivor.id, loser.id, {}))
      .rejects.toMatchObject({ code: 'MERGE_CASCADE_INCOMPLETE', failed: [{ id: childB.id }] });

    // Loser left LIVE (NOT tombstoned over its un-moved child).
    expect((await universeSvc.getUniverse(loser.id)).deleted).toBeFalsy();
    // Survivor already holds the union (the write is idempotent across re-runs).
    expect(Object.keys((await universeSvc.getUniverse(survivor.id)).categories))
      .toEqual(expect.arrayContaining(['landscapes', 'outfits']));
    // Child A moved; child B is still under the loser.
    expect((await seriesSvc.getSeries(childA.id)).universeId).toBe(survivor.id);
    expect((await seriesSvc.getSeries(childB.id)).universeId).toBe(loser.id);

    // Clear the fault and re-run → converges: B re-points, loser tombstoned.
    spy.mockRestore();
    const result = await merge.mergeUniverses(survivor.id, loser.id, {});
    expect(result.merged).toBe(true);
    expect((await seriesSvc.getSeries(childB.id)).universeId).toBe(survivor.id);
    await expect(universeSvc.getUniverse(loser.id)).rejects.toMatchObject({ code: universeSvc.ERR_NOT_FOUND });
  });

  // Decks, world projects and continuity entries live in PostgreSQL only (recordMerge.db.test.js).
  const nameLoser = async (loserId) => {
    const commission = await commissionsSvc.createCommission({
      name: 'Daily picture', enabled: false, targetAbility: 'image',
      brief: { intent: 'A quiet street', constraints: { universeId: loserId, seriesId: 'series-example' } },
      schedule: { kind: 'DAILY', atLocalTime: '08:00' },
    });
    const video = await musicVideoSvc.createProject({ name: 'Video', concept: { universeId: loserId, universeStyle: 'My own words' } });
    const board = await storyboardsSvc.createStoryboard({ name: 'Board', universeId: loserId });
    const session = await storyBuilderSvc.createStorySession({ title: 'Session', intakeMode: 'import', universeId: loserId });
    const film = await directorSvc.createProject({
      name: 'Film', workspace: 'video', aspectRatio: '16:9', quality: 'draft', modelId: 'example', targetDurationSeconds: 10,
      videoDraft: { sources: [{ kind: 'universe', id: loserId }], durationRange: { min: 5, max: 20 } },
      directive: { goal: 'A film', deliverables: [], constraints: { universeId: loserId } },
    });
    await scheduleSvc.updateTaskInterval('universe-bible-images', { taskMetadata: { universeId: loserId, maxEntries: 3 } });
    return { commission, video, board, session, film };
  };

  it('moves every other record that names the loser, and says so in the preview', async () => {
    const { survivor, loser } = await seed();
    const named = await nameLoser(loser.id);

    const { cascade } = await merge.mergeUniverses(survivor.id, loser.id, {}, { dryRun: true });
    expect(cascade.linkedRecords).toEqual([
      { label: 'creative commission', count: 1 }, { label: 'music video', count: 1 }, { label: 'storyboard', count: 1 },
      { label: 'Story Builder session', count: 1 }, { label: 'Creative Director project', count: 1 }, { label: 'scheduled task', count: 1 },
    ]);

    await merge.mergeUniverses(survivor.id, loser.id, {});

    const commission = await commissionsSvc.getCommission(named.commission.id);
    expect(commission.brief).toMatchObject({ intent: 'A quiet street', constraints: { universeId: survivor.id, seriesId: 'series-example' } });
    expect(await resolveCommissionStyleSource(commission)).toMatchObject({ universeId: survivor.id, universeMissing: false, text: expect.stringContaining('moebius') });
    expect((await musicVideoSvc.getProject(named.video.id)).concept).toMatchObject({ universeId: survivor.id, universeStyle: 'My own words' });
    expect((await storyboardsSvc.getStoryboard(named.board.id)).universeId).toBe(survivor.id);
    expect((await storyBuilderSvc.getStorySession(named.session.id)).universeId).toBe(survivor.id);
    const film = await directorSvc.getProject(named.film.id);
    expect(film.directive.constraints.universeId).toBe(survivor.id);
    expect(film.videoDraft.sources).toEqual([{ kind: 'universe', id: survivor.id }]);
    expect((await scheduleSvc.getTaskInterval('universe-bible-images')).taskMetadata).toMatchObject({ universeId: survivor.id, maxEntries: 3 });
  });

  const chr = (n) => `chr-${n}`;
  it('names the kept character in every record that named the folded one', async () => {
    const survivor = await universeSvc.createUniverse({ name: 'W', characters: [
      { id: chr('kept'), name: 'Ada', wardrobes: [{ id: 'wd-kept', name: 'Coat' }] },
    ] });
    const loser = await universeSvc.createUniverse({ name: 'W',
      characters: [
        { id: chr('folded'), name: 'Ada', wardrobes: [{ id: 'wd-same', name: 'coat' }, { id: 'wd-new', name: 'Gown' }] },
        { id: chr('guest'), name: 'Bly', relationshipLinks: [{ targetCharacterId: chr('folded'), type: 'sibling' }] },
      ],
      objects: [{ id: 'obj-watch', name: 'Watch', attachments: [{ characterId: chr('folded'), role: 'keepsake' }] }] });
    const series = await seriesSvc.createSeries({ name: 'Child', universeId: loser.id, characterArcs: [{ characterId: chr('folded'), characterName: 'Ada', want: 'home' }] });
    const issue = await issuesSvc.createIssue({ seriesId: series.id, title: 'One' });
    await issuesSvc.updateStage(issue.id, 'audio', { lines: [{ id: 'line-001', characterId: chr('folded'), text: 'Hello.' }, { id: 'line-002', characterId: chr('guest'), text: 'Hi.' }] });
    const scene = { id: 'node-1', title: 'Quay', visualCanon: { characterAppearances: [{ characterId: chr('folded'), wardrobeId: 'wd-new' }] } };
    const ownStory = await loomSvc.createLoom({ name: 'Own', universeId: loser.id, protagonistCharacterId: chr('folded'), protagonistWardrobeId: 'wd-same' });
    await loomSvc.mutateLoom(ownStory.id, (loom) => ({ ...loom, episodes: [{ id: 'ep-1', nodes: [scene] }] }));
    const seriesStory = await loomSvc.createLoom({ name: 'Of the series', seriesId: series.id, protagonistCharacterId: chr('folded') });
    const video = await musicVideoSvc.createProject({ name: 'Video', concept: { universeId: loser.id, subjects: [{ id: 'mvc-1', kind: 'character', name: 'Ada', canonId: chr('folded') }, { id: chr('folded'), kind: 'character', name: 'Ada, older', canonId: chr('folded') }] } });
    mkdirSync(join(TEST_DATA_ROOT, 'loras'), { recursive: true });
    writeFileSync(join(TEST_DATA_ROOT, 'loras', 'lora-ada.safetensors'), 'x');
    const character = { entryId: chr('folded'), entryKind: 'characters', universeId: loser.id, name: 'Ada' };
    writeFileSync(join(TEST_DATA_ROOT, 'loras', 'lora-ada.safetensors.metadata.json'), JSON.stringify({ filename: 'lora-ada.safetensors', source: 'trained', character }));

    await merge.mergeUniverses(survivor.id, loser.id, {});

    const merged = await universeSvc.getUniverse(survivor.id);
    expect(merged.characters.map(({ id }) => id)).toEqual([chr('kept'), chr('guest')]);
    expect(merged.characters[0].wardrobes.map(({ id }) => id)).toEqual(['wd-kept', 'wd-new']);
    expect(merged.characters[1].relationshipLinks[0].targetCharacterId).toBe(chr('kept'));
    expect(merged.objects[0].attachments[0].characterId).toBe(chr('kept'));
    expect((await seriesSvc.getSeries(series.id)).characterArcs[0]).toMatchObject({ characterId: chr('kept'), want: 'home' });
    expect((await issuesSvc.getIssue(issue.id)).stages.audio.lines.map(({ characterId }) => characterId)).toEqual([chr('kept'), chr('guest')]);
    const moved = await loomSvc.getLoom(ownStory.id);
    expect(moved).toMatchObject({ universeId: survivor.id, protagonistCharacterId: chr('kept'), protagonistWardrobeId: 'wd-kept' });
    expect(moved.episodes[0].nodes[0].visualCanon.characterAppearances).toEqual([expect.objectContaining({ characterId: chr('kept'), wardrobeId: 'wd-new' })]);
    expect(await loomSvc.getLoom(seriesStory.id)).toMatchObject({ universeId: null, protagonistCharacterId: chr('kept') });
    // Scenes name a subject by its own id.
    expect((await musicVideoSvc.getProject(video.id)).concept.subjects).toMatchObject([{ id: 'mvc-1', canonId: chr('kept') }, { id: chr('folded'), canonId: chr('kept') }]);
    expect(await findLorasByCharacter({ entryId: chr('kept') })).toEqual([expect.objectContaining({ character: { ...character, entryId: chr('kept'), universeId: survivor.id } })]);
  });

  it('keeps the loser while one of those records cannot be moved, and a second merge finishes it', async () => {
    const { survivor, loser } = await seed();
    const { commission, board } = await nameLoser(loser.id);
    const spy = vi.spyOn(commissionsSvc, 'updateCommission').mockRejectedValue(new Error('disk full'));

    await expect(merge.mergeUniverses(survivor.id, loser.id, {}))
      .rejects.toMatchObject({ code: 'MERGE_CASCADE_INCOMPLETE', failed: [{ id: commission.id, name: 'Daily picture', error: 'disk full' }] });
    expect((await universeSvc.getUniverse(loser.id)).deleted).toBeFalsy();
    expect((await storyboardsSvc.getStoryboard(board.id)).universeId).toBe(survivor.id);

    spy.mockRestore();
    await merge.mergeUniverses(survivor.id, loser.id, {});
    expect((await commissionsSvc.getCommission(commission.id)).brief.constraints.universeId).toBe(survivor.id);
    await expect(universeSvc.getUniverse(loser.id)).rejects.toMatchObject({ code: universeSvc.ERR_NOT_FOUND });
  });

  it('changes nothing when the loser could not be deleted, and moves its catalog links before deleting it', async () => {
    const { survivor, loser } = await seed();
    const child = await seriesSvc.createSeries({ name: 'Child', universeId: loser.id });
    const before = await universeSvc.getUniverse(survivor.id);
    moveUniversePrimitives.mockClear();
    moveUniversePrimitives.mockRejectedValueOnce(Object.assign(new Error('in use'), { status: 409, code: 'UNIVERSE_PRIMITIVES_IN_USE' }));
    await expect(merge.mergeUniverses(survivor.id, loser.id, {})).rejects.toMatchObject({ code: 'UNIVERSE_PRIMITIVES_IN_USE' });
    expect(await universeSvc.getUniverse(survivor.id)).toEqual(before);
    expect((await seriesSvc.getSeries(child.id)).universeId).toBe(loser.id);

    moveUniversePrimitives.mockClear();
    const liveAtMove = [];
    moveUniversePrimitives.mockImplementation(async () => { liveAtMove.push((await universeSvc.getUniverse(loser.id)).id); });
    await merge.mergeUniverses(survivor.id, loser.id, {});
    expect(moveUniversePrimitives.mock.calls).toEqual([[loser.id, survivor.id, { rehearse: true }], [loser.id, survivor.id]]);
    expect(liveAtMove).toEqual([loser.id, loser.id]);
    moveUniversePrimitives.mockImplementation(async () => {});
  });

  it('refuses to execute with an unresolved scalar conflict', async () => {
    const survivor = await universeSvc.createUniverse({ name: 'X', starterPrompt: 'survivor-prompt' });
    const loser = await universeSvc.createUniverse({ name: 'X', starterPrompt: 'loser-prompt' });
    await expect(merge.mergeUniverses(survivor.id, loser.id, {})).rejects.toMatchObject({ code: 'MERGE_VALIDATION' });
    // With a choice it succeeds.
    const ok = await merge.mergeUniverses(survivor.id, loser.id, { starterPrompt: 'loser' });
    expect(ok.merged).toBe(true);
    expect((await universeSvc.getUniverse(survivor.id)).starterPrompt).toBe('loser-prompt');
  });
});

describe('recordMerge — mergeSeries (integration)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    rmSync(TEST_DATA_ROOT, { recursive: true, force: true });
    mkdirSync(TEST_DATA_ROOT, { recursive: true });
    uuidCounter = 0;
  });

  it('re-points the loser series issues to the survivor and tombstones the loser', async () => {
    const u = await universeSvc.createUniverse({ name: 'U' });
    const survivor = await seriesSvc.createSeries({ name: 'Twin', universeId: u.id });
    const loser = await seriesSvc.createSeries({ name: 'Twin', universeId: u.id });
    await issuesSvc.createIssue({ seriesId: loser.id, title: 'Loser Issue' });

    const result = await merge.mergeSeries(survivor.id, loser.id, {});
    expect(result.merged).toBe(true);
    expect(result.cascade.issuesToRepoint).toBe(1);

    // The issue now belongs to the survivor.
    const survivorIssues = await issuesSvc.listIssues({ seriesId: survivor.id });
    expect(survivorIssues).toHaveLength(1);
    expect(survivorIssues[0].title).toBe('Loser Issue');

    // Loser tombstoned.
    await expect(seriesSvc.getSeries(loser.id)).rejects.toMatchObject({ code: seriesSvc.ERR_NOT_FOUND });
  });

  it('moves every other record that names the loser, and the schedule of a survivor stays', async () => {
    const u = await universeSvc.createUniverse({ name: 'U' });
    const survivor = await seriesSvc.createSeries({ name: 'Twin', universeId: u.id });
    const loser = await seriesSvc.createSeries({ name: 'Twin', universeId: u.id });
    const issue = await issuesSvc.createIssue({ seriesId: loser.id, title: 'One' });
    const work = await worksSvc.createWork({ title: 'Chapter one' });
    await worksSvc.linkToPipeline(work.id, { seriesId: loser.id, issueId: issue.id });
    const loom = await loomSvc.createLoom({ name: 'Loom', seriesId: loser.id });
    const session = await storyBuilderSvc.createStorySession({ title: 'Session', intakeMode: 'import', universeId: u.id, seriesId: loser.id });
    const film = await directorSvc.createProject({
      name: 'Film', aspectRatio: '16:9', quality: 'draft', modelId: 'example', targetDurationSeconds: 10,
      directive: { goal: 'A teaser', deliverables: [], constraints: { seriesId: loser.id } },
    });
    const commission = await commissionsSvc.createCommission({
      name: 'Nightly', enabled: false, targetAbility: 'series', brief: { intent: 'Go on', constraints: { seriesId: loser.id } }, schedule: { kind: 'DAILY', atLocalTime: '08:00' },
    });
    const other = { seriesId: 'ser-other', enabled: true, cron: '0 1 * * *' };
    await settingsSvc.updateSettings({ seriesAutopilot: { schedules: [other, { seriesId: loser.id, enabled: true, cron: '0 2 * * *' }] } });

    const { cascade } = await merge.mergeSeries(survivor.id, loser.id, {});

    expect(cascade.linkedRecords).toEqual([
      { label: 'Writers Room work', count: 1 }, { label: 'FableLoom story', plural: 'FableLoom stories', count: 1 }, { label: 'creative commission', count: 1 },
      { label: 'Story Builder session', count: 1 }, { label: 'Creative Director project', count: 1 }, { label: 'Autopilot schedule', count: 1 },
    ]);
    expect(await worksSvc.getWork(work.id)).toMatchObject({ pipelineSeriesId: survivor.id, pipelineIssueId: issue.id });
    expect((await loomSvc.getLoom(loom.id)).seriesId).toBe(survivor.id);
    expect((await storyBuilderSvc.getStorySession(session.id)).seriesId).toBe(survivor.id);
    expect((await directorSvc.getProject(film.id)).directive.constraints.seriesId).toBe(survivor.id);
    expect((await commissionsSvc.getCommission(commission.id)).brief.constraints.seriesId).toBe(survivor.id);
    const schedules = async () => (await settingsSvc.getSettings()).seriesAutopilot.schedules;
    expect(await schedules()).toEqual([other, { seriesId: survivor.id, enabled: true, cron: '0 2 * * *' }]);

    const third = await seriesSvc.createSeries({ name: 'Twin', universeId: u.id });
    await settingsSvc.updateSettings({ seriesAutopilot: { schedules: [...await schedules(), { seriesId: third.id, enabled: true, cron: '0 3 * * *' }] } });
    await merge.mergeSeries(survivor.id, third.id, {});
    expect(await schedules()).toEqual([other, { seriesId: survivor.id, enabled: true, cron: '0 2 * * *' }]);
  });

  it('gives the canon that the folded series introduced to the kept one', async () => {
    const u = await universeSvc.createUniverse({ name: 'U' });
    const survivor = await seriesSvc.createSeries({ name: 'Twin', universeId: u.id });
    const loser = await seriesSvc.createSeries({ name: 'Twin', universeId: u.id });
    await universeSvc.updateUniverse(u.id, () => ({
      characters: [{ id: 'chr-1', name: 'Ada', sourceSeriesId: loser.id }, { id: 'chr-2', name: 'Bly', sourceSeriesId: 'ser-other' }], places: [{ id: 'plc-1', name: 'Quay', sourceSeriesId: loser.id }],
    }));
    await merge.mergeSeries(survivor.id, loser.id, {});
    const { characters, places } = await universeSvc.getUniverse(u.id);
    expect([...characters, ...places].map(({ sourceSeriesId }) => sourceSeriesId)).toEqual([survivor.id, 'ser-other', survivor.id]);
  });

  it('still merges two series whose universe another machine deleted', async () => {
    const u = await universeSvc.createUniverse({ name: 'U' });
    const survivor = await seriesSvc.createSeries({ name: 'Twin', universeId: u.id });
    const loser = await seriesSvc.createSeries({ name: 'Twin', universeId: u.id });
    vi.spyOn(universeSvc, 'updateUniverse').mockRejectedValue(Object.assign(new Error('Universe not found'), { code: universeSvc.ERR_NOT_FOUND }));
    expect((await merge.mergeSeries(survivor.id, loser.id, {})).merged).toBe(true);
  });

  it('preserves issue→season grouping by number across the merge', async () => {
    const u = await universeSvc.createUniverse({ name: 'U' });
    const survivor = await seriesSvc.createSeries({ name: 'Twin', universeId: u.id });
    const loser = await seriesSvc.createSeries({ name: 'Twin', universeId: u.id });
    // Survivor has season 1; loser has season 1 (collides) + season 2 (new).
    const survS1 = await seasonsSvc.createSeason(survivor.id, { title: 'Surv S1', number: 1 });
    const loseS1 = await seasonsSvc.createSeason(loser.id, { title: 'Lose S1', number: 1 });
    const loseS2 = await seasonsSvc.createSeason(loser.id, { title: 'Lose S2', number: 2 });
    // Loser issues: A in season 1, B in season 2, C un-grouped.
    const a = await issuesSvc.createIssue({ seriesId: loser.id, title: 'A' });
    const b = await issuesSvc.createIssue({ seriesId: loser.id, title: 'B' });
    await issuesSvc.createIssue({ seriesId: loser.id, title: 'C' });
    await issuesSvc.updateIssue(a.id, { seasonId: loseS1.id });
    await issuesSvc.updateIssue(b.id, { seasonId: loseS2.id });

    await merge.mergeSeries(survivor.id, loser.id, {});

    const survivorIssues = await issuesSvc.listIssues({ seriesId: survivor.id });
    const byTitle = Object.fromEntries(survivorIssues.map((i) => [i.title, i]));
    // A's loser season 1 collided → re-homed to the SURVIVOR's season 1 (its id),
    // never the tombstoned loser season id.
    expect(byTitle.A.seasonId).toBe(survS1.id);
    expect(byTitle.A.seasonId).not.toBe(loseS1.id);
    // B's loser season 2 didn't collide → appended to the survivor verbatim, so
    // the issue stays under that (now-survivor) season id.
    expect(byTitle.B.seasonId).toBe(loseS2.id);
    // C had no season → stays un-grouped.
    expect(byTitle.C.seasonId).toBeNull();

    // The survivor now carries both seasons (1 from the collision, 2 appended).
    const merged = await seriesSvc.getSeries(survivor.id);
    expect(merged.seasons.map((s) => s.number).sort()).toEqual([1, 2]);
  });

  it('drops an over-cap loser season from the map so its issues land un-grouped (not dangling)', async () => {
    const u = await universeSvc.createUniverse({ name: 'U' });
    // Survivor already at the 50-season cap (numbers 1..50).
    const survSeasons = Array.from({ length: 50 }, (_, i) => ({ id: `sea-s${i + 1}`, number: i + 1, title: `S${i + 1}` }));
    const survivor = await seriesSvc.createSeries({ name: 'Big', universeId: u.id, seasons: survSeasons });
    // Loser adds one NON-colliding season (number 99) — it can't survive the
    // union's season cap, so it must never end up in the season map.
    const loser = await seriesSvc.createSeries({ name: 'Big', universeId: u.id, seasons: [{ id: 'sea-overflow', number: 99, title: 'Overflow' }] });
    const loserSeason = (await seriesSvc.getSeries(loser.id)).seasons.find((s) => s.number === 99);
    const iss = await issuesSvc.createIssue({ seriesId: loser.id, title: 'Overflow Issue' });
    await issuesSvc.updateIssue(iss.id, { seasonId: loserSeason.id });

    await merge.mergeSeries(survivor.id, loser.id, {});

    // The survivor stays at the cap; the number-99 season never persisted.
    const merged = await seriesSvc.getSeries(survivor.id);
    expect(merged.seasons).toHaveLength(50);
    expect(merged.seasons.some((s) => s.number === 99)).toBe(false);
    // The moved issue maps to no persisted season → un-grouped, not a dangling ref.
    const [moved] = (await issuesSvc.listIssues({ seriesId: survivor.id })).filter((i) => i.title === 'Overflow Issue');
    expect(moved.seasonId).toBeNull();
  });

  it('aborts the series cascade before tombstoning when the issue reassign fails, and is resumable', async () => {
    const u = await universeSvc.createUniverse({ name: 'U' });
    const survivor = await seriesSvc.createSeries({ name: 'Twin', universeId: u.id });
    const loser = await seriesSvc.createSeries({ name: 'Twin', universeId: u.id });
    await issuesSvc.createIssue({ seriesId: loser.id, title: 'Loser Issue' });

    const spy = vi.spyOn(issuesSvc, 'reassignIssuesToSeries').mockRejectedValueOnce(new Error('reassign boom'));

    await expect(merge.mergeSeries(survivor.id, loser.id, {}))
      .rejects.toMatchObject({ code: 'MERGE_CASCADE_INCOMPLETE', failed: [{ step: 'reassign-issues' }] });

    // Loser left LIVE; its issue is still under the loser (nothing was moved).
    await expect(seriesSvc.getSeries(loser.id)).resolves.toMatchObject({ id: loser.id });
    expect(await issuesSvc.listIssues({ seriesId: loser.id })).toHaveLength(1);

    // Clear the fault and re-run → converges: issue moves, loser tombstoned.
    spy.mockRestore();
    const result = await merge.mergeSeries(survivor.id, loser.id, {});
    expect(result.merged).toBe(true);
    expect(await issuesSvc.listIssues({ seriesId: survivor.id })).toHaveLength(1);
    await expect(seriesSvc.getSeries(loser.id)).rejects.toMatchObject({ code: seriesSvc.ERR_NOT_FOUND });
  });

  it('repairs survivor issue numbering on re-run when a prior reassign partially persisted', async () => {
    const u = await universeSvc.createUniverse({ name: 'U' });
    const survivor = await seriesSvc.createSeries({ name: 'Twin', universeId: u.id });
    const loser = await seriesSvc.createSeries({ name: 'Twin', universeId: u.id });

    // reassignIssuesToSeries persists per-issue (saveIssuesNow → Promise.all of
    // per-record writes), so a mid-flight failure can leave the loser's issues
    // already moved under the survivor but with the survivor renumber only
    // half-applied — AND zero issues left under the loser. On re-run the
    // `loserIssues.length > 0` branch is skipped, so without the step-2.5 repair
    // the dirty numbering would never be fixed before the tombstone. Fabricate
    // that exact post-partial-persist on-disk state (non-contiguous 1/5/9, loser
    // empty) — a live Promise.all partial failure has non-deterministic save
    // ordering, so reproducing the resulting state directly keeps this stable.
    const store = issuesSvc.issueStore();
    await store.saveOneNow('iss-surv-a', { id: 'iss-surv-a', seriesId: survivor.id, title: 'A', number: 1 });
    await store.saveOneNow('iss-surv-b', { id: 'iss-surv-b', seriesId: survivor.id, title: 'B', number: 5 });
    await store.saveOneNow('iss-surv-c', { id: 'iss-surv-c', seriesId: survivor.id, title: 'C', number: 9 });
    expect(await issuesSvc.listIssues({ seriesId: loser.id })).toHaveLength(0);

    const result = await merge.mergeSeries(survivor.id, loser.id, {});
    expect(result.merged).toBe(true);
    // Step 2.5 renumbered the survivor to a contiguous sequence and tombstoned the loser.
    const survivorIssues = await issuesSvc.listIssues({ seriesId: survivor.id });
    expect(survivorIssues.map((i) => i.number).sort((a, b) => a - b)).toEqual([1, 2, 3]);
    await expect(seriesSvc.getSeries(loser.id)).rejects.toMatchObject({ code: seriesSvc.ERR_NOT_FOUND });
  });

  it('rejects merging series from different universes', async () => {
    const u1 = await universeSvc.createUniverse({ name: 'U1' });
    const u2 = await universeSvc.createUniverse({ name: 'U2' });
    const a = await seriesSvc.createSeries({ name: 'S', universeId: u1.id });
    const b = await seriesSvc.createSeries({ name: 'S', universeId: u2.id });
    await expect(merge.mergeSeries(a.id, b.id, {})).rejects.toMatchObject({ code: 'MERGE_VALIDATION' });
  });

  it('rejects merging two orphan series (null === null is not a valid scope)', async () => {
    // Orphans are surfaced separately as "never merged"; merging two unrelated
    // orphans would fold issues/collections across unrelated works.
    const a = await seriesSvc.createSeries({ name: 'Orphan', universeId: null });
    const b = await seriesSvc.createSeries({ name: 'Orphan', universeId: null });
    await expect(merge.mergeSeries(a.id, b.id, {})).rejects.toMatchObject({ code: 'MERGE_VALIDATION' });
  });
});
