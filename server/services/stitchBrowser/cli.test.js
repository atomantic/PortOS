import { describe, expect, it, vi } from 'vitest';
import { discoverStitchLoops, discoverStitchRoster, switchStitchNativeToSuggestions, readStitchAttempt, readStitchMetadata, verifyStitchMetadata } from './cli.js';

const entry = { workspaceId: 'workspace-1', loopId: 'loop-1', loopName: 'Improve quality', repository: 'example/example-repo', repoSlug: 'example-repo' };
const root = 'workspaces/workspace-1';
const goal = `${root}/goals/loop-1`;
const workspace = { name: root, displayName: 'Example repo', repositories: [{ url: 'example/example-repo', owner: 'example' }] };
const loop = { name: goal, title: entry.loopName, autonomyLevel: 'CREATE_SUGGESTIONS' };
const response = items => ({ items, isTruncated: false });
const insight = n => ({ id: `insight-${n}`, name: `${root}/insights/insight-${n}`, goals: [goal], state: 'ACTIVE', title: `Insight ${n}` });
const solution = (n, options = {}) => ({ id: `item-${n}`, name: `${root}/assessments/item-${n}`, title: `Solution ${n}`, insights: [`${root}/insights/insight-${n}`], solutionSetInfo: { recommendedRank: 1, generationId: 'gen' }, createTime: `2026-01-0${n}T00:00:00Z`, ...options });
const verify = (solutions, insights, w = workspace, l = loop) => verifyStitchMetadata(entry, w, l, response(solutions), response(insights));
describe('official Stitch metadata', () => {
  it('selects active rank-one pending recommendations, including omitted taskCreated, oldest first', () => {
    const out = verify([solution(2, { taskCreated: false }), solution(1), solution(3, { taskCreated: true }), solution(4, { solutionSetInfo: { recommendedRank: 2 } }), solution(5)], [insight(1), insight(2), insight(3), { ...insight(5), state: 'RESOLVED' }]);
    expect(out.pending.map(i => i.itemId)).toEqual(['item-1', 'item-2']);
    expect(out.candidate.itemId).toBe('item-1');
  });
  it('rejects wrong or ambiguous repo, goal, insight or rank-one generation and truncated results', () => {
    expect(() => verify([], [], { ...workspace, repositories: [{ url: 'other/repo', owner: 'other' }] })).toThrow(/workspace/);
    expect(() => verify([], [], { ...workspace, repositories: [...workspace.repositories, ...workspace.repositories] })).toThrow(/workspace/);
    expect(() => verify([], [], workspace, { ...loop, name: `${root}/goals/other` })).toThrow(/loop/);
    expect(() => verify([solution(1)], [{ ...insight(1), goals: ['other'] }])).toThrow(/recommendations/);
    expect(() => verify([solution(1), solution(2, { insights: [insight(1).name] })], [insight(1)])).toThrow(/recommendations/);
    expect(() => verifyStitchMetadata(entry, workspace, loop, { isTruncated: true, items: [] }, response([]))).toThrow(/recommendations/);
    expect(() => verify([solution(1, { taskCreated: 'false' })], [insight(1)])).toThrow(/recommendations/);
  });
  it('spawns only supported CLI read commands, scoped workspace and no inherited secrets', async () => {
    const data = [workspace, response([insight(1)]), response([solution(1)]), loop];
    const spawn = vi.fn(async () => ({ success: true, stdout: JSON.stringify({ data: data.shift() }) }));
    const deps = { spawn, resolveAuth: async () => ({ source: 'cli' }), cli: async () => '/fixture/stitch.js' };
    expect((await readStitchMetadata(entry, { deps })).candidate.itemId).toBe('item-1');
    expect(spawn.mock.calls.map(call => call[1])).toEqual([
      ['/fixture/stitch.js', 'api', root, '--no-cache', '--format', 'json'],
      ['/fixture/stitch.js', 'find', 'insights', '--loop', 'loop-1', '--filter', 'state="ACTIVE"', '--limit', '1000', '--page-size', '100', '--no-cache', '--format', 'json'],
      ['/fixture/stitch.js', 'find', 'solutions', '--insight', 'insight-1', '--limit', '1000', '--page-size', '100', '--no-cache', '--format', 'json'],
      ['/fixture/stitch.js', 'api', `${root}/loops/loop-1`, '--no-cache', '--format', 'json'],
    ]);
    for (const [, , options] of spawn.mock.calls) {
      expect(options.shell).toBe(false);
      expect(options.env).toMatchObject({ STITCH_WORKSPACE: entry.workspaceId, STITCH_NO_BROWSER: '1' });
      expect(options.env).not.toHaveProperty('PORTOS_API_TOKEN');
    }
  });
  it('only returns requested exact raw plans for server screening, without additional CLI calls or exposing plans in compact metadata', async () => {
    const at = '2026-01-01T00:00:00Z';
    const raw = rank => solution(rank, {
      insights: [insight(1).name], solutionSetInfo: { recommendedRank: rank, generationId: 'gen' }, updateTime: at,
      spec: { summary: `Safe overview ${rank}`, specMarkdown: `FULL-PLAN-${rank}` },
      comparisonData: { axes: [{ value: { level: 'HIGH', justification: 'Value' } }, { scope: { level: 'SMALL', justification: 'Scope' } }, { risk: { level: rank === 2 ? 'HIGH' : 'LOW', justification: 'Scope risk' } }] },
    });
    const data = () => [workspace, response([{ ...insight(1), updateTime: at, description: { segments: [{ text: 'Improve layout' }] } }]), response([raw(1), raw(2)]), loop];
    let next = data();
    const spawn = vi.fn(async () => ({ success: true, stdout: JSON.stringify({ data: next.shift() }) }));
    const deps = { spawn, resolveAuth: async () => ({ source: 'cli' }), cli: async () => '/fixture/stitch.js' };
    const compact = await readStitchMetadata(entry, { deps, evaluation: true, policy: 'long-term-correctness' });
    expect(JSON.stringify(compact)).not.toContain('FULL-PLAN');
    expect(compact.cohort[0].assessments[1].selectable).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(4);
    next = data();
    spawn.mockClear();
    const screened = await readStitchMetadata(entry, { deps, evaluation: true, policy: 'long-term-correctness', fullSpecIds: ['item-2'] });
    expect(screened.cohort).toEqual(compact.cohort);
    expect(screened.fullSpecs).toEqual([{ itemId: 'item-2', insightId: 'insight-1', specMarkdown: 'FULL-PLAN-2' }]);
    expect(JSON.stringify(screened)).not.toContain('FULL-PLAN-1');
    expect(spawn).toHaveBeenCalledTimes(4);
  });
  it('uses the same bounded CLI reads for unranked and ambiguous insights, retaining independently verified ranked peers', async () => {
    const at = '2026-01-01T00:00:00Z';
    const metadata = [1, 2, 3].map(index => ({ ...insight(index), updateTime: at, ...(index === 2 ? {} : { description: `Official projected description ${index}` }) }));
    const make = (index, rank, suffix) => solution(index, {
      name: `${root}/assessments/assessment-${index}-${suffix}`, id: `assessment-${index}-${suffix}`,
      title: `Option ${suffix}`, solutionSetInfo: { generationId: 'gen', ...(rank === undefined ? {} : { recommendedRank: rank }) }, updateTime: at,
      spec: { summary: 'Summary', specMarkdown: 'Plan' },
      comparisonData: { axes: [{ value: { level: 'HIGH', justification: 'Value' } }, { scope: { level: 'SMALL', justification: 'Scope' } }, { risk: { level: 'LOW', justification: 'Risk' } }] },
    });
    const data = [workspace, response(metadata), response([make(1, 1, 'a'), make(1, 1, 'b'), make(2, undefined, 'a'), make(2, undefined, 'b'), make(3, 1, 'a'), make(3, 2, 'b')]), loop];
    const spawn = vi.fn(async () => ({ success: true, stdout: JSON.stringify({ data: data.shift() }) }));
    const deps = { spawn, resolveAuth: async () => ({ source: 'cli' }), cli: async () => '/fixture/stitch.js' };
    const result = await readStitchMetadata(entry, { deps, evaluation: true });
    expect(result.cohort.map(item => item.rankStatus)).toEqual(['ambiguous', 'unranked', undefined]);
    expect(result.cohort.map(item => item.description)).toEqual(['Official projected description 1', null, 'Official projected description 3']);
    expect(result.cohort.map(item => item.assessments.some(option => option.selectable))).toEqual([false, false, true]);
    expect(spawn).toHaveBeenCalledTimes(4);
  });
  it('uses only the configured Stitch credential for the existing official CLI read', async () => {
    const data = [workspace, response([]), loop];
    const spawn = vi.fn(async () => ({ success: true, stdout: JSON.stringify({ data: data.shift() }) }));
    const deps = { spawn, resolveAuth: async () => ({ source: 'settings', apiKey: 'test-stitch-key' }), cli: async () => '/fixture/stitch.js' };
    expect((await readStitchMetadata(entry, { deps })).pending).toEqual([]);
    expect(spawn.mock.calls.every(call => call[2].env.STITCH_API_KEY === 'test-stitch-key')).toBe(true);
  });
  it('confirms an exact prior assessment even after the insight leaves ACTIVE', async () => {
    const spawn = vi.fn(async () => ({ success: true, stdout: JSON.stringify({data: response([solution(1, {taskCreated: true})])}) }));
    const deps = {spawn, resolveAuth: async () => ({source: 'cli'}), cli: async () => '/fixture/stitch.js'};
    expect(await readStitchAttempt({...entry, lastStart: {itemId: 'item-1', insightId: 'insight-1'}}, deps)).toBe(true);
    expect(await readStitchAttempt({...entry, lastStart: {itemId: 'item-2', insightId: 'insight-1'}}, deps)).toBe(false);
  });
  it('discovers exact workspace and loops without guessing browser slug', async () => {
    const data = [response([{ name: root }]), workspace, response([loop])];
    const spawn = vi.fn(async () => ({ success: true, stdout: JSON.stringify({ data: data.shift() }) }));
    const deps = { spawn, resolveAuth: async () => ({ source: 'cli' }), cli: async () => '/fixture/stitch.js' };
    expect(await discoverStitchLoops({ repository: entry.repository, repoSlug: entry.repoSlug }, deps)).toEqual({ workspaces: [{ workspaceId: entry.workspaceId, label: 'Example repo', repository: entry.repository, repoSlug: entry.repoSlug, observedAt: expect.any(String), loops: [{ loopId: entry.loopId, loopName: entry.loopName, nativeMode: 'CREATE_SUGGESTIONS' }] }] });
    expect(spawn.mock.calls[0][2].env).not.toHaveProperty('STITCH_WORKSPACE');
    expect(spawn.mock.calls[1][2].env.STITCH_WORKSPACE).toBe(entry.workspaceId);
  });
  it('only switches an exact observed active native mode to Suggestions, then reads it back', async () => {
    const at = '2026-01-01T00:01:00Z';
    const active = { ...loop, autonomyLevel: 'CREATE_ASSETS', updateTime: at };
    const data = [workspace, active, {}, { ...loop, updateTime: '2026-01-01T00:02:00Z' }];
    const spawn = vi.fn(async () => ({ success: true, stdout: JSON.stringify({ data: data.shift() }) }));
    const deps = { spawn, resolveAuth: async () => ({ source: 'cli' }), cli: async () => '/fixture/stitch.js' };
    const dispatch = vi.fn(fn => fn());
    expect(await switchStitchNativeToSuggestions(entry, { expectedMode: 'CREATE_ASSETS', expectedUpdatedAt: at, dispatch, deps })).toMatchObject({ nativeMode: 'CREATE_SUGGESTIONS' });
    expect(spawn.mock.calls.map(call => call[1])).toEqual([
      ['/fixture/stitch.js', 'api', root, '--no-cache', '--format', 'json'],
      ['/fixture/stitch.js', 'api', `${root}/loops/loop-1`, '--no-cache', '--format', 'json'],
      ['/fixture/stitch.js', 'api', `${root}/loops/loop-1`, '-X', 'PATCH', '--json', '{"autonomyLevel":"CREATE_SUGGESTIONS"}', '--yes', '--no-cache', '--format', 'json'],
      ['/fixture/stitch.js', 'api', `${root}/loops/loop-1`, '--no-cache', '--format', 'json'],
    ]);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
  it.each([
    [{ ...loop, autonomyLevel: 'CREATE_ASSETS', updateTime: '2026-01-01T00:02:00Z' }, 'native-mode-changed'],
    [{ ...loop, autonomyLevel: 'SUBMIT_ASSETS', updateTime: '2026-01-01T00:01:00Z' }, 'native-mode-changed'],
    [{ ...loop, name: `${root}/goals/other`, autonomyLevel: 'CREATE_ASSETS', updateTime: '2026-01-01T00:01:00Z' }, 'loop-unverified'],
  ])('refuses changed mode/revision/identity without any PATCH', async (current, reason) => {
    const data = [workspace, current];
    const spawn = vi.fn(async () => ({ success: true, stdout: JSON.stringify({ data: data.shift() }) }));
    const deps = { spawn, resolveAuth: async () => ({ source: 'cli' }), cli: async () => '/fixture/stitch.js' };
    const dispatch = vi.fn(fn => fn());
    await expect(switchStitchNativeToSuggestions(entry, { expectedMode: 'CREATE_ASSETS', expectedUpdatedAt: '2026-01-01T00:01:00Z', dispatch, deps })).rejects.toThrow(reason);
    expect(dispatch).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledTimes(2);
  });
  it('does not retry an unconfirmed native mutation', async () => {
    const at = '2026-01-01T00:01:00Z';
    const active = { ...loop, autonomyLevel: 'CREATE_ASSETS', updateTime: at };
    const data = [workspace, active, {}, active];
    const spawn = vi.fn(async () => ({ success: true, stdout: JSON.stringify({ data: data.shift() }) }));
    const deps = { spawn, resolveAuth: async () => ({ source: 'cli' }), cli: async () => '/fixture/stitch.js' };
    await expect(switchStitchNativeToSuggestions(entry, { expectedMode: 'CREATE_ASSETS', expectedUpdatedAt: at, dispatch: fn => fn(), deps })).rejects.toThrow('native-mode-unconfirmed');
    expect(spawn.mock.calls.filter(call => call[1].includes('PATCH'))).toHaveLength(1);
  });

  it('reads the complete roster once, including unmatched and multi-repository workspaces without inferred binding', async () => {
    const secondRoot = 'workspaces/workspace-2';
    const thirdRoot = 'workspaces/workspace-3';
    const data = [response([{ name: root }, { name: secondRoot }, { name: thirdRoot }]), workspace, response([loop]),
      { name: secondRoot, displayName: 'Unmanaged', repositories: [{ url: 'example/other', owner: 'example' }] }, response([{ name: `${secondRoot}/goals/loop-1`, title: 'Other loop', autonomyLevel: 'CREATE_ASSETS' }]),
      { name: thirdRoot, displayName: 'Multiple', repositories: [...workspace.repositories, { url: 'example/other', owner: 'example' }] }, response([{ name: `${thirdRoot}/goals/loop-1`, title: 'Unknown mode' }])];
    const spawn = vi.fn(async () => ({ success: true, stdout: JSON.stringify({ data: data.shift() }) }));
    const deps = { spawn, resolveAuth: async () => ({ source: 'cli' }), cli: async () => '/fixture/stitch.js' };
    const result = await discoverStitchRoster(deps);
    expect(result.workspaces.map(w => [w.repository, w.loops[0].nativeMode])).toEqual([
      [entry.repository, 'CREATE_SUGGESTIONS'], ['example/other', 'CREATE_ASSETS'], [null, null],
    ]);
    expect(result.workspaces.every(w => !('workspaceSlug' in w))).toBe(true);
    expect(spawn.mock.calls.filter(call => call[1][2] === 'workspaces')).toHaveLength(1);
    expect(spawn.mock.calls.filter(call => call[1][2] === 'loops')).toHaveLength(3);
    expect(spawn.mock.calls).toHaveLength(7);
  });

  it('preserves verified loops alongside an unavailable workspace, stops further remote reads on quota failure', async () => {
    const secondRoot = 'workspaces/workspace-2';
    const thirdRoot = 'workspaces/workspace-3';
    const data = [response([{ name: root }, { name: secondRoot, displayName: 'Unavailable' }, { name: thirdRoot, displayName: 'Deferred' }]), workspace, response([loop])];
    const spawn = vi.fn(async () => data.length ? { success: true, stdout: JSON.stringify({ data: data.shift() }) } : { success: false, stdout: JSON.stringify({ error: { code: 'RATE_LIMITED' } }) });
    const deps = { spawn, resolveAuth: async () => ({ source: 'cli' }), cli: async () => '/fixture/stitch.js' };
    const result = await discoverStitchRoster(deps);
    expect(result.workspaces[0].loops).toHaveLength(1);
    expect(result.workspaces.slice(1).map(w => [w.label, w.loops, w.error])).toEqual([['Unavailable', null, 'cli-rate-limited'], ['Deferred', null, 'cli-rate-limited']]);
    expect(spawn.mock.calls).toHaveLength(4);
  });

});
