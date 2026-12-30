/**
 * issueCrud.test.js
 *
 * Create/read/list/update/delete, numbering and season reassignment. Split from issues.test.js (#16214); shared mocks and state live in
 * issues.testFixtures.js.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockNoPeerSync, mockNoPeers } from '../../lib/mockPathsDataRoot.js';

// vi.mock factories are hoisted above imports; the shared fixtures module is
// loaded the same way.
const h = await vi.hoisted(() => import('./issues.testFixtures.js'));

vi.mock('../../lib/fileUtils.js', () => h.fileUtilsFactory());
vi.mock('../../lib/conflictJournal.js', (importOriginal) => h.conflictJournalFactory(importOriginal));
vi.mock('node:crypto', () => h.cryptoFactory());
vi.mock('../instances.js', () => mockNoPeers());
vi.mock('../sharing/peerSync.js', () => mockNoPeerSync());
vi.mock('./seriesCoverImage.js', () => h.coverRefresh);

const { coverRefresh } = h;
const svc = await import('./issues.js');
const seriesSvc = await import('./series.js');
const seasonsSvc = await import('./seasons.js');
const cj = await import('../../lib/conflictJournal.js');

describe('pipeline issues service', () => {
  beforeEach(() => {
    h.resetFixtures(cj);
  });

  it('createIssue assigns iss- id and auto-numbers within a series', async () => {
    const a = await svc.createIssue({ seriesId: 'ser-1', title: 'First' });
    const b = await svc.createIssue({ seriesId: 'ser-1', title: 'Second' });
    const c = await svc.createIssue({ seriesId: 'ser-2', title: 'Other series first' });
    expect(a.id).toMatch(/^iss-/);
    expect(a.number).toBe(1);
    expect(b.number).toBe(2);
    expect(c.number).toBe(1); // independent counter per series
  });

  describe('volume-ordered numbering', () => {
    const setupTwoVolumeSeries = async () => {
      const series = await seriesSvc.createSeries({ name: 'Saga' });
      const v1 = await seasonsSvc.createSeason(series.id, { title: 'Volume 1', number: 1 });
      const v2 = await seasonsSvc.createSeason(series.id, { title: 'Volume 2', number: 2 });
      return { series, v1, v2 };
    };

    it('reads full records only for the affected series and writes only changed siblings', async () => {
      const { series, v1, v2 } = await setupTwoVolumeSeries();
      await svc.createIssue({ seriesId: 'ser-unrelated', title: 'Other' });
      const anchor = await svc.createIssue({ seriesId: series.id, seasonId: v1.id, arcPosition: 1, title: 'Anchor' });
      const tail = await svc.createIssue({
        seriesId: series.id, seasonId: v2.id, title: 'Tail',
        stages: { prose: { runHistory: [{ runId: 'earlier', output: 'draft' }] } },
      });
      const store = svc.issueStore();
      const all = vi.spyOn(store, 'loadAll');
      const scoped = vi.spyOn(store, 'loadAllForSeries');
      const pair = vi.spyOn(store, 'loadAllForSeriesIds');
      const writes = vi.spyOn(store, 'saveOneNow');
      const expectWrites = (...ids) => {
        expect(writes.mock.calls.map(([id]) => id).sort()).toEqual(ids.sort());
        writes.mockClear();
      };

      const mid = await svc.createIssue({ seriesId: series.id, seasonId: v1.id, arcPosition: 2, title: 'Middle' });
      expectWrites(mid.id, tail.id);
      expect(await svc.getIssue(tail.id)).toMatchObject({
        number: 3, stages: { prose: { runHistory: [{ runId: 'earlier', output: 'draft' }] } },
      });
      await svc.updateIssue(mid.id, () => ({ arcPosition: 3 }));
      expectWrites(mid.id);
      await svc.deleteIssue(mid.id);
      expectWrites(mid.id, tail.id);
      await svc.bulkReassignSeason(series.id, v2.id, v1.id);
      expectWrites(tail.id, anchor.id);
      await svc.recomputeIssueNumbersForSeries(series.id);
      expectWrites();
      await svc.reassignIssuesToSeries('ser-unrelated', series.id);
      expect(pair).toHaveBeenCalledExactlyOnceWith(['ser-unrelated', series.id]);
      expect(writes.mock.calls.map(([, issue]) => issue.title)).toEqual(['Other']);
      expect(all).not.toHaveBeenCalled();
      expect(scoped.mock.calls.every(([id, opts]) => id === series.id && opts?.withHistory !== false)).toBe(true);
    });

    it('keeps a planned id unique across concurrent inserts in different series', async () => {
      const id = 'iss-planned';
      const results = await Promise.allSettled([
        svc.ensureIssueWithId(id, { seriesId: 'ser-a', title: 'First' }),
        svc.insertIssueWithId({ id, seriesId: 'ser-b', title: 'Second' }),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.find((r) => r.status === 'rejected')?.reason.code).toBe(svc.ERR_DUPLICATE);
    });

    it('issues number contiguously across volumes in season order', async () => {
      const { series, v1, v2 } = await setupTwoVolumeSeries();
      // V1 first (10 issues), then V2 (3 issues) — V2 should start at #11.
      for (let i = 1; i <= 10; i += 1) {
        await svc.createIssue({ seriesId: series.id, seasonId: v1.id, arcPosition: i, title: `V1 E${i}` });
      }
      for (let i = 1; i <= 3; i += 1) {
        await svc.createIssue({ seriesId: series.id, seasonId: v2.id, arcPosition: i, title: `V2 E${i}` });
      }
      const list = await svc.listIssues({ seriesId: series.id });
      const v1Numbers = list.filter((i) => i.seasonId === v1.id).map((i) => i.number).sort((a, b) => a - b);
      const v2Numbers = list.filter((i) => i.seasonId === v2.id).map((i) => i.number).sort((a, b) => a - b);
      expect(v1Numbers).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      expect(v2Numbers).toEqual([11, 12, 13]);
    });

    it('adding an issue to V1 shifts V2 numbers up', async () => {
      const { series, v1, v2 } = await setupTwoVolumeSeries();
      // Seed V1 with 2, V2 with 2.
      await svc.createIssue({ seriesId: series.id, seasonId: v1.id, arcPosition: 1, title: 'V1 E1' });
      await svc.createIssue({ seriesId: series.id, seasonId: v1.id, arcPosition: 2, title: 'V1 E2' });
      const v2first = await svc.createIssue({ seriesId: series.id, seasonId: v2.id, arcPosition: 1, title: 'V2 E1' });
      const v2second = await svc.createIssue({ seriesId: series.id, seasonId: v2.id, arcPosition: 2, title: 'V2 E2' });
      expect(v2first.number).toBe(3);
      expect(v2second.number).toBe(4);
      // Add a third issue to V1 — V2 should shift from #3..4 to #4..5.
      await svc.createIssue({ seriesId: series.id, seasonId: v1.id, arcPosition: 3, title: 'V1 E3' });
      const after = await svc.listIssues({ seriesId: series.id });
      const v2NumbersAfter = after.filter((i) => i.seasonId === v2.id).map((i) => i.number).sort((a, b) => a - b);
      expect(v2NumbersAfter).toEqual([4, 5]);
    });

    it('deleting an issue compacts the sequence', async () => {
      const { series, v1, v2 } = await setupTwoVolumeSeries();
      const a = await svc.createIssue({ seriesId: series.id, seasonId: v1.id, arcPosition: 1, title: 'V1 E1' });
      await svc.createIssue({ seriesId: series.id, seasonId: v1.id, arcPosition: 2, title: 'V1 E2' });
      await svc.createIssue({ seriesId: series.id, seasonId: v2.id, arcPosition: 1, title: 'V2 E1' });
      await svc.deleteIssue(a.id);
      const after = await svc.listIssues({ seriesId: series.id });
      expect(after.map((i) => i.number)).toEqual([1, 2]);
    });

    it('changes to a later volume do not move earlier volumes', async () => {
      const { series, v1, v2 } = await setupTwoVolumeSeries();
      const v1a = await svc.createIssue({ seriesId: series.id, seasonId: v1.id, arcPosition: 1, title: 'V1 E1' });
      const v1b = await svc.createIssue({ seriesId: series.id, seasonId: v1.id, arcPosition: 2, title: 'V1 E2' });
      await svc.createIssue({ seriesId: series.id, seasonId: v2.id, arcPosition: 1, title: 'V2 E1' });
      // Append another V2 issue — V1's persisted numbers must not change.
      await svc.createIssue({ seriesId: series.id, seasonId: v2.id, arcPosition: 2, title: 'V2 E2' });
      const after = await svc.listIssues({ seriesId: series.id });
      const refetchedV1a = after.find((i) => i.id === v1a.id);
      const refetchedV1b = after.find((i) => i.id === v1b.id);
      expect(refetchedV1a.number).toBe(1);
      expect(refetchedV1b.number).toBe(2);
    });

    it('reordering season numbers triggers full series renumber', async () => {
      const { series, v1, v2 } = await setupTwoVolumeSeries();
      await svc.createIssue({ seriesId: series.id, seasonId: v1.id, arcPosition: 1, title: 'V1 E1' });
      await svc.createIssue({ seriesId: series.id, seasonId: v1.id, arcPosition: 2, title: 'V1 E2' });
      await svc.createIssue({ seriesId: series.id, seasonId: v2.id, arcPosition: 1, title: 'V2 E1' });
      await svc.createIssue({ seriesId: series.id, seasonId: v2.id, arcPosition: 2, title: 'V2 E2' });
      // Swap volume order: make v2 come first.
      await seasonsSvc.updateSeason(series.id, v2.id, { number: 1 });
      await seasonsSvc.updateSeason(series.id, v1.id, { number: 2 });
      const after = await svc.listIssues({ seriesId: series.id });
      const v2Nums = after.filter((i) => i.seasonId === v2.id).map((i) => i.number).sort((a, b) => a - b);
      const v1Nums = after.filter((i) => i.seasonId === v1.id).map((i) => i.number).sort((a, b) => a - b);
      expect(v2Nums).toEqual([1, 2]);
      expect(v1Nums).toEqual([3, 4]);
    });
  });

  it('createIssue requires seriesId and title', async () => {
    await expect(svc.createIssue({ title: 'x' })).rejects.toMatchObject({ code: svc.ERR_VALIDATION });
    await expect(svc.createIssue({ seriesId: 'ser-1' })).rejects.toMatchObject({ code: svc.ERR_VALIDATION });
  });

  it('every stage is initialized to "empty"', async () => {
    const i = await svc.createIssue({ seriesId: 'ser-1', title: 'First' });
    for (const id of svc.STAGE_IDS) {
      expect(i.stages[id].status).toBe('empty');
      expect(i.stages[id].output).toBe('');
      // Per-stage lock defaults to false so existing issues stay regenerable.
      expect(i.stages[id].locked).toBe(false);
    }
  });

  it('listIssues filters by seriesId and orders by number', async () => {
    await svc.createIssue({ seriesId: 'ser-1', title: 'Issue 1' });
    await svc.createIssue({ seriesId: 'ser-2', title: 'Other 1' });
    await svc.createIssue({ seriesId: 'ser-1', title: 'Issue 2' });
    const list1 = await svc.listIssues({ seriesId: 'ser-1' });
    expect(list1.map((i) => i.number)).toEqual([1, 2]);
    expect(list1.every((i) => i.seriesId === 'ser-1')).toBe(true);
  });

  describe('listIssues pagination', () => {
    it('returns raw array when paginated is false (legacy default)', async () => {
      await svc.createIssue({ seriesId: 'ser-1', title: 'A' });
      await svc.createIssue({ seriesId: 'ser-1', title: 'B' });
      const result = await svc.listIssues({ seriesId: 'ser-1' });
      expect(Array.isArray(result)).toBe(true);
      expect(result).toHaveLength(2);
    });

    it('returns paginated envelope when paginated:true', async () => {
      await svc.createIssue({ seriesId: 'ser-1', title: 'A' });
      await svc.createIssue({ seriesId: 'ser-1', title: 'B' });
      await svc.createIssue({ seriesId: 'ser-1', title: 'C' });
      const result = await svc.listIssues({ seriesId: 'ser-1', offset: 0, limit: 2, paginated: true });
      expect(result.total).toBe(3);
      expect(result.offset).toBe(0);
      expect(result.limit).toBe(2);
      expect(result.items).toHaveLength(2);
      expect(result.items[0].title).toBe('A');
      expect(result.items[1].title).toBe('B');
    });

    it('respects offset when paginated:true', async () => {
      await svc.createIssue({ seriesId: 'ser-1', title: 'A' });
      await svc.createIssue({ seriesId: 'ser-1', title: 'B' });
      await svc.createIssue({ seriesId: 'ser-1', title: 'C' });
      const result = await svc.listIssues({ seriesId: 'ser-1', offset: 2, limit: 10, paginated: true });
      expect(result.total).toBe(3);
      expect(result.items).toHaveLength(1);
      expect(result.items[0].title).toBe('C');
    });

    it('offset beyond total returns empty items but correct total', async () => {
      await svc.createIssue({ seriesId: 'ser-1', title: 'A' });
      const result = await svc.listIssues({ seriesId: 'ser-1', offset: 100, limit: 10, paginated: true });
      expect(result.total).toBe(1);
      expect(result.items).toHaveLength(0);
    });
  });

  describe('list endpoints opt into runHistory strip', () => {
    // List payloads (sidebar, per-series list) never render runHistory,
    // and each text stage can hold up to 5 × ~600KB entries. Routes
    // pass `withHistory: false` so a maxed-out issue doesn't ship ~12MB
    // per read. The default stays `true` because `exportSeries` (and
    // other internal callers) round-trip the full record into bucket
    // exports; defaulting to strip would silently lose history on
    // receiving peers. Detail reads (`getIssue`) keep the full shape.
    const seedWithHistory = async () => {
      const i = await svc.createIssue({ seriesId: 'ser-1', title: 'With history' });
      await svc.updateStage(i.id, 'idea', { status: 'ready', input: 'seed', output: 'v1', lastRunId: 'r1' });
      await svc.updateStage(i.id, 'idea', { status: 'ready', input: 'seed', output: 'v2', lastRunId: 'r2' });
      return i;
    };

    it('listIssues default preserves runHistory (regression guard for exportSeries)', async () => {
      await seedWithHistory();
      const list = await svc.listIssues({ seriesId: 'ser-1' });
      expect(list).toHaveLength(1);
      expect(list[0].stages.idea.runHistory).toHaveLength(1);
      expect(list[0].stages.idea.runHistory[0].runId).toBe('r1');
    });

    it('listIssues withHistory:false strips runHistory but keeps active stage fields', async () => {
      await seedWithHistory();
      const list = await svc.listIssues({ seriesId: 'ser-1', withHistory: false });
      expect(list).toHaveLength(1);
      expect(list[0].stages.idea.runHistory).toEqual([]);
      // Active stage fields survive the strip.
      expect(list[0].stages.idea.output).toBe('v2');
      expect(list[0].stages.idea.lastRunId).toBe('r2');
    });

    it('listIssues paginated + withHistory:false strips runHistory from items', async () => {
      await seedWithHistory();
      const result = await svc.listIssues({
        seriesId: 'ser-1', offset: 0, limit: 10, paginated: true, withHistory: false,
      });
      expect(result.items).toHaveLength(1);
      expect(result.items[0].stages.idea.runHistory).toEqual([]);
    });

    it('getIssue (detail read) keeps the full runHistory', async () => {
      const i = await seedWithHistory();
      const fresh = await svc.getIssue(i.id);
      expect(fresh.stages.idea.runHistory).toHaveLength(1);
      expect(fresh.stages.idea.runHistory[0].runId).toBe('r1');
    });
  });

  it('updateIssue partial patch preserves other fields', async () => {
    const i = await svc.createIssue({ seriesId: 'ser-1', title: 'First' });
    await svc.updateStage(i.id, 'idea', { status: 'ready', output: 'Beats here' });
    const updated = await svc.updateIssue(i.id, { status: 'shipped' });
    expect(updated.status).toBe('shipped');
    expect(updated.title).toBe('First');
    expect(updated.stages.idea.output).toBe('Beats here');
  });

  it('updateIssue stage patch merges per-stage fields instead of replacing', async () => {
    // A partial stage patch from the client (e.g. saving genConfig from a
    // settings drawer) must not erase the rest of that stage. The header
    // gen-config save in particular was deleting `scenes` and `cover` until
    // updateIssue was taught to per-stage-merge.
    const i = await svc.createIssue({ seriesId: 'ser-1', title: 'Merge me' });
    await svc.updateStage(i.id, 'storyboards', {
      status: 'edited',
      scenes: [{ slugline: 'INT. LAB', description: 'a scene' }],
    });
    await svc.updateStage(i.id, 'comicPages', {
      status: 'edited',
      pages: [{ panels: [{ description: 'panel one' }] }],
      cover: { script: 'cover concept', imageJobId: null, prompt: null },
    });

    // Patch only genConfig on storyboards — scenes must survive.
    const afterStoryboards = await svc.updateIssue(i.id, {
      stages: { storyboards: { genConfig: { imageMode: 'codex' } } },
    });
    expect(afterStoryboards.stages.storyboards.scenes).toHaveLength(1);
    expect(afterStoryboards.stages.storyboards.scenes[0].slugline).toBe('INT. LAB');
    expect(afterStoryboards.stages.storyboards.genConfig).toEqual({
      imageMode: 'codex', imageModelId: null, refineProvider: null, refineModel: null,
      applyCharacterLoras: true,
    });

    // Patch only cover on comicPages — pages must survive.
    const afterCover = await svc.updateIssue(i.id, {
      stages: { comicPages: { cover: { script: 'new concept' } } },
    });
    expect(afterCover.stages.comicPages.pages).toHaveLength(1);
    expect(afterCover.stages.comicPages.cover.script).toBe('new concept');
  });

  it('deep-merges cover sub-fields so a partial `{ cover: { script } }` patch preserves imageJobId/prompt', async () => {
    // Race regression: ComicScriptStage's textarea blur fires after a
    // "Render cover" mutation has persisted imageJobId. A naive shallow merge
    // would overwrite the imageJobId back to null. The deep-merge of `cover`
    // sub-fields keeps the freshly-queued render visible.
    const i = await svc.createIssue({ seriesId: 'ser-1', title: 'Deep merge' });
    await svc.updateStage(i.id, 'comicPages', {
      status: 'edited',
      cover: { script: 'old', imageJobId: 'job-abc12345', prompt: 'p1' },
    });
    const updated = await svc.updateIssue(i.id, {
      stages: { comicPages: { cover: { script: 'new' } } },
    });
    expect(updated.stages.comicPages.cover).toMatchObject({
      script: 'new',
      imageJobId: 'job-abc12345',
      prompt: 'p1',
    });
  });

  it('deep-merges backCover sub-fields so a partial script patch preserves rendered slots', async () => {
    // Back-cover script edits send `{ backCover: { script } }` only. Without
    // backCover in the deep-merge set, the whole slot was replaced and its
    // proof/final art references and in-flight jobId were cleared.
    const i = await svc.createIssue({ seriesId: 'ser-1', title: 'Back deep merge' });
    await svc.updateStage(i.id, 'comicPages', {
      status: 'edited',
      backCover: {
        script: 'old back',
        imageJobId: 'job-back1234',
        prompt: 'bp1',
        proofImage: { filename: 'back-proof.png', fromProof: true },
        finalImage: { filename: 'back-final.png', fromProof: false },
      },
    });
    const updated = await svc.updateIssue(i.id, {
      stages: { comicPages: { backCover: { script: 'new back' } } },
    });
    expect(updated.stages.comicPages.backCover).toMatchObject({
      script: 'new back',
      imageJobId: 'job-back1234',
      prompt: 'bp1',
      proofImage: { filename: 'back-proof.png' },
      finalImage: { filename: 'back-final.png', fromProof: false },
    });
  });

  it('treats `backCover: null` as an explicit clear, not a deep merge', async () => {
    const i = await svc.createIssue({ seriesId: 'ser-1', title: 'Clear back cover' });
    await svc.updateStage(i.id, 'comicPages', {
      status: 'edited',
      backCover: {
        script: 'back concept',
        finalImage: { filename: 'back-final.png', fromProof: false },
      },
    });
    const updated = await svc.updateIssue(i.id, {
      stages: { comicPages: { backCover: null } },
    });
    expect(updated.stages.comicPages.backCover).toBeNull();
  });

  it('deep-merges genConfig sub-fields so a partial `{ genConfig: { imageMode } }` patch preserves the rest', async () => {
    const i = await svc.createIssue({ seriesId: 'ser-1', title: 'Gen merge' });
    // Start with local mode + a pinned model — imageModelId is valid for local mode.
    await svc.updateStage(i.id, 'storyboards', {
      status: 'edited',
      genConfig: { imageMode: 'local', imageModelId: 'flux-1', refineProvider: null, refineModel: null },
    });
    // Partial patch only changes imageMode — imageModelId should survive the deep merge.
    const updated = await svc.updateIssue(i.id, {
      stages: { storyboards: { genConfig: { imageMode: 'local' } } },
    });
    expect(updated.stages.storyboards.genConfig).toMatchObject({
      imageMode: 'local',
      imageModelId: 'flux-1',
    });
  });

  it('sanitizeGenConfig clears imageModelId when imageMode is not local', async () => {
    const i = await svc.createIssue({ seriesId: 'ser-1', title: 'Gen mode clear' });
    // A codex-mode config with an imageModelId (stale client state) must not
    // persist the model id — it is meaningless for codex/auto and would mislead
    // the UI into showing a "pinned" model that generation ignores.
    await svc.updateStage(i.id, 'storyboards', {
      status: 'edited',
      genConfig: { imageMode: 'codex', imageModelId: 'flux-1', refineProvider: null, refineModel: null },
    });
    const issue = await svc.getIssue(i.id);
    expect(issue.stages.storyboards.genConfig.imageModelId).toBeNull();
  });

  it('treats `cover: null` as an explicit clear, not a deep merge', async () => {
    const i = await svc.createIssue({ seriesId: 'ser-1', title: 'Clear cover' });
    await svc.updateStage(i.id, 'comicPages', {
      status: 'edited',
      cover: {
        script: 'concept',
        imageJobId: null,
        prompt: null,
        finalImage: { filename: 'rendered-cover.png', fromProof: false },
      },
    });
    coverRefresh.refreshSeriesCoverImage.mockClear();
    const updated = await svc.updateIssue(i.id, {
      stages: { comicPages: { cover: null } },
    });
    expect(updated.stages.comicPages.cover).toBeNull();
    expect(coverRefresh.refreshSeriesCoverImage).toHaveBeenCalledOnce();
    expect(coverRefresh.refreshSeriesCoverImage).toHaveBeenCalledWith('ser-1');
  });

  it('refreshes after a rendered cover replacement in the renumbering update path', async () => {
    const i = await svc.createIssue({ seriesId: 'ser-1', title: 'Move and replace' });
    await svc.updateStage(i.id, 'comicPages', {
      status: 'edited',
      cover: { finalImage: { filename: 'before.png', fromProof: false } },
    });
    coverRefresh.refreshSeriesCoverImage.mockClear();

    await svc.updateIssue(i.id, {
      arcPosition: 2,
      stages: {
        comicPages: {
          cover: { finalImage: { filename: 'after.png', fromProof: false } },
        },
      },
    });

    expect(coverRefresh.refreshSeriesCoverImage).toHaveBeenCalledOnce();
    expect(coverRefresh.refreshSeriesCoverImage).toHaveBeenCalledWith('ser-1');
  });

  it('clears errorMessage when a stage patch transitions out of error state', async () => {
    // Regression: per-stage merge previously preserved `errorMessage` across
    // a `{ status: 'edited', input, output }` save. The pre-merge replace-
    // behavior implicitly wiped error state, and users expect that. Patches
    // that target `error`/`generating` keep the message (still active).
    const i = await svc.createIssue({ seriesId: 'ser-1', title: 'Error clear' });
    await svc.updateStage(i.id, 'idea', {
      status: 'error',
      errorMessage: 'previous run failed',
    });
    expect((await svc.getIssue(i.id)).stages.idea.errorMessage).toBe('previous run failed');
    // Manual edit that flips status away from `error` — error message must clear.
    const edited = await svc.updateIssue(i.id, {
      stages: { idea: { status: 'edited', input: 'manual seed' } },
    });
    expect(edited.stages.idea.errorMessage).toBe('');
    expect(edited.stages.idea.input).toBe('manual seed');
  });

  it('preserves errorMessage when a patch leaves stage in error/generating state', async () => {
    const i = await svc.createIssue({ seriesId: 'ser-1', title: 'Error keep' });
    await svc.updateStage(i.id, 'idea', {
      status: 'error',
      errorMessage: 'still failing',
    });
    // Subsequent retry sets status back to generating — error should remain
    // visible until the retry transitions to ready or edited.
    const retry = await svc.updateIssue(i.id, {
      stages: { idea: { status: 'generating' } },
    });
    expect(retry.stages.idea.errorMessage).toBe('still failing');
  });

  it('drops cover field from non-comicPages visual stages on persist', async () => {
    // Contract: `cover` is only meaningful on comicPages — the route schema
    // documents this and the sanitizer enforces it. A misrouted patch should
    // not silently leave a phantom cover on storyboards / episodeVideo.
    const i = await svc.createIssue({ seriesId: 'ser-1', title: 'Cover gate' });
    const patched = await svc.updateIssue(i.id, {
      stages: {
        comicPages: { cover: { script: 'should stay', imageJobId: null, prompt: null } },
        storyboards: { cover: { script: 'should be dropped', imageJobId: null, prompt: null } },
        episodeVideo: { cover: { script: 'should be dropped too', imageJobId: null, prompt: null } },
      },
    });
    expect(patched.stages.comicPages.cover).toMatchObject({ script: 'should stay' });
    expect(patched.stages.storyboards.cover).toBeNull();
    expect(patched.stages.episodeVideo.cover).toBeNull();
  });

  it('sanitizer rounds fractional pageTarget/minutesTarget to match computeIssueTargets', async () => {
    // Regression: sanitizer was using Math.floor while computeIssueTargets uses
    // Math.round (via clampInt), so persisted values could disagree with the
    // prompt-rendered targets. e.g. pageTarget: 22.7 → stored as 22 but
    // rendered as 23. Both must agree on 23.
    const i = await svc.createIssue({
      seriesId: 'ser-1',
      title: 'Rounding regression',
      lengthProfile: 'custom',
      pageTarget: 22.7,
      minutesTarget: 23.5,
    });
    expect(i.pageTarget).toBe(23);
    expect(i.minutesTarget).toBe(24);
  });

  it('deleteIssue 404s on second call', async () => {
    const i = await svc.createIssue({ seriesId: 'ser-1', title: 'First' });
    await svc.deleteIssue(i.id);
    await expect(svc.deleteIssue(i.id)).rejects.toMatchObject({ code: svc.ERR_NOT_FOUND });
  });


  describe('insertIssueWithId', () => {
    it('preserves the caller-supplied id', async () => {
      const i = await svc.insertIssueWithId({ id: 'iss-fixed-xyz', seriesId: 'ser-1', title: 'Imported' });
      expect(i.id).toBe('iss-fixed-xyz');
      expect(i.seriesId).toBe('ser-1');
    });

    it('rejects malformed id', async () => {
      await expect(svc.insertIssueWithId({ id: 'wrong-prefix', seriesId: 'ser-1', title: 'X' }))
        .rejects.toMatchObject({ code: svc.ERR_VALIDATION });
    });

    it('rejects duplicate id', async () => {
      await svc.insertIssueWithId({ id: 'iss-dup', seriesId: 'ser-1', title: 'First' });
      await expect(svc.insertIssueWithId({ id: 'iss-dup', seriesId: 'ser-1', title: 'Second' }))
        .rejects.toMatchObject({ code: svc.ERR_DUPLICATE });
    });

    it('requires seriesId and title', async () => {
      await expect(svc.insertIssueWithId({ id: 'iss-no-series', title: 'X' }))
        .rejects.toMatchObject({ code: svc.ERR_VALIDATION });
      await expect(svc.insertIssueWithId({ id: 'iss-no-title', seriesId: 'ser-1' }))
        .rejects.toMatchObject({ code: svc.ERR_VALIDATION });
    });
  });

  describe('reassignIssuesToSeries (season mapping)', () => {
    it('maps loser seasonIds to survivor seasonIds, leaving unmapped/absent ones un-grouped', async () => {
      const from = await seriesSvc.createSeries({ name: 'From' });
      const to = await seriesSvc.createSeries({ name: 'To' });
      const mapped = await svc.createIssue({ seriesId: from.id, title: 'mapped' });
      const unmapped = await svc.createIssue({ seriesId: from.id, title: 'unmapped' });
      await svc.createIssue({ seriesId: from.id, title: 'none' });
      await svc.updateIssue(mapped.id, { seasonId: 'sea-loser-1' });
      await svc.updateIssue(unmapped.id, { seasonId: 'sea-loser-x' }); // absent from the map

      const result = await svc.reassignIssuesToSeries(from.id, to.id, {
        seasonIdMap: { 'sea-loser-1': 'sea-surv-1' },
      });
      expect(result.reassigned).toBe(3);

      const byTitle = Object.fromEntries(
        (await svc.listIssues({ seriesId: to.id })).map((i) => [i.title, i]),
      );
      expect(byTitle.mapped.seasonId).toBe('sea-surv-1'); // remapped
      expect(byTitle.unmapped.seasonId).toBeNull();        // not in the map → un-grouped
      expect(byTitle.none.seasonId).toBeNull();            // had no season → un-grouped
    });

    it('defaults to un-grouped when no seasonIdMap is supplied (back-compat)', async () => {
      const from = await seriesSvc.createSeries({ name: 'From2' });
      const to = await seriesSvc.createSeries({ name: 'To2' });
      const iss = await svc.createIssue({ seriesId: from.id, title: 'x' });
      await svc.updateIssue(iss.id, { seasonId: 'sea-whatever' });
      await svc.reassignIssuesToSeries(from.id, to.id);
      const [moved] = await svc.listIssues({ seriesId: to.id });
      expect(moved.seasonId).toBeNull();
    });
  });

  describe('bulkReassignSeason', () => {
    const setup = async () => {
      const series = await seriesSvc.createSeries({ name: 'Saga' });
      const a = await seasonsSvc.createSeason(series.id, { title: 'Vol A', number: 1 });
      const b = await seasonsSvc.createSeason(series.id, { title: 'Vol B', number: 2 });
      for (let i = 1; i <= 3; i += 1) {
        await svc.createIssue({ seriesId: series.id, seasonId: a.id, arcPosition: i, title: `A${i}` });
      }
      for (let i = 1; i <= 2; i += 1) {
        await svc.createIssue({ seriesId: series.id, seasonId: b.id, arcPosition: i, title: `B${i}` });
      }
      return { series, a, b };
    };

    it('moves every issue from one season to another and renumbers contiguously', async () => {
      const { series, a, b } = await setup();
      const result = await svc.bulkReassignSeason(series.id, a.id, b.id);
      expect(result.reassigned).toBe(3);
      const list = await svc.listIssues({ seriesId: series.id });
      const bIssues = list.filter((i) => i.seasonId === b.id);
      expect(bIssues).toHaveLength(5);
      // Numbers should be contiguous 1..5 across the (now sole) season.
      const numbers = list.map((i) => i.number).sort((x, y) => x - y);
      expect(numbers).toEqual([1, 2, 3, 4, 5]);
    });

    it('reassigning to null leaves issues un-grouped', async () => {
      const { series, a } = await setup();
      const result = await svc.bulkReassignSeason(series.id, a.id, null);
      expect(result.reassigned).toBe(3);
      const list = await svc.listIssues({ seriesId: series.id });
      const orphans = list.filter((i) => !i.seasonId);
      expect(orphans).toHaveLength(3);
    });

    it('returns { reassigned: 0 } and does not write when no issues match', async () => {
      const { series } = await setup();
      const result = await svc.bulkReassignSeason(series.id, 'sea-ghost', null);
      expect(result.reassigned).toBe(0);
    });

    it('skips tombstoned issues — soft-deleted records keep their seasonId + updatedAt', async () => {
      // Regression test: bulkReassignSeason must NOT bump a tombstone's
      // `updatedAt`, otherwise the receiver's tombstone wins the LWW race
      // against the originator's tombstone and the deleted issue can
      // resurrect on every peer.
      const { series, a, b } = await setup();
      const list = await svc.listIssues({ seriesId: series.id });
      const victim = list.find((i) => i.seasonId === a.id);
      await svc.deleteIssue(victim.id);
      const tombBefore = await svc.getIssue(victim.id, { includeDeleted: true });
      const result = await svc.bulkReassignSeason(series.id, a.id, b.id);
      // Live issues in season A moved (originally 3, one tombstoned → 2 live moved).
      expect(result.reassigned).toBe(2);
      // Tombstone preserved verbatim — seasonId unchanged, updatedAt unchanged,
      // still tombstoned.
      const tombAfter = await svc.getIssue(victim.id, { includeDeleted: true });
      expect(tombAfter).toMatchObject({
        seasonId: a.id,
        deleted: true,
        updatedAt: tombBefore.updatedAt,
      });
    });

    it('only touches issues in the matching series — other series untouched', async () => {
      const { series, a, b } = await setup();
      const other = await seriesSvc.createSeries({ name: 'Other' });
      const otherSeason = await seasonsSvc.createSeason(other.id, { title: 'X', number: 1 });
      await svc.createIssue({ seriesId: other.id, seasonId: otherSeason.id, title: 'Other-1' });

      await svc.bulkReassignSeason(series.id, a.id, b.id);

      const otherList = await svc.listIssues({ seriesId: other.id });
      expect(otherList).toHaveLength(1);
      expect(otherList[0].seasonId).toBe(otherSeason.id);
    });

    // Per-season editorial lock — refuses to move issues OUT of or INTO a
    // locked season. Pairs with `seasons.updateSeason`'s LOCKED_SEASON gate.
    it('refuses to reassign OUT of a locked source season', async () => {
      const { series, a, b } = await setup();
      await seasonsSvc.updateSeason(series.id, a.id, { locked: true });
      await expect(svc.bulkReassignSeason(series.id, a.id, b.id))
        .rejects.toMatchObject({ code: svc.ERR_SEASON_LOCKED });
      // Issues stayed put — unchanged seasonId.
      const list = await svc.listIssues({ seriesId: series.id });
      expect(list.filter((i) => i.seasonId === a.id)).toHaveLength(3);
    });

    it('refuses to reassign INTO a locked target season', async () => {
      const { series, a, b } = await setup();
      await seasonsSvc.updateSeason(series.id, b.id, { locked: true });
      await expect(svc.bulkReassignSeason(series.id, a.id, b.id))
        .rejects.toMatchObject({ code: svc.ERR_SEASON_LOCKED });
    });

    it('allows reassignment when neither season is locked', async () => {
      const { series, a, b } = await setup();
      // Sanity — explicitly lock and unlock to prove the gate clears.
      await seasonsSvc.updateSeason(series.id, a.id, { locked: true });
      await seasonsSvc.updateSeason(series.id, a.id, { locked: false });
      const result = await svc.bulkReassignSeason(series.id, a.id, b.id);
      expect(result.reassigned).toBe(3);
    });
  });

  describe('listIssueSummaries', () => {
    it('projects metadata, sanitized cover, and hasTextContent without stage bodies', async () => {
      const a = await svc.createIssue({
        seriesId: 'ser-1',
        title: 'First',
        stages: {
          idea: { output: 'Beat sheet content' },
          comicPages: { cover: { script: 'Front cover', filename: 'cov-a.png' } },
        },
      });
      const b = await svc.createIssue({
        seriesId: 'ser-1',
        title: 'Second',
        stages: {
          prose: { input: '   \n ', output: '' },
          comicPages: { pages: [{ pageNumber: 1 }] },
        },
      });
      const dead = await svc.createIssue({ seriesId: 'ser-1', title: 'Deleted' });
      await svc.deleteIssue(dead.id);
      await svc.createIssue({ seriesId: 'ser-2', title: 'Other Series' });

      const summaries = await svc.listIssueSummaries({ seriesId: 'ser-1' });
      expect(summaries.map((i) => i.id)).toEqual([a.id, b.id]);
      expect(summaries[0]).not.toHaveProperty('stages');
      expect(summaries[0]).toMatchObject({
        id: a.id,
        seriesId: 'ser-1',
        number: 1,
        title: 'First',
        hasTextContent: true,
        cover: expect.objectContaining({ script: 'Front cover', filename: 'cov-a.png' }),
      });
      expect(summaries[1]).not.toHaveProperty('stages');
      expect(summaries[1]).toMatchObject({
        id: b.id,
        seriesId: 'ser-1',
        number: 2,
        title: 'Second',
        hasTextContent: false,
        cover: null,
      });
    });

    it('supports pagination and sorts by issue number', async () => {
      const first = await svc.createIssue({ seriesId: 'ser-1', title: 'One', number: 1 });
      const second = await svc.createIssue({ seriesId: 'ser-1', title: 'Two', number: 2 });
      const third = await svc.createIssue({ seriesId: 'ser-1', title: 'Three', number: 3 });

      const page = await svc.listIssueSummaries({ seriesId: 'ser-1', offset: 1, limit: 1, paginated: true });
      expect(page).toEqual({
        items: [expect.objectContaining({ id: second.id, number: 2 })],
        total: 3,
        offset: 1,
        limit: 1,
      });
      expect(page.items[0]).not.toHaveProperty('stages');

      const all = await svc.listIssueSummaries({ seriesId: 'ser-1' });
      expect(all.map((i) => i.id)).toEqual([first.id, second.id, third.id]);
    });

    it('handles malformed stages from raw store records without throwing', async () => {
      const store = svc.issueStore();
      await store.saveOneNow('iss-raw-malformed', {
        id: 'iss-raw-malformed',
        seriesId: 'ser-1',
        number: 1,
        title: 'Malformed Raw',
        stages: 'corrupt',
      });

      const summaries = await svc.listIssueSummaries({ seriesId: 'ser-1' });
      expect(summaries).toHaveLength(1);
      expect(summaries[0]).toMatchObject({
        id: 'iss-raw-malformed',
        title: 'Malformed Raw',
        cover: null,
        hasTextContent: false,
      });
      expect(summaries[0]).not.toHaveProperty('stages');
    });

    it('matches listIssues parity on legacy non-string titles, non-string timestamps, truthy deleted, and Unicode whitespace', async () => {
      const store = svc.issueStore();
      const allJsWhitespace = '\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
      await store.saveOneNow('iss-num-title', {
        id: 'iss-num-title', seriesId: 'ser-1', number: 1, title: 999,
      });
      await store.saveOneNow('iss-num-ts', {
        id: 'iss-num-ts', seriesId: 'ser-1', number: 2, title: 'Numeric TS',
        createdAt: 12345, updatedAt: 67890,
        stages: { idea: { input: '\ufeff', output: allJsWhitespace } },
      });
      await store.saveOneNow('iss-truthy-del', {
        id: 'iss-truthy-del', seriesId: 'ser-1', number: 3, title: 'Truthy Deleted',
        deleted: 'yes',
        createdAt: '2026-04-03T00:00:00.000Z', updatedAt: '2026-04-03T00:00:00.000Z',
        stages: { prose: { input: '', output: `${allJsWhitespace}v${allJsWhitespace}` } },
      });
      await store.saveOneNow('iss-real-del', {
        id: 'iss-real-del', seriesId: 'ser-1', number: 4, title: 'Real Deleted',
        deleted: true,
      });

      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-05-01T00:00:00.000Z'));
      try {
        const summaries = await svc.listIssueSummaries({ seriesId: 'ser-1' });
        const full = await svc.listIssues({ seriesId: 'ser-1', withHistory: false });
        expect(summaries.map((i) => i.id)).toEqual(full.map((i) => i.id));
        expect(summaries.map((i) => i.id)).toEqual(['iss-num-ts', 'iss-truthy-del']);
        expect(summaries[0]).toMatchObject({
          id: 'iss-num-ts',
          createdAt: '2026-05-01T00:00:00.000Z',
          updatedAt: '2026-05-01T00:00:00.000Z',
          hasTextContent: false,
        });
        expect(summaries[1]).toMatchObject({
          id: 'iss-truthy-del',
          hasTextContent: true,
        });

        const page = await svc.listIssueSummaries({ seriesId: 'ser-1', offset: 0, limit: 1, paginated: true });
        expect(page.total).toBe(2);
        expect(page.items.map((i) => i.id)).toEqual(['iss-num-ts']);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('listRecentIssues', () => {
    it('projects recent live issues via listRecentSummaries without calling loadAll or listSeriesSummaries', async () => {
      const alpha = await seriesSvc.createSeries({ name: 'Alpha' });
      const beta = await seriesSvc.createSeries({ name: 'Beta' });
      const deletedSeries = await seriesSvc.createSeries({ name: 'Gone' });
      const first = await svc.createIssue({ seriesId: alpha.id, title: 'First' });
      const second = await svc.createIssue({ seriesId: beta.id, title: 'Second' });
      const orphan = await svc.createIssue({ seriesId: deletedSeries.id, title: 'Orphan' });
      const third = await svc.createIssue({ seriesId: alpha.id, title: 'Third' });
      await seriesSvc.deleteSeries(deletedSeries.id);
      await svc.updateIssue(third.id, { status: 'shipped' }, { updatedAt: '2026-04-03T00:00:00.000Z' });
      await svc.updateIssue(first.id, { status: 'needs-review' }, { updatedAt: '2026-04-02T00:00:00.000Z' });
      await svc.updateIssue(orphan.id, { status: 'draft' }, { updatedAt: '2026-04-01T12:00:00.000Z' });
      await svc.updateIssue(second.id, { status: 'draft' }, { updatedAt: '2026-04-01T00:00:00.000Z' });

      const store = svc.issueStore();
      const loadAllSpy = vi.spyOn(store, 'loadAll');
      const summariesSpy = vi.spyOn(seriesSvc, 'listSeriesSummaries');
      const namesSpy = vi.spyOn(seriesSvc, 'listSeriesNames');
      try {
        const result = await svc.listRecentIssues({ limit: 2, statuses: ['draft', 'needs-review'] });
        expect(result.total).toBe(3);
        expect(result.items).toEqual([
          {
            id: first.id, seriesId: alpha.id, seriesName: 'Alpha', number: 1,
            title: 'First', status: 'needs-review', updatedAt: '2026-04-02T00:00:00.000Z',
          },
          {
            id: orphan.id, seriesId: deletedSeries.id, seriesName: null, number: 1,
            title: 'Orphan', status: 'draft', updatedAt: '2026-04-01T12:00:00.000Z',
          },
        ]);
        expect(loadAllSpy).not.toHaveBeenCalled();
        expect(summariesSpy).not.toHaveBeenCalled();
        expect(namesSpy).toHaveBeenCalledOnce();
      } finally {
        loadAllSpy.mockRestore();
        summariesSpy.mockRestore();
        namesSpy.mockRestore();
      }
    });

    it('returns empty immediately when statuses is an empty array', async () => {
      const store = svc.issueStore();
      const summarySpy = vi.spyOn(store, 'listRecentSummaries');
      try {
        expect(await svc.listRecentIssues({ limit: 10, statuses: [] })).toEqual({ items: [], total: 0 });
        expect(summarySpy).not.toHaveBeenCalled();
      } finally {
        summarySpy.mockRestore();
      }
    });

    it('normalizes scalar fields and skips listSeriesNames when the store supplies seriesName', async () => {
      const store = svc.issueStore();
      const summarySpy = vi.spyOn(store, 'listRecentSummaries').mockResolvedValue({
        items: [
          {
            id: 'iss-1', seriesId: 'ser-1', seriesName: 'From PG',
            number: Number.NaN, title: '  Normalized Title  ', status: 'unknown-status',
            updatedAt: '2026-04-04T00:00:00.000Z',
          },
          {
            id: 'iss-2', seriesId: 'ser-2', seriesName: null,
            number: -5, title: 'Negative Number', status: 'running',
            updatedAt: null,
          },
        ],
        total: 2,
      });
      const namesSpy = vi.spyOn(seriesSvc, 'listSeriesNames');
      try {
        const result = await svc.listRecentIssues({ limit: 5 });
        expect(result.total).toBe(2);
        expect(result.items).toEqual([
          {
            id: 'iss-1', seriesId: 'ser-1', seriesName: 'From PG',
            number: 0, title: 'Normalized Title', status: 'draft',
            updatedAt: '2026-04-04T00:00:00.000Z',
          },
          {
            id: 'iss-2', seriesId: 'ser-2', seriesName: null,
            number: 0, title: 'Negative Number', status: 'running',
            updatedAt: expect.any(String),
          },
        ]);
        expect(namesSpy).not.toHaveBeenCalled();
      } finally {
        summarySpy.mockRestore();
        namesSpy.mockRestore();
      }
    });

    it('drops invalid titles at head and normalizes missing/unknown status and updatedAt->createdAt before count/limit', async () => {
      const alpha = await seriesSvc.createSeries({ name: 'Alpha' });
      const store = svc.issueStore();
      await store.saveOneNow('iss-bad-head', {
        id: 'iss-bad-head', seriesId: alpha.id, number: 1, status: 'draft',
        title: '   ', updatedAt: '2026-04-10T00:00:00.000Z',
      });
      await store.saveOneNow('iss-nonstring-title', {
        id: 'iss-nonstring-title', seriesId: alpha.id, number: 2, status: 'draft',
        title: 999, updatedAt: '2026-04-09T00:00:00.000Z',
      });
      await store.saveOneNow('iss-unknown-st', {
        id: 'iss-unknown-st', seriesId: alpha.id, number: -1, status: 'legacy-unknown',
        title: 'Unknown Status', updatedAt: '2026-04-05T00:00:00.000Z',
      });
      await store.saveOneNow('iss-missing-st', {
        id: 'iss-missing-st', seriesId: alpha.id, title: 'Missing Status',
        createdAt: '2026-04-04T00:00:00.000Z',
      });

      const res = await svc.listRecentIssues({ limit: 2, statuses: ['draft'] });
      expect(res).toEqual({
        items: [
          {
            id: 'iss-unknown-st', seriesId: alpha.id, seriesName: 'Alpha',
            number: 0, title: 'Unknown Status', status: 'draft', updatedAt: '2026-04-05T00:00:00.000Z',
          },
          {
            id: 'iss-missing-st', seriesId: alpha.id, seriesName: 'Alpha',
            number: 0, title: 'Missing Status', status: 'draft', updatedAt: '2026-04-04T00:00:00.000Z',
          },
        ],
        total: 2,
      });
    });
  });
});
