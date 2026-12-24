import { mockDeleteIssue, mockEnsureIssue, realIssuesRef } from './importer.test.fixture.js';
import { describe, it, expect } from 'vitest';
const importerSvc = await import('./importer.js');
const universeSvc = await import('./universeBuilder.js');
const seriesSvc = await import('./pipeline/series.js');
const issuesSvc = await import('./pipeline/issues.js');

async function setupForCommit() {
  // Create the universe + series the analyze phase would have created, then
  // exercise commitImport directly with a hand-shaped payload.
  //
  // ephemeral:true keeps the fixtures out of peer-sync. Without it, the
  // create*-time `autoSubscribeRecordToAllPeers` reads the LIVE peer
  // registry (instances.json is NOT mocked by PATHS — only fileUtils.js
  // PATHS is, and instances.js resolves its own file paths) and fans the
  // fixture out to every actual peer, leaving "Commit U" / "Commit S"
  // records on the user's null sync machine after every test run.
  //
  // importDraft:true models what analyzeImport stamps on a brand-new shell, so
  // commitImport's promotion (which gates strictly on importDraft) clears both
  // flags — matching the real analyze→commit lifecycle.
  const uni = await universeSvc.createUniverse({ name: 'Commit U', ephemeral: true, importDraft: true });
  const ser = await seriesSvc.createSeries({ name: 'Commit S', universeId: uni.id, ephemeral: true, importDraft: true });
  return { uni, ser };
}

describe('commitImport', () => {


  // Round-12 review: cross-universe guard must refuse commit when the
  // series has NO universeId (legacy / hand-edited data), not just when
  // it differs. Previously a falsy universeId silently bypassed the
  // guard and let the importer re-home the series.
  it('refuses commit when the series has no universeId', async () => {
    const uni = await universeSvc.createUniverse({ name: 'Linkless U' });
    const ser = await seriesSvc.createSeries({ name: 'Linkless S' });
    // sanitizeSeries normalizes a missing universeId to null. Confirm
    // the precondition before exercising the guard.
    expect(ser.universeId).toBeFalsy();
    await expect(importerSvc.commitImport({
      universeId: uni.id, seriesId: ser.id,
      canonSelections: { characters: [], places: [], objects: [] },
      arc: null,
      seasons: [],
      issues: [{ title: 'I1', arcPosition: 1, proseExcerpt: 'p' }],
    })).rejects.toMatchObject({
      code: importerSvc.ERR_VALIDATION,
      message: expect.stringMatching(/no universeId/i),
    });
  });

  // Round-10 review: round-9's auto-assign fix only covered the omitted
  // case. An incoming issue that EXPLICITLY sets `arcPosition: 1` while
  // the series already holds an issue at position 1 must be rejected
  // fail-fast, not silently land a duplicate.
  it('refuses commit when an explicit arcPosition collides with an existing issue', async () => {
    const { uni, ser } = await setupForCommit();
    await importerSvc.commitImport({
      universeId: uni.id, seriesId: ser.id,
      canonSelections: { characters: [], places: [], objects: [] },
      arc: null,
      seasons: [],
      issues: [{ title: 'I1', arcPosition: 1, proseExcerpt: 'p1' }],
    });
    await expect(importerSvc.commitImport({
      universeId: uni.id, seriesId: ser.id,
      canonSelections: { characters: [], places: [], objects: [] },
      arc: null,
      seasons: [],
      // Explicit arcPosition 1 — already used by I1 above.
      issues: [{ title: 'Collision', arcPosition: 1, proseExcerpt: 'p2' }],
    })).rejects.toMatchObject({
      code: importerSvc.ERR_VALIDATION,
      message: expect.stringMatching(/collides with an existing issue/i),
    });
    // No issue created — the gate fires before createIssue.
    const all = await issuesSvc.listIssues({ seriesId: ser.id });
    expect(all).toHaveLength(1);
  });

  // Round-9 review: arcPosition auto-assign must seed `nextFreeArcPos`
  // from the union of explicit incoming positions AND pre-existing
  // series.issues[].arcPosition — re-import on a series that already
  // has issues at [1..3] would otherwise auto-assign starting at 1 again
  // and create duplicate positions silently.
  it('arcPosition auto-assign on re-import skips arcPositions already used by existing issues', async () => {
    const { uni, ser } = await setupForCommit();
    // First pass: seed three issues at arcPositions 1, 2, 3.
    await importerSvc.commitImport({
      universeId: uni.id, seriesId: ser.id,
      canonSelections: { characters: [], places: [], objects: [] },
      arc: null,
      seasons: [],
      issues: [
        { title: 'I1', arcPosition: 1, proseExcerpt: 'p1' },
        { title: 'I2', arcPosition: 2, proseExcerpt: 'p2' },
        { title: 'I3', arcPosition: 3, proseExcerpt: 'p3' },
      ],
    });
    // Second pass: two new issues with NO arcPosition. Must auto-assign
    // to 4 and 5, not collide with 1 and 2.
    const second = await importerSvc.commitImport({
      universeId: uni.id, seriesId: ser.id,
      canonSelections: { characters: [], places: [], objects: [] },
      arc: null,
      seasons: [],
      issues: [
        { title: 'I4 — auto', proseExcerpt: 'p4' },
        { title: 'I5 — auto', proseExcerpt: 'p5' },
      ],
    });
    expect(second.createdIssueIds).toHaveLength(2);
    const i4 = await issuesSvc.getIssue(second.createdIssueIds[0]);
    const i5 = await issuesSvc.getIssue(second.createdIssueIds[1]);
    expect(i4.arcPosition).toBe(4);
    expect(i5.arcPosition).toBe(5);
    // And the full series now has 5 issues, no collisions on arcPosition.
    const allIssues = await issuesSvc.listIssues({ seriesId: ser.id });
    const positions = allIssues.map((i) => i.arcPosition).sort((a, b) => a - b);
    expect(positions).toEqual([1, 2, 3, 4, 5]);
  });

  // Round-8 review: fallbackSeasonId must pick the LOWEST-NUMBERED season,
  // not array-position [0]. After mergeSeasons the array order is
  // `[...retained, ...incomingBuilt]` — retained existing seasons come
  // first regardless of number, so a series with [season 2, season 3] that
  // receives a new season 1 would otherwise pick season 2 as "fallback".
  it('fallbackSeasonId picks the lowest-numbered season, not array[0]', async () => {
    const { uni, ser } = await setupForCommit();

    // First pass: seed seasons 2 and 3 (skip 1).
    await importerSvc.commitImport({
      universeId: uni.id, seriesId: ser.id,
      canonSelections: { characters: [], places: [], objects: [] },
      arc: null,
      seasons: [
        { number: 2, title: 'Two', logline: 'a', synopsis: '', endingHook: '' },
        { number: 3, title: 'Three', logline: 'b', synopsis: '', endingHook: '' },
      ],
      issues: [{ title: 'I1', arcPosition: 1, proseExcerpt: 'p1' }],
    });

    // Second pass: add season 1 + an issue with no seasonNumber. The
    // fallback must land it in season 1 (the new lowest), even though
    // mergeSeasons returns [retained_2, retained_3, new_1] in that order.
    const second = await importerSvc.commitImport({
      universeId: uni.id, seriesId: ser.id,
      canonSelections: { characters: [], places: [], objects: [] },
      arc: null,
      seasons: [{ number: 1, title: 'One', logline: 'c', synopsis: '', endingHook: '' }],
      issues: [{ title: 'I-no-season', arcPosition: 4, proseExcerpt: 'p4' }],
    });

    const created = await issuesSvc.getIssue(second.createdIssueIds[0]);
    const seasonOne = second.series.seasons.find((s) => s.number === 1);
    expect(seasonOne).toMatchObject({ id: expect.stringMatching(/^sea-/), title: 'One', logline: 'c' });
    expect(created.seasonId).toBe(seasonOne.id);
  });

  // Round-8 review: remappedIssues entries now carry actualSeasonNumber
  // and actualSeasonTitle so the client toast can name the season
  // precisely instead of saying a generic "first season".
  it('remappedIssues entries carry actualSeasonNumber + actualSeasonTitle', async () => {
    const { uni, ser } = await setupForCommit();
    // Seed season 1 only; the next commit references a non-existent season 99
    // — the issue must land in season 1 and the remap entry must surface it.
    const result = await importerSvc.commitImport({
      universeId: uni.id, seriesId: ser.id,
      canonSelections: { characters: [], places: [], objects: [] },
      arc: null,
      seasons: [{ number: 1, title: 'Foundry', logline: 'open', synopsis: '', endingHook: '' }],
      issues: [
        { title: 'A', arcPosition: 1, seasonNumber: 99, proseExcerpt: 'pa' },
      ],
    });
    expect(result.remappedIssues).toHaveLength(1);
    const remap = result.remappedIssues[0];
    expect(remap.requestedSeasonNumber).toBe(99);
    expect(remap.actualSeasonNumber).toBe(1);
    expect(remap.actualSeasonTitle).toBe('Foundry');
    expect(remap.actualSeasonId).toMatch(/^sea-/);
    expect(remap.actualSeasonId).toBe(result.series.seasons[0].id);
  });

  // Round-8 review: missing test for the ERR_PARTIAL_COMMIT_ISSUES rollback
  // path. Inject a createIssue failure on the 2nd of 3 issues; assert that
  // the rollback deletes the 1st (already created), surfaces the partial
  // code, and leaves the universe + series writes intact (those are
  // idempotent + user-confirmed, so we don't roll them back).
  it('rolls back created issues + throws ERR_PARTIAL_COMMIT_ISSUES when createIssue fails mid-loop', async () => {
    const { uni, ser } = await setupForCommit();
    let call = 0;
    mockEnsureIssue.mockImplementation(async (...args) => {
      call++;
      if (call === 2) throw new Error('simulated mid-loop FS error');
      return realIssuesRef.current.ensureIssueWithId(...args);
    });

    await expect(importerSvc.commitImport({
      universeId: uni.id, seriesId: ser.id,
      canonSelections: { characters: [{ name: 'Aria' }], places: [], objects: [] },
      arc: { logline: 'A', summary: 'S', shape: 'man-in-hole' },
      seasons: [{ number: 1, title: 'S1', logline: '', synopsis: '', endingHook: '' }],
      issues: [
        { title: 'I1', arcPosition: 1, proseExcerpt: 'p1' },
        { title: 'I2', arcPosition: 2, proseExcerpt: 'p2' },
        { title: 'I3', arcPosition: 3, proseExcerpt: 'p3' },
      ],
    })).rejects.toMatchObject({
      code: 'IMPORTER_PARTIAL_COMMIT_ISSUES',
      message: expect.stringMatching(/universe and series were updated.*simulated mid-loop FS error/i),
      // The client uses these fields to retry without overwriting the arc, seasons or canon.
      context: {
        universeId: uni.id, seriesId: ser.id, arcAlreadyPersisted: true, skipArcOnRetry: true, survivingIssueIds: [],
      },
    });

    // Universe + series writes survive (user-confirmed, idempotent).
    const universeAfter = await universeSvc.getUniverse(uni.id);
    expect(universeAfter.characters.some((c) => c.name === 'Aria')).toBe(true);
    const seriesAfter = await seriesSvc.getSeries(ser.id);
    expect(seriesAfter.arc?.shape).toBe('man-in-hole');
    expect(seriesAfter.seasons).toHaveLength(1);

    // No leftover issues from the partial loop.
    const issuesAfter = await issuesSvc.listIssues({ seriesId: ser.id });
    expect(issuesAfter).toHaveLength(0);
  });

  // Round-N: replaceMode behavior. Seed a series with one issue + one arc
  // shape; re-commit with replaceMode=true and assert the existing issue
  // is wiped, the new issue is created, and the arc was overwritten.
  it('replaceMode=true wipes existing issues + overwrites arc + seasons', async () => {
    const { uni, ser } = await setupForCommit();
    // Seed pass — one issue, one season, "rags-to-riches" arc.
    await importerSvc.commitImport({
      universeId: uni.id,
      seriesId: ser.id,
      canonSelections: { characters: [], places: [], objects: [] },
      arc: { logline: 'Old', summary: 'Old', shape: 'rags-to-riches' },
      seasons: [{ number: 1, title: 'Old S1', logline: '', synopsis: '', endingHook: '' }],
      issues: [{ title: 'Old Issue', arcPosition: 1, proseExcerpt: 'old prose' }],
    });
    const beforeIssues = await issuesSvc.listIssues({ seriesId: ser.id });
    expect(beforeIssues).toHaveLength(1);

    // Replace pass — different arc shape, different issue.
    const result = await importerSvc.commitImport({
      universeId: uni.id,
      seriesId: ser.id,
      canonSelections: { characters: [], places: [], objects: [] },
      arc: { logline: 'New', summary: 'New', shape: 'tragedy' },
      seasons: [{ number: 1, title: 'New S1', logline: '', synopsis: '', endingHook: '' }],
      issues: [{ title: 'New Issue', arcPosition: 1, proseExcerpt: 'new prose' }],
      replaceMode: true,
    });

    // Old issue gone, only new issue remains.
    const afterIssues = await issuesSvc.listIssues({ seriesId: ser.id });
    expect(afterIssues).toHaveLength(1);
    expect(afterIssues[0].title).toBe('New Issue');
    expect(result.createdIssueIds).toEqual([afterIssues[0].id]);
    // Arc was overwritten — shape is now `tragedy`.
    expect(result.series.arc.shape).toBe('tragedy');
    expect(result.series.arc.logline).toBe('New');
    // Season title was overwritten.
    expect(result.series.seasons[0].title).toBe('New S1');
  });

  // Copilot review: in replaceMode, a swallowed per-issue delete failure
  // would leave the old issue on disk AND create a new one with a reused
  // arcPosition (additive-mode's collision check is skipped in replace),
  // producing duplicates the additive path explicitly rejects. The fix is
  // to abort the commit before any new state is written if any delete
  // fails. This test pins that contract — single-issue case: nothing got
  // deleted before the failure, so the abort is fully transactional.
  it('replaceMode=true aborts the commit when a delete fails — no new issues, arc unchanged', async () => {
    const { uni, ser } = await setupForCommit();
    // Seed pass — one issue, arc shape `rags-to-riches`.
    await importerSvc.commitImport({
      universeId: uni.id,
      seriesId: ser.id,
      canonSelections: { characters: [], places: [], objects: [] },
      arc: { logline: 'Old', summary: 'Old', shape: 'rags-to-riches' },
      seasons: [],
      issues: [{ title: 'Old Issue', arcPosition: 1, proseExcerpt: 'old prose' }],
    });
    const beforeIssues = await issuesSvc.listIssues({ seriesId: ser.id });
    expect(beforeIssues).toHaveLength(1);
    const seededIssueId = beforeIssues[0].id;

    // Inject a delete failure for the seeded issue id.
    mockDeleteIssue.mockImplementationOnce(async () => {
      throw new Error('disk full');
    });

    // Replace pass — should abort before universe/series/issue writes.
    await expect(importerSvc.commitImport({
      universeId: uni.id,
      seriesId: ser.id,
      canonSelections: { characters: [], places: [], objects: [] },
      arc: { logline: 'New', summary: 'New', shape: 'tragedy' },
      seasons: [],
      issues: [{ title: 'New Issue', arcPosition: 1, proseExcerpt: 'new prose' }],
      replaceMode: true,
    })).rejects.toThrowError(/Replace mode aborted on first delete failure/);

    // Old issue still on disk, no new issue created.
    const afterIssues = await issuesSvc.listIssues({ seriesId: ser.id });
    expect(afterIssues).toHaveLength(1);
    expect(afterIssues[0].id).toBe(seededIssueId);
    expect(afterIssues[0].title).toBe('Old Issue');
    // Arc shape was NOT overwritten — series write never happened.
    const seriesAfter = await seriesSvc.getSeries(ser.id);
    expect(seriesAfter.arc.shape).toBe('rags-to-riches');
    expect(seriesAfter.arc.logline).toBe('Old');
  });

  // Second Copilot review iteration: aborting on the FIRST delete failure
  // (not after looping through all of them) minimizes the destructive
  // surface. With 3 seeded issues + a failure injected on the 2nd call,
  // only 1 should be deleted before the abort fires — the 3rd issue's
  // delete must NEVER be attempted.
  it('replaceMode=true aborts on the FIRST delete failure, leaving subsequent issues untouched', async () => {
    const { uni, ser } = await setupForCommit();
    // Seed pass — three issues at arcPositions 1, 2, 3.
    await importerSvc.commitImport({
      universeId: uni.id,
      seriesId: ser.id,
      canonSelections: { characters: [], places: [], objects: [] },
      arc: null,
      seasons: [],
      issues: [
        { title: 'Old A', arcPosition: 1, proseExcerpt: 'a' },
        { title: 'Old B', arcPosition: 2, proseExcerpt: 'b' },
        { title: 'Old C', arcPosition: 3, proseExcerpt: 'c' },
      ],
    });
    const seeded = await issuesSvc.listIssues({ seriesId: ser.id });
    expect(seeded).toHaveLength(3);

    // First call succeeds (real passthrough); second call throws; we must
    // never reach a third call. Track call count + which id failed.
    let deleteCallCount = 0;
    let failedId = null;
    mockDeleteIssue.mockImplementation(async (id) => {
      deleteCallCount += 1;
      if (deleteCallCount === 2) {
        failedId = id;
        throw new Error('disk full');
      }
      return realIssuesRef.current.deleteIssue(id);
    });

    await expect(importerSvc.commitImport({
      universeId: uni.id,
      seriesId: ser.id,
      canonSelections: { characters: [], places: [], objects: [] },
      arc: null,
      seasons: [],
      issues: [{ title: 'New', arcPosition: 1, proseExcerpt: 'new' }],
      replaceMode: true,
    })).rejects.toThrowError(/Replace mode aborted on first delete failure/);

    // Exactly two delete calls happened (one success + one failure);
    // the third issue was NEVER touched.
    expect(deleteCallCount).toBe(2);

    // Two issues remain on disk: the one that failed to delete, and the
    // one that was never attempted. Exactly one issue was actually
    // deleted before the abort.
    const remaining = await issuesSvc.listIssues({ seriesId: ser.id });
    expect(remaining).toHaveLength(2);
    expect(remaining.map((i) => i.id)).toContain(failedId);
    // No new issue was created — replace aborted before issue-loop.
    expect(remaining.map((i) => i.title)).not.toContain('New');
  });

  // Same arcPosition between old + new issues — additive mode would reject
  // with "explicit arcPosition collides", but replaceMode wipes the old
  // first so the collision is gone by the time we write the new set.
  it('replaceMode=true tolerates arcPosition reuse from the wiped set', async () => {
    const { uni, ser } = await setupForCommit();
    await importerSvc.commitImport({
      universeId: uni.id,
      seriesId: ser.id,
      canonSelections: { characters: [], places: [], objects: [] },
      arc: null,
      seasons: [],
      issues: [{ title: 'Old', arcPosition: 1, proseExcerpt: 'old' }],
    });
    // Same arcPosition=1 — additive would throw, replace accepts.
    const result = await importerSvc.commitImport({
      universeId: uni.id,
      seriesId: ser.id,
      canonSelections: { characters: [], places: [], objects: [] },
      arc: null,
      seasons: [],
      issues: [{ title: 'New', arcPosition: 1, proseExcerpt: 'new' }],
      replaceMode: true,
    });
    expect(result.createdIssueIds).toHaveLength(1);
    const after = await issuesSvc.listIssues({ seriesId: ser.id });
    expect(after).toHaveLength(1);
    expect(after[0].title).toBe('New');
    expect(after[0].arcPosition).toBe(1);
  });
});
