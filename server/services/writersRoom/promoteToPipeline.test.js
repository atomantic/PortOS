import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BIBLE_LIMITS } from '../../lib/bibleLimits.js';
import { makePathsProxy, mockNoPeerSync, mockNoPeers, ownTestBodies } from '../../lib/mockPathsDataRoot.js';

let tempRoot;
const roots = new Set();
// Fail-fast cancellation can leave a test body writing into its fixture root;
// drain every owned body before removing the roots (see ownTestBodies).
const owned = ownTestBodies(it);
const promotionTest = owned.it;

async function cleanupFixtures() {
  try {
    await owned.drain();
  } finally {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
    roots.clear();
  }
}

vi.mock('../../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../../lib/fileUtils.js');
  return makePathsProxy(actual, { dataRoot: () => tempRoot });
});

// Stub instances.js so promoteWorkToPipeline's non-ephemeral
// createSeries/createIssue calls don't fan out to real peers via
// peerSync's autoSubscribeRecordToAllPeers (which reads the live peer
// registry through dataPath closure to the real PATHS).
vi.mock('../instances.js', () => mockNoPeers());
vi.mock('../sharing/peerSync.js', () => mockNoPeerSync());

const wrLocal = await import('./local.js');
const { promoteWorkToPipeline, ERR_NO_DRAFT_BODY, ERR_ATTACHED_UNIVERSE_MISSING } = await import('./promoteToPipeline.js');
const { buildWorkBibleManifest, applyWorkBibleBytes, workBiblePath } = await import('./bibleSync.js');
const { createCharacter } = await import('./characters.js');
const { createPlace } = await import('./places.js');
const { createObject } = await import('./objects.js');
const seriesSvc = await import('../pipeline/series.js');
const issuesSvc = await import('../pipeline/issues.js');
const universeSvc = await import('../universeBuilder.js');

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'wr-promote-test-'));
  roots.add(tempRoot);
});

afterEach(cleanupFixtures);
afterAll(cleanupFixtures);

async function seedWorkWithProse(prose = 'Once upon a time there was a paragraph.') {
  const work = await wrLocal.createWork({ title: 'Test Work', kind: 'short-story' });
  await wrLocal.saveDraftBody(work.id, prose);
  return work;
}

describe('promoteWorkToPipeline', () => {
  promotionTest('rejects a work whose active draft is empty', async () => {
    const work = await wrLocal.createWork({ title: 'Blank', kind: 'short-story' });
    let caught;
    try {
      await promoteWorkToPipeline(work.id);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();
    expect(caught.code).toBe(ERR_NO_DRAFT_BODY);
  });

  promotionTest('creates a series + first issue and copies prose into stages.prose.output', async () => {
    const work = await seedWorkWithProse('The vault loomed in the dark.');

    const result = await promoteWorkToPipeline(work.id);

    expect(result.reused).toBe(false);
    expect(result.series.id).toMatch(/^ser-/);
    expect(result.series.name).toBe('Test Work');
    expect(result.series.writersRoomWorkId).toBe(work.id);
    expect(result.issue.seriesId).toBe(result.series.id);
    expect(result.issue.title).toBe('Test Work');
    expect(result.issue.stages.prose.output).toBe('The vault loomed in the dark.');
    expect(result.issue.stages.prose.status).toBe('edited');
    // No script analysis yet → storyboards empty
    expect(result.issue.stages.storyboards.scenes).toEqual([]);
    expect(result.issue.stages.storyboards.status).toBe('empty');
  });

  promotionTest('records the bidirectional link on both sides', async () => {
    const work = await seedWorkWithProse();
    const { series, issue } = await promoteWorkToPipeline(work.id);

    const reloadedWork = await wrLocal.getWork(work.id);
    expect(reloadedWork.pipelineSeriesId).toBe(series.id);
    expect(reloadedWork.pipelineIssueId).toBe(issue.id);

    const reloadedSeries = await seriesSvc.getSeries(series.id);
    expect(reloadedSeries.writersRoomWorkId).toBe(work.id);
  });

  promotionTest('carries over characters / places / objects bibles into the linked universe (Phase B.4)', async () => {
    const work = await seedWorkWithProse();
    await createCharacter(work.id, { name: 'Aria', physicalDescription: 'tall, freckles' });
    await createPlace(work.id, { name: 'The Foundry', slugline: 'INT. FOUNDRY — NIGHT', description: 'molten light' });
    await createObject(work.id, { name: 'The Locket', significance: "mother's keepsake" });

    const { series } = await promoteWorkToPipeline(work.id);

    // Phase B.4: canon lives on the universe, not the series. promote
    // mints a fresh universe for the work and links the series via
    // universeId; the series itself no longer carries the canon arrays.
    expect(series.universeId).toBeTruthy();
    const universe = await universeSvc.getUniverse(series.universeId);
    expect(universe.name).toBe('Test Work');
    expect(universe.characters).toHaveLength(1);
    expect(universe.characters[0].name).toBe('Aria');
    expect(universe.characters[0].physicalDescription).toBe('tall, freckles');
    expect(universe.places).toHaveLength(1);
    expect(universe.places[0].slugline).toBe('INT. FOUNDRY — NIGHT');
    expect(universe.objects).toHaveLength(1);
    expect(universe.objects[0].name).toBe('The Locket');
  });

  promotionTest('retains the authored character framework and valid relationship links (#6417)', async () => {
    const work = await seedWorkWithProse();
    const ines = await createCharacter(work.id, { name: 'Ines Mbeki', role: 'rival' });
    await createCharacter(work.id, {
      name: 'Wren Calloway',
      ghost: 'Left behind at the relay station at nine.',
      wound: 'Reads every silence as abandonment.',
      lie: 'I only matter while I am useful.',
      need: 'Being wanted is not the same as being needed.',
      want: 'Buy back the family salvage license.',
      motivations: 'Keep the crew fed.',
      arcType: 'positive',
      secrets: ['Sold the license years ago'],
      psychology: {
        theoryOfControl: 'If I stay useful, nobody leaves.',
        assessment: 'assessed',
        drives: { connection: { desire: 'To be kept', fear: 'To be set down' } },
      },
      sliders: { proactivity: 8, competence: 6 },
      relationshipLinks: [{ targetCharacterId: ines.id, type: 'rival', description: 'Same salvage claim.' }],
    });

    // Simulate the receiver's missing bible landing before promotion.
    const biblePath = workBiblePath(work.id, 'character');
    const bytes = readFileSync(biblePath);
    const [entry] = await buildWorkBibleManifest(work);
    rmSync(biblePath);
    expect(await applyWorkBibleBytes(entry, bytes, { via: 'peer-sync', peerId: 'peer-example' })).toBe(true);

    const { series } = await promoteWorkToPipeline(work.id);
    const universe = await universeSvc.getUniverse(series.universeId);
    const wren = universe.characters.find((c) => c.name === 'Wren Calloway');

    expect(wren).toMatchObject({
      ghost: 'Left behind at the relay station at nine.',
      wound: 'Reads every silence as abandonment.',
      lie: 'I only matter while I am useful.',
      need: 'Being wanted is not the same as being needed.',
      want: 'Buy back the family salvage license.',
      motivations: 'Keep the crew fed.',
      arcType: 'positive',
      secrets: ['Sold the license years ago'],
    });
    expect(wren.psychology.theoryOfControl).toBe('If I stay useful, nobody leaves.');
    expect(wren.psychology.drives.connection.fear).toBe('To be set down');
    expect(wren.sliders).toEqual({ proactivity: 8, likability: null, competence: 6 });
    // Writers-room ids survive the copy, so the link still resolves to a
    // character that exists in the promoted universe.
    expect(wren.id).toMatch(/^wr-char-/);
    expect(wren.relationshipLinks).toHaveLength(1);
    const targetId = wren.relationshipLinks[0].targetCharacterId;
    expect(universe.characters.some((c) => c.id === targetId)).toBe(true);
  });

  promotionTest('is idempotent: a second promote returns the same series/issue with reused=true', async () => {
    const work = await seedWorkWithProse();
    const first = await promoteWorkToPipeline(work.id);
    const second = await promoteWorkToPipeline(work.id);

    expect(second.reused).toBe(true);
    expect(second.series.id).toBe(first.series.id);
    expect(second.issue.id).toBe(first.issue.id);

    // Side-effect check: no duplicate series in storage
    const all = await seriesSvc.listSeries();
    expect(all.filter((s) => s.writersRoomWorkId === work.id)).toHaveLength(1);
  });

  promotionTest('with force:true creates a fresh series even when the work is already linked', async () => {
    const work = await seedWorkWithProse();
    const first = await promoteWorkToPipeline(work.id);
    const second = await promoteWorkToPipeline(work.id, { force: true });

    expect(second.reused).toBe(false);
    expect(second.series.id).not.toBe(first.series.id);
    // Work's link points at the new series
    const reloaded = await wrLocal.getWork(work.id);
    expect(reloaded.pipelineSeriesId).toBe(second.series.id);
  });

  promotionTest('falls through to a fresh create if the work links to a deleted series', async () => {
    const work = await seedWorkWithProse();
    const first = await promoteWorkToPipeline(work.id);
    await seriesSvc.deleteSeries(first.series.id);

    const second = await promoteWorkToPipeline(work.id);
    expect(second.reused).toBe(false);
    expect(second.series.id).not.toBe(first.series.id);
  });

  promotionTest('falls through to a fresh create when the linked issue belongs to a different series (mismatched link)', async () => {
    const work = await seedWorkWithProse();
    const first = await promoteWorkToPipeline(work.id);
    // Simulate a corrupted link: rewrite the work manifest to point at the
    // first series but a DIFFERENT (unrelated) series' issue. Mirrors a
    // manual edit, partial delete, or migration bug.
    // ephemeral:true is defense-in-depth here. The file-top vi.mock of
    // ./instances.js already stubs getPeers to return []; without that
    // mock, autosubscribe-on-create would initial-push 'Strayer' to every
    // real peer in data/instances.json. The ephemeral flag protects the
    // wire even if the mock ever regresses or a future production code
    // path bypasses getPeers.
    const strayerSeries = await seriesSvc.createSeries({ name: 'Strayer', ephemeral: true });
    const strayerIssue = await issuesSvc.createIssue({ seriesId: strayerSeries.id, title: 'Stray', ephemeral: true });
    await wrLocal.linkToPipeline(work.id, { seriesId: first.series.id, issueId: strayerIssue.id });

    const second = await promoteWorkToPipeline(work.id);
    expect(second.reused).toBe(false);
    // The new pair must be self-consistent (issue belongs to the new series).
    expect(second.issue.seriesId).toBe(second.series.id);
  });

  promotionTest('populates storyboards scenes from a succeeded script analysis (visualPrompt → description)', async () => {
    const work = await seedWorkWithProse();

    // Hand-write a `script` analysis snapshot on disk to mimic a completed run
    // — running the real LLM-driven evaluator would require provider stubs.
    const fs = await import('node:fs/promises');
    const analysisDir = join(tempRoot, 'writers-room', 'works', work.id, 'analysis');
    await fs.mkdir(analysisDir, { recursive: true });
    await fs.writeFile(join(analysisDir, 'script.json'), JSON.stringify({
      id: 'script', workId: work.id, kind: 'script', status: 'succeeded',
      result: {
        title: 'The Pilot', logline: 'A heist gone wrong.',
        scenes: [
          { id: 'scene-01', heading: 'Scene 1 — Vault', slugline: 'INT. VAULT — NIGHT',
            summary: 'They break in.', characters: ['ALICE'],
            action: 'A drill bites.', dialogue: [{ character: 'ALICE', line: 'Quiet.' }],
            visualPrompt: 'a high-tech vault, two figures in tactical gear',
            sourceSegmentIds: [] },
          { id: 'scene-02', heading: 'Scene 2 — Escape', slugline: 'EXT. ROOFTOP — DAWN',
            summary: '...', characters: [], action: '', dialogue: [],
            visualPrompt: 'a rooftop at first light', sourceSegmentIds: [] },
        ],
      },
      createdAt: new Date().toISOString(), completedAt: new Date().toISOString(),
    }));

    const { issue } = await promoteWorkToPipeline(work.id);

    expect(issue.stages.storyboards.scenes).toHaveLength(2);
    expect(issue.stages.storyboards.status).toBe('ready');
    expect(issue.stages.storyboards.scenes[0].description).toBe('a high-tech vault, two figures in tactical gear');
    expect(issue.stages.storyboards.scenes[0].slugline).toBe('INT. VAULT — NIGHT');
    expect(issue.stages.storyboards.scenes[0].imageJobId).toBeNull();
    // Rich fields ride along
    expect(issue.stages.storyboards.scenes[0].heading).toBe('Scene 1 — Vault');
    expect(issue.stages.storyboards.scenes[0].dialogue[0]).toEqual({ character: 'ALICE', line: 'Quiet.' });
  });

  // A finished storyboard run, hashed against the active draft like evaluator.runAnalysis does.
  async function seedStoryboard(workId, { hashed = true } = {}) {
    const manifest = await wrLocal.getWork(workId);
    const active = manifest.drafts.find((d) => d.id === manifest.activeDraftVersionId);
    const fs = await import('node:fs/promises');
    const dir = join(tempRoot, 'writers-room', 'works', workId, 'analysis');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(join(dir, 'script.json'), JSON.stringify({
      id: 'script', workId, kind: 'script', status: 'succeeded',
      ...(hashed && { sourceContentHash: active.contentHash }),
      result: { scenes: [{ id: 'scene-01', visualPrompt: 'a vault', dialogue: [{ character: 'ALICE', line: 'Old words.' }] }] },
    }));
  }

  function expectStoryboardSkipped(result, prose) {
    expect(result.storyboardSkipped).toBe(true);
    expect(result.issue.stages.prose.output).toBe(prose);
    expect(result.issue.stages.storyboards).toMatchObject({ status: 'empty', scenes: [] });
  }

  promotionTest('carries over a storyboard made from the promoted text', async () => {
    const work = await seedWorkWithProse();
    await seedStoryboard(work.id);

    const result = await promoteWorkToPipeline(work.id);

    expect(result).not.toHaveProperty('storyboardSkipped');
    expect(result.issue.stages.storyboards.scenes).toHaveLength(1);
  });

  promotionTest('leaves the storyboard behind when the text changed after it', async () => {
    const work = await seedWorkWithProse();
    await seedStoryboard(work.id);
    await wrLocal.saveDraftBody(work.id, 'A rewritten scene.');

    expectStoryboardSkipped(await promoteWorkToPipeline(work.id), 'A rewritten scene.');
  });

  promotionTest('leaves the storyboard behind after switching to a version with other text', async () => {
    const work = await seedWorkWithProse('The first version.');
    const original = (await wrLocal.getWork(work.id)).activeDraftVersionId;
    await wrLocal.snapshotDraft(work.id);
    await wrLocal.saveDraftBody(work.id, 'The second version.');
    await seedStoryboard(work.id);
    await wrLocal.setActiveDraft(work.id, original);

    expectStoryboardSkipped(await promoteWorkToPipeline(work.id), 'The first version.');
  });

  promotionTest('carries over a storyboard that has no stored source hash', async () => {
    const work = await seedWorkWithProse();
    await seedStoryboard(work.id, { hashed: false });
    await wrLocal.saveDraftBody(work.id, 'A rewritten scene.');

    const result = await promoteWorkToPipeline(work.id);

    expect(result).not.toHaveProperty('storyboardSkipped');
    expect(result.issue.stages.storyboards.scenes).toHaveLength(1);
  });

  promotionTest('reuses an attached universeId on the work instead of creating a new universe', async () => {
    const existingUniverse = await universeSvc.createUniverse({ name: 'Existing Realm', description: 'Shared canon' });
    const work = await wrLocal.createWork({ title: 'Realm Chapter', kind: 'short-story', universeId: existingUniverse.id });
    await wrLocal.saveDraftBody(work.id, 'The spires rose above the salt flat.');

    const { series } = await promoteWorkToPipeline(work.id);

    expect(series.universeId).toBe(existingUniverse.id);
    const allUniverses = await universeSvc.listUniverses();
    expect(allUniverses.map((u) => u.id)).toEqual([existingUniverse.id]);
  });

  promotionTest('appends new attached-universe bibles without replacing same-name canon or losing relationship targets', async () => {
    const existingUniverse = await universeSvc.createUniverse({
      name: 'Shared Realm',
      characters: [{ name: 'Mara', background: 'Established canon' }],
      places: [{ name: 'Harbor', slugline: 'EXT. HARBOR', description: 'Existing quay' }],
      objects: [{ name: 'Key', significance: 'Existing artifact' }],
    });
    const work = await wrLocal.createWork({ title: 'New Chapter', kind: 'short-story', universeId: existingUniverse.id });
    await wrLocal.saveDraftBody(work.id, 'Mara meets Ivo at the relay.');
    const mara = await createCharacter(work.id, { name: 'mara', background: 'Do not replace canon' });
    const ivo = await createCharacter(work.id, {
      name: 'Ivo', relationshipLinks: [{ targetCharacterId: mara.id, type: 'rival', description: 'Shares the relay' }],
    });
    await createPlace(work.id, { slugline: 'EXT. HARBOR', description: 'Do not replace quay' });
    await createPlace(work.id, { slugline: 'INT. RELAY', description: 'New location' });
    await createObject(work.id, { name: 'KEY', significance: 'Do not replace artifact' });
    await createObject(work.id, { name: 'Receiver', significance: 'New artifact' });

    const { series } = await promoteWorkToPipeline(work.id);
    expect(series.universeId).toBe(existingUniverse.id);
    const saved = await universeSvc.getUniverse(existingUniverse.id);
    expect(saved.characters).toHaveLength(2);
    expect(saved.characters[0]).toEqual(existingUniverse.characters[0]);
    expect(saved.characters[1]).toMatchObject({ id: ivo.id, name: 'Ivo', relationshipLinks: [{
      targetCharacterId: existingUniverse.characters[0].id, type: 'rival', description: 'Shares the relay',
    }] });
    expect(saved.places).toHaveLength(2);
    expect(saved.places[0]).toEqual(existingUniverse.places[0]);
    expect(saved.places[1]).toMatchObject({ slugline: 'INT. RELAY', description: 'New location' });
    expect(saved.objects).toHaveLength(2);
    expect(saved.objects[0]).toEqual(existingUniverse.objects[0]);
    expect(saved.objects[1]).toMatchObject({ name: 'Receiver', significance: 'New artifact' });

    await promoteWorkToPipeline(work.id, { force: true });
    const repeated = await universeSvc.getUniverse(existingUniverse.id);
    expect(repeated).toEqual(saved);
  });

  promotionTest('rolls back only unchanged canon added to an attached universe when linking fails', async () => {
    const existingUniverse = await universeSvc.createUniverse({
      name: 'Shared Realm', characters: [{ name: 'Existing', background: 'Before promotion' }],
    });
    const work = await wrLocal.createWork({ title: 'New Chapter', kind: 'short-story', universeId: existingUniverse.id });
    await wrLocal.saveDraftBody(work.id, 'A draft with new and existing canon.');
    await createCharacter(work.id, { name: 'New Cast' });
    await createPlace(work.id, { name: 'New Place' });
    await createObject(work.id, { name: 'New Object' });
    const spy = vi.spyOn(wrLocal, 'linkToPipeline').mockImplementationOnce(async () => {
      // Simulate a user edit after we appended the bible, before linking fails.
      await universeSvc.updateUniverse(existingUniverse.id, (current) => ({
        characters: current.characters.map((entry) => entry.name === 'Existing'
          ? { ...entry, background: 'Concurrent edit' }
          : entry),
        places: current.places.map((entry) => ({ ...entry, description: 'Concurrent edit to new place' })),
      }));
      throw new Error('link failed');
    });
    try {
      await expect(promoteWorkToPipeline(work.id)).rejects.toThrow('link failed');
    } finally {
      spy.mockRestore();
    }
    const saved = await universeSvc.getUniverse(existingUniverse.id);
    expect(saved.characters).toHaveLength(1);
    expect(saved.characters[0]).toMatchObject({ name: 'Existing', background: 'Concurrent edit' });
    expect(saved.places).toHaveLength(1);
    expect(saved.places[0]).toMatchObject({ name: 'New Place', description: 'Concurrent edit to new place' });
    expect(saved.objects).toEqual([]);
    expect(await seriesSvc.listSeries()).toEqual([]);
    expect(await issuesSvc.listIssues()).toEqual([]);
  });

  promotionTest('refuses overflow without silently truncating the attached canon or linking a partial promotion', async () => {
    const universe = await universeSvc.createUniverse({
      name: 'Full Realm',
      objects: Array.from({ length: BIBLE_LIMITS.ENTRIES_PER_BIBLE_MAX }, (_, i) => ({ name: `Object ${i}` })),
    });
    const work = await wrLocal.createWork({ title: 'Full Chapter', kind: 'short-story', universeId: universe.id });
    await wrLocal.saveDraftBody(work.id, 'A new object appears.');
    await createObject(work.id, { name: 'Extra Object' });
    await expect(promoteWorkToPipeline(work.id)).rejects.toMatchObject({ status: 409, code: 'WR_PROMOTE_CANON_LIMIT' });
    expect(await universeSvc.getUniverse(universe.id)).toEqual(universe);
    expect(await seriesSvc.listSeries()).toEqual([]);
    expect(await issuesSvc.listIssues()).toEqual([]);
  });

  promotionTest('rejects when an attached universeId is missing or deleted and creates zero universes, series, or issues', async () => {
    const work = await wrLocal.createWork({
      title: 'Orphaned Destination',
      kind: 'short-story',
      universeId: 'missing-universe-1234',
    });
    await wrLocal.saveDraftBody(work.id, 'The bridge vanished in the fog.');

    let caught;
    try {
      await promoteWorkToPipeline(work.id);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeDefined();
    expect(caught.code).toBe(ERR_ATTACHED_UNIVERSE_MISSING);
    expect(await universeSvc.listUniverses()).toEqual([]);
    expect(await seriesSvc.listSeries()).toEqual([]);
    expect(await issuesSvc.listIssues()).toEqual([]);
    const reloaded = await wrLocal.getWork(work.id);
    expect(reloaded.pipelineSeriesId ?? null).toBeNull();
    expect(reloaded.pipelineIssueId ?? null).toBeNull();
  });

  promotionTest('propagates a transient store failure on attached universe lookup without creating any universes, series, or issues', async () => {
    const existingUniverse = await universeSvc.createUniverse({ name: 'Existing Realm', description: 'Shared canon' });
    const work = await wrLocal.createWork({ title: 'Transient Error Chapter', kind: 'short-story', universeId: existingUniverse.id });
    await wrLocal.saveDraftBody(work.id, 'A sudden storm cut the relay.');

    const storeSpy = vi.spyOn(universeSvc.store(), 'loadOne').mockRejectedValueOnce(new Error('EIO: transient store read failure'));
    try {
      await expect(promoteWorkToPipeline(work.id)).rejects.toThrow('EIO: transient store read failure');
    } finally {
      storeSpy.mockRestore();
    }

    expect((await universeSvc.listUniverses()).map((u) => u.id)).toEqual([existingUniverse.id]);
    expect(await seriesSvc.listSeries()).toEqual([]);
    expect(await issuesSvc.listIssues()).toEqual([]);
  });

  promotionTest('does not delete an existing attached universe if a downstream write fails and rolls back', async () => {
    const existingUniverse = await universeSvc.createUniverse({ name: 'Existing Realm', description: 'Shared canon' });
    const work = await wrLocal.createWork({ title: 'Rollback Chapter', kind: 'short-story', universeId: existingUniverse.id });
    await wrLocal.saveDraftBody(work.id, 'The signal failed mid-transmission.');

    const issueSpy = vi.spyOn(issuesSvc, 'createIssue').mockRejectedValueOnce(new Error('issue write failed'));
    try {
      await expect(promoteWorkToPipeline(work.id)).rejects.toThrow('issue write failed');
    } finally {
      issueSpy.mockRestore();
    }

    expect((await universeSvc.listUniverses()).map((u) => u.id)).toEqual([existingUniverse.id]);
    expect(await seriesSvc.listSeries()).toEqual([]);
    expect(await issuesSvc.listIssues()).toEqual([]);
  });
});
