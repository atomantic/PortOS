import { describe, expect, it, vi } from 'vitest';
import { discoverStitchLoops, readStitchAttempt, readStitchMetadata, verifyStitchMetadata } from './cli.js';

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
    expect(await discoverStitchLoops({ repository: entry.repository, repoSlug: entry.repoSlug }, deps)).toEqual({ workspaces: [{ workspaceId: entry.workspaceId, label: 'Example repo', repository: entry.repository, repoSlug: entry.repoSlug, loops: [{ loopId: entry.loopId, loopName: entry.loopName, nativeMode: 'CREATE_SUGGESTIONS' }] }] });
    expect(spawn.mock.calls[0][2].env).not.toHaveProperty('STITCH_WORKSPACE');
    expect(spawn.mock.calls[1][2].env.STITCH_WORKSPACE).toBe(entry.workspaceId);
  });
});
