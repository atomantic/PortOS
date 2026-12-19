import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { ARC_LIMITS } from '../../lib/story/storyArc.js';
import * as seriesSvc from './series.js';
import * as issuesSvc from './issues.js';
import * as seasonsSvc from './seasons.js';
import { commitSeasonsWithRemap } from './arcPlanner/arcSeasonRemap.js';

export function testSeasonConcurrency(seriesIds = []) {
  async function createSeries() {
    const series = await seriesSvc.createSeries({ name: `Season concurrency ${randomUUID()}` });
    seriesIds.push(series.id);
    return series;
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('keeps twenty concurrent adds with distinct default numbers and a queued season edit', async () => {
    const series = await createSeries();
    const created = await Promise.all(Array.from({ length: 20 }, (_, index) =>
      seasonsSvc.createSeason(series.id, { title: `Volume ${index + 1}` })));
    const firstTwenty = await seasonsSvc.listSeasons(series.id);
    expect(firstTwenty.map((s) => s.number)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(firstTwenty.map((s) => s.id)).toEqual(created.map((s) => s.id));

    const existing = firstTwenty[0];
    const [, added] = await Promise.all([
      seriesSvc.updateSeasonOnSeries(series.id, existing.id, () => ({ logline: 'Concurrent edit' })),
      seasonsSvc.createSeason(series.id, { title: 'Another volume' }),
    ]);
    expect(added.number).toBe(21);
    expect(await seasonsSvc.getSeason(series.id, existing.id)).toMatchObject({ logline: 'Concurrent edit' });
  });

  it('admits exactly one concurrent add when one slot remains', async () => {
    const series = await createSeries();
    const cap = ARC_LIMITS.SEASONS_PER_SERIES_MAX;
    await seriesSvc.updateSeries(series.id, {
      seasons: Array.from({ length: cap - 1 }, (_, i) => ({ title: `Volume ${i + 1}`, number: i + 1 })),
    });

    const results = await Promise.allSettled([
      seasonsSvc.createSeason(series.id, { title: 'Candidate A' }),
      seasonsSvc.createSeason(series.id, { title: 'Candidate B' }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toEqual([
      expect.objectContaining({ value: expect.objectContaining({ number: cap }) }),
    ]);
    expect(results.filter((r) => r.status === 'rejected')).toEqual([
      expect.objectContaining({ reason: expect.objectContaining({ code: seasonsSvc.ERR_VALIDATION }) }),
    ]);
    expect(await seasonsSvc.listSeasons(series.id)).toHaveLength(cap);
  });

  it('keeps every concurrent delete and each requested issue reassignment', async () => {
    const series = await createSeries();
    const target = await seasonsSvc.createSeason(series.id, { title: 'Destination' });
    const sources = await Promise.all(Array.from({ length: 8 }, (_, i) =>
      seasonsSvc.createSeason(series.id, { title: `Source ${i + 1}` })));
    const issues = await Promise.all(sources.map((source, i) =>
      issuesSvc.createIssue({ seriesId: series.id, seasonId: source.id, title: `Episode ${i + 1}` })));

    const results = await Promise.all(sources.map((source, i) =>
      seasonsSvc.deleteSeason(series.id, source.id, { reassignTo: i % 2 ? target.id : null })));

    expect(results.map((r) => r.reassignedIssueCount)).toEqual(Array(8).fill(1));
    expect((await seasonsSvc.listSeasons(series.id)).map((s) => s.id)).toEqual([target.id]);
    const reloaded = await Promise.all(issues.map((issue) => issuesSvc.getIssue(issue.id)));
    expect(reloaded.map((issue) => issue.seasonId)).toEqual(issues.map((_, i) => i % 2 ? target.id : null));
  });

  it('keeps a sibling edit that finishes during delete reassignment', async () => {
    const series = await createSeries();
    const source = await seasonsSvc.createSeason(series.id, { title: 'Source' });
    const sibling = await seasonsSvc.createSeason(series.id, { title: 'Sibling' });
    const bulkReassign = issuesSvc.bulkReassignSeason;
    const reassign = vi.spyOn(issuesSvc, 'bulkReassignSeason').mockImplementationOnce(async (...args) => {
      await seriesSvc.updateSeasonOnSeries(series.id, sibling.id, () => ({ logline: 'Edited during delete' }));
      return bulkReassign(...args);
    });

    await seasonsSvc.deleteSeason(series.id, source.id);
    expect(reassign).toHaveBeenCalledOnce();
    expect(await seasonsSvc.listSeasons(series.id)).toEqual([
      expect.objectContaining({ id: sibling.id, logline: 'Edited during delete' }),
    ]);
  });

  it('keeps changes during an arc rewrite and remaps only issues of removed seasons', async () => {
    // Two edits can share a timestamp, especially on the file backend.
    vi.useFakeTimers({ toFake: ['Date'] });
    const series = await createSeries();
    const keep = await seasonsSvc.createSeason(series.id, { title: 'Edited volume' });
    const drop = await seasonsSvc.createSeason(series.id, { title: 'Replaced volume' });
    const deleted = await seasonsSvc.createSeason(series.id, { title: 'Manually deleted volume' });
    const keptIssue = await issuesSvc.createIssue({ seriesId: series.id, seasonId: keep.id, title: 'Stays put' });
    const movedIssue = await issuesSvc.createIssue({ seriesId: series.id, seasonId: drop.id, title: 'Moves' });
    const listIssues = issuesSvc.listIssues;
    let added;
    const list = vi.spyOn(issuesSvc, 'listIssues').mockImplementationOnce(async (options) => {
      await seriesSvc.updateSeasonOnSeries(series.id, keep.id, () => ({ logline: 'Edited during rewrite' }));
      added = await seasonsSvc.createSeason(series.id, { title: 'Added during rewrite' });
      await seasonsSvc.deleteSeason(series.id, deleted.id);
      return listIssues(options);
    });

    const replacement = { id: 'sea-replacement', number: drop.number, title: drop.title };
    const result = await commitSeasonsWithRemap(series, {
      arc: { logline: 'New arc' },
      seasons: [replacement, deleted],
    });

    expect(list).toHaveBeenCalled();
    expect(await seasonsSvc.listSeasons(series.id)).toEqual([
      expect.objectContaining({ id: keep.id, logline: 'Edited during rewrite' }),
      expect.objectContaining({ id: replacement.id }),
      expect.objectContaining({ id: added.id }),
    ]);
    expect(result.reassignedIssueCount).toBe(1);
    expect((await issuesSvc.getIssue(keptIssue.id)).seasonId).toBe(keep.id);
    expect((await issuesSvc.getIssue(movedIssue.id)).seasonId).toBe(replacement.id);
  });
}
