import { describe, it, expect, vi, beforeEach } from 'vitest';
import EventEmitter from 'node:events';
import express from '../../lib/http/index.js';
import { request } from '../../lib/testHelper.js';
import brainGraphRoutes from '../../routes/brainGraph.js';

// `brainSearchIndex` (which the search-index path reads through) subscribes to
// brainEvents and uses the memories recency ranker, so the mock has to carry
// both alongside `getAll`.
vi.mock('./brainStorage.js', () => ({
  getAll: vi.fn(),
  brainEvents: new EventEmitter(),
  memoryRecencyMs: (record) => Date.parse(record?.updatedAt ?? '') || 0
}));

vi.mock('../memory/memoryBackend.js', () => ({
  getGraphData: vi.fn()
}));

vi.mock('./brainMemoryBridge.js', () => ({
  loadBridgeMap: vi.fn(),
  bridgeKey: (type, id) => `${type}:${id}`
}));

vi.mock('../identity.js', () => ({
  getGoals: vi.fn()
}));

import * as brainStorage from './brainStorage.js';
import * as memoryBackend from '../memory/memoryBackend.js';
import { loadBridgeMap } from './brainMemoryBridge.js';
import { getGoals } from '../identity.js';
import { getBrainProjections, __resetBrainSearchIndex } from './brainSearchIndex.js';
import {
  getBrainGraphSearchIndex,
  getBrainGraphOverview,
  getBrainGraphNeighborhood
} from './brainGraph.js';

beforeEach(() => {
  vi.clearAllMocks();
  __resetBrainSearchIndex();
  loadBridgeMap.mockResolvedValue({});
  memoryBackend.getGraphData.mockResolvedValue(null);
  brainStorage.getAll.mockResolvedValue([]);
  getGoals.mockResolvedValue({ goals: [] });
});

const byId = (a, b) => a.id.localeCompare(b.id);

// A small node set fits entirely inside one overview page, so getBrainGraphOverview
// with a generous limit exercises the same edge-derivation the full graph used to.
const onlyType = (wanted, records) =>
  brainStorage.getAll.mockImplementation(async (type) => (type === wanted ? records : []));

describe('getBrainGraphSearchIndex', () => {
  it('returns every node as {id,label,brainType} with no edges or tags', async () => {
    onlyType('memories', [
      { id: 'a', name: 'Alice', tags: ['x'], archived: false },
      { id: 'b', title: 'Bob', tags: [] }
    ]);
    const { nodes } = await getBrainGraphSearchIndex();
    expect(nodes).toHaveLength(2);
    expect(nodes[0]).toEqual({ id: 'a', label: 'Alice', brainType: 'memories' });
    expect(nodes[0]).not.toHaveProperty('tags');
  });

  it('skips archived records', async () => {
    onlyType('people', [
      { id: 'p1', name: 'A', archived: false },
      { id: 'p2', name: 'B', archived: true }
    ]);
    const { nodes } = await getBrainGraphSearchIndex();
    expect(nodes.map(n => n.id)).toEqual(['p1']);
  });

  // The projection path (#3507) must derive exactly what the full-record path
  // derives — same node set, same labels, same brainTypes.
  it('matches the full-record derivation node-for-node', async () => {
    brainStorage.getAll.mockImplementation(async (type) => {
      if (type === 'people') return [
        { id: 'p1', name: 'Ada Placeholder', tags: ['x'] },
        { id: 'p2', name: 'Archived', tags: [], archived: true }
      ];
      if (type === 'projects') return [{ id: 'pr1', title: 'Example Project', tags: [] }];
      if (type === 'ideas') return [{ id: 'i1', tags: [] }];
      if (type === 'admin') return [{ id: 'ad1', title: 'Renew registration', tags: [] }];
      if (type === 'memories') return [{ id: 'm1', name: 'A memory', tags: [] }];
      return [];
    });
    getGoals.mockResolvedValue({ goals: [
      { id: 'g1', title: 'Active goal', status: 'active' },
      { id: 'g2', title: 'Done goal', status: 'completed' }
    ] });

    // getBrainGraphOverview runs the full loadNodes() path; a generous limit
    // keeps every node, so its node set is the reference derivation.
    const overview = await getBrainGraphOverview({ limit: 250 });
    const fullPath = overview.nodes
      .map(n => ({ id: n.id, label: n.label, brainType: n.brainType }))
      .sort(byId);

    const { nodes } = await getBrainGraphSearchIndex();
    expect(nodes.slice().sort(byId)).toEqual(fullPath);
    expect(nodes).toHaveLength(6);
  });

  it('emits nodes in entity-type order, then goals, then journals', async () => {
    brainStorage.getAll.mockImplementation(async (type) => {
      if (type === 'memories') return [{ id: 'm1', name: 'M' }];
      if (type === 'people') return [{ id: 'p1', name: 'P' }];
      if (type === 'journals') return [{ id: '2026-01-01', content: 'Hello' }];
      return [];
    });
    getGoals.mockResolvedValue({ goals: [{ id: 'g1', title: 'G', status: 'active' }] });

    const { nodes } = await getBrainGraphSearchIndex();
    expect(nodes.map(n => n.id)).toEqual(['p1', 'm1', 'g1', '2026-01-01']);
  });

  it('keeps memories in store order rather than the ranked search order', async () => {
    onlyType('memories', [
      { id: 'older', name: 'Older', updatedAt: '2026-01-01T00:00:00.000Z' },
      { id: 'newer', name: 'Newer', updatedAt: '2026-02-01T00:00:00.000Z' }
    ]);
    const { nodes } = await getBrainGraphSearchIndex();
    expect(nodes.map(n => n.id)).toEqual(['older', 'newer']);
  });

  it('reads each store once and serves repeat requests from the projections', async () => {
    let journals = [{ id: '2026-01-01', content: 'x'.repeat(5000) },
      { id: '2026-01-02', content: '', segments: [{ text: 'Voice note' }] },
      { id: '2026-01-03', content: '', segments: [] }];
    brainStorage.getAll.mockImplementation(async type => type === 'journals' ? journals : []);

    const [index, overview] = await Promise.all([getBrainGraphSearchIndex(), getBrainGraphOverview()]);
    // 7 entity types (incl. songs and threads) + journals, one scan each.
    expect(brainStorage.getAll).toHaveBeenCalledTimes(8);
    expect(index.nodes.map(node => node.id)).toEqual(['2026-01-01', '2026-01-02']);
    expect(overview.nodes.map(node => node.summary)).toEqual(['x'.repeat(120), '']);

    const focused = await getBrainGraphNeighborhood({ focusId: '2026-01-01' });
    expect(focused.nodes[0].summary).toBe('x'.repeat(120));
    expect(brainStorage.getAll).toHaveBeenCalledTimes(8);

    journals = [{ id: '2026-01-01', content: 'Edited journal' }];
    // Daily Log writes and peer applies use the silent-write invalidation.
    brainStorage.brainEvents.emit('record:changed', { type: 'journals', id: '2026-01-01' });
    const edited = await getBrainGraphOverview();
    expect(edited.nodes.map(node => node.summary)).toEqual(['Edited journal']);
    expect(brainStorage.getAll).toHaveBeenCalledTimes(9);

    brainStorage.brainEvents.emit('journals:upserted', { record: { id: '2026-01-01', content: 'Updated again' } });
    expect((await getBrainGraphNeighborhood({ focusId: '2026-01-01' })).nodes[0].summary).toBe('Updated again');
    brainStorage.brainEvents.emit('journals:deleted', { id: '2026-01-01' });
    expect((await getBrainGraphOverview()).nodes).toEqual([]);
    expect(brainStorage.getAll).toHaveBeenCalledTimes(9);
  });

  it('keeps unrendered payloads and journal bodies out of the projections it reads', async () => {
    brainStorage.getAll.mockImplementation(async (type) => {
      if (type === 'memories') return [{
        id: 'm1',
        name: 'A memory',
        content: 'x'.repeat(500),
        embedding: [1, 2, 3],
        attachments: [{ blob: 'y'.repeat(500) }]
      }];
      if (type === 'journals') return [{
        id: '2026-01-01',
        content: 'z'.repeat(5000),
        segments: [{ text: 'z'.repeat(5000) }]
      }];
      if (type === 'songs') return [{
        id: 's1',
        title: 'Example song',
        content: { format: 'chordpro', text: 'x'.repeat(5000) }
      }];
      return [];
    });

    await getBrainGraphSearchIndex();

    const [memory] = await getBrainProjections('memories', { ranked: false });
    expect(memory.embedding).toBeUndefined();
    expect(memory.attachments).toBeUndefined();

    const [song] = await getBrainProjections('songs', { ranked: false });
    expect(song.content).toBeUndefined();

    // Keep the graph tooltip, not the full Daily Log body or voice segments.
    expect(await getBrainProjections('journals', { ranked: false })).toEqual([
      { id: '2026-01-01', date: undefined, hasBody: true, summary: 'z'.repeat(120) }
    ]);
  });
});

describe('getBrainGraphOverview', () => {
  it('returns an empty graph when no entities exist', async () => {
    const result = await getBrainGraphOverview();
    expect(result).toEqual({ nodes: [], edges: [], hasEmbeddings: false, mode: 'overview' });
  });

  it('skips archived records and aggregates the rest into nodes', async () => {
    brainStorage.getAll.mockImplementation(async (type) => {
      if (type === 'people') return [
        { id: 'p1', name: 'Alice', tags: ['friend'], archived: false },
        { id: 'p2', name: 'Bob', tags: [], archived: true }
      ];
      if (type === 'projects') return [{ id: 'pr1', title: 'Phoenix', context: 'launch q4', tags: ['work'] }];
      return [];
    });
    const result = await getBrainGraphOverview({ limit: 100 });
    expect(result.nodes).toHaveLength(2);
    expect(result.nodes.map(n => n.label).sort()).toEqual(['Alice', 'Phoenix']);
  });

  it('keeps projected summaries, tags, and status for edge-bearing views', async () => {
    onlyType('people', [{
      id: 'p1',
      name: 'Ada Placeholder',
      description: 'Example description',
      tags: ['example'],
      status: 'active'
    }]);

    const result = await getBrainGraphOverview({ limit: 100 });

    expect(result.nodes).toMatchObject([{
      id: 'p1',
      summary: 'Example description',
      tags: ['example'],
      status: 'active'
    }]);
  });

  it('bounds node summaries to 200 chars for entities and goals', async () => {
    onlyType('memories', [{ id: 'm1', title: 'Long', content: 'word '.repeat(1000) }]);
    const result = await getBrainGraphOverview({ limit: 100 });
    const summary = result.nodes.find(n => n.id === 'm1').summary;
    expect(summary.length).toBeLessThanOrEqual(200);
    expect(summary.endsWith('…')).toBe(true);
  });

  it('summarizes a SongBook node with its artist, never its content object (#4105)', async () => {
    onlyType('songs', [{
      id: 's1',
      title: 'Example Song',
      artist: 'Placeholder Band',
      tags: ['acoustic'],
      // The sheet body is an object on a song record, not a string — the
      // summary chain must never fall through to it.
      content: { format: 'chordpro', text: '[C]la la la' }
    }]);
    const result = await getBrainGraphOverview({ limit: 100 });
    expect(result.nodes).toHaveLength(1);
    expect(result.nodes[0]).toMatchObject({
      id: 's1',
      brainType: 'songs',
      label: 'Example Song',
      summary: 'Placeholder Band',
      tags: ['acoustic']
    });
  });

  it('emits shared_tag edges between a song and another brain record (#4105)', async () => {
    brainStorage.getAll.mockImplementation(async (type) => {
      if (type === 'songs') return [{ id: 's1', title: 'Example Song', tags: ['practice', 'guitar'] }];
      if (type === 'projects') return [{ id: 'pr1', title: 'Learn guitar', tags: ['practice', 'guitar'] }];
      return [];
    });
    const result = await getBrainGraphOverview({ limit: 100 });
    const tagEdges = result.edges.filter(e => e.type === 'shared_tag');
    expect(tagEdges).toHaveLength(1);
    expect([tagEdges[0].source, tagEdges[0].target].sort()).toEqual(['pr1', 's1']);
  });

  it('falls back to "(untitled)" when an entity has no name/title', async () => {
    onlyType('ideas', [{ id: 'i1', tags: [] }]);
    const result = await getBrainGraphOverview({ limit: 100 });
    expect(result.nodes[0].label).toBe('(untitled)');
  });

  it('emits a shared_tag edge when Jaccard >= 0.3', async () => {
    onlyType('people', [
      { id: 'a', name: 'A', tags: ['x', 'y'] },
      { id: 'b', name: 'B', tags: ['x', 'y', 'z'] }
    ]);
    const result = await getBrainGraphOverview({ limit: 100 });
    const tagEdges = result.edges.filter(e => e.type === 'shared_tag');
    expect(tagEdges).toHaveLength(1);
    expect(tagEdges[0].weight).toBeCloseTo(2 / 3, 5);
    expect([tagEdges[0].source, tagEdges[0].target].sort()).toEqual(['a', 'b']);
  });

  it('does not emit shared_tag edges below the 0.3 Jaccard threshold', async () => {
    onlyType('people', [
      { id: 'a', name: 'A', tags: ['x', 'p', 'q'] },
      { id: 'b', name: 'B', tags: ['x', 'r', 's'] }
    ]);
    const result = await getBrainGraphOverview({ limit: 100 });
    expect(result.edges).toEqual([]);
  });

  it('remaps CoS memory edges through the bridge to brain ids', async () => {
    onlyType('people', [{ id: 'p1', name: 'Alice' }, { id: 'p2', name: 'Bob' }]);
    loadBridgeMap.mockResolvedValue({ 'people:p1': 'mem-1', 'people:p2': 'mem-2' });
    memoryBackend.getGraphData.mockResolvedValue({
      edges: [{ source: 'mem-1', target: 'mem-2', type: 'similar', weight: 0.9 }]
    });
    const result = await getBrainGraphOverview({ limit: 100 });
    expect(result.hasEmbeddings).toBe(true);
    expect(result.edges).toHaveLength(1);
    expect([result.edges[0].source, result.edges[0].target].sort()).toEqual(['p1', 'p2']);
    expect(result.edges[0].type).toBe('similar');
    expect(result.edges[0].weight).toBe(0.9);
  });

  it('preserves explicit "linked" type and does not flip hasEmbeddings on its own', async () => {
    onlyType('projects', [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }]);
    loadBridgeMap.mockResolvedValue({ 'projects:a': 'm-a', 'projects:b': 'm-b' });
    memoryBackend.getGraphData.mockResolvedValue({
      edges: [{ source: 'm-a', target: 'm-b', type: 'linked', weight: 1 }]
    });
    const result = await getBrainGraphOverview({ limit: 100 });
    expect(result.edges[0].type).toBe('linked');
    expect(result.hasEmbeddings).toBe(false);
  });

  it('drops cos edges whose endpoints are not in the bridge', async () => {
    onlyType('people', [{ id: 'p1', name: 'A' }]);
    memoryBackend.getGraphData.mockResolvedValue({
      edges: [{ source: 'mem-X', target: 'mem-Y', type: 'similar', weight: 0.5 }]
    });
    const result = await getBrainGraphOverview({ limit: 100 });
    expect(result.edges).toEqual([]);
  });

  // #10953: the memory graph read is scoped to memories bridged to a node in
  // the current set — archived records and bridge entries whose record is gone
  // contribute nothing, so they are never submitted as similarity sources.
  it('scopes the memory graph read to memories bridged to current nodes', async () => {
    brainStorage.getAll.mockImplementation(async (type) => {
      if (type === 'people') return [{ id: 'p1', name: 'A' }, { id: 'p2', name: 'B', archived: true }];
      if (type === 'ideas') return [{ id: 'i1', title: 'Idea' }];
      return [];
    });
    loadBridgeMap.mockResolvedValue({
      'people:p1': 'mem-1',
      'people:p2': 'mem-archived',
      'ideas:i1': 'mem-2',
      'projects:gone': 'mem-missing'
    });
    memoryBackend.getGraphData.mockResolvedValue({ nodes: [], edges: [] });
    await getBrainGraphOverview({ limit: 100 });
    expect(memoryBackend.getGraphData).toHaveBeenCalledTimes(1);
    const [{ sourceIds }] = memoryBackend.getGraphData.mock.calls[0];
    expect([...sourceIds].sort()).toEqual(['mem-1', 'mem-2']);

    memoryBackend.getGraphData.mockClear();
    await getBrainGraphNeighborhood({ focusId: 'p1' });
    expect(memoryBackend.getGraphData).toHaveBeenCalledTimes(1);
    expect([...memoryBackend.getGraphData.mock.calls[0][0].sourceIds].sort()).toEqual(['mem-1', 'mem-2']);
  });

  it('skips the memory graph read when fewer than two current nodes are bridged', async () => {
    onlyType('people', [{ id: 'p1', name: 'A' }, { id: 'p2', name: 'B' }]);
    // Zero bridged nodes.
    await getBrainGraphOverview({ limit: 100 });
    // One bridged node — its other mapping points at a record that is not a node.
    loadBridgeMap.mockResolvedValue({ 'people:p1': 'mem-1', 'people:gone': 'mem-2' });
    const result = await getBrainGraphOverview({ limit: 100 });
    await getBrainGraphNeighborhood({ focusId: 'p1' });
    expect(memoryBackend.getGraphData).not.toHaveBeenCalled();
    expect(result.edges).toEqual([]);
    expect(result.hasEmbeddings).toBe(false);
  });

  it('does not duplicate an edge that is both a memory link and a tag overlap', async () => {
    onlyType('people', [
      { id: 'a', name: 'A', tags: ['x', 'y'] },
      { id: 'b', name: 'B', tags: ['x', 'y'] }
    ]);
    loadBridgeMap.mockResolvedValue({ 'people:a': 'm-a', 'people:b': 'm-b' });
    memoryBackend.getGraphData.mockResolvedValue({
      edges: [{ source: 'm-a', target: 'm-b', type: 'similar', weight: 0.95 }]
    });
    const result = await getBrainGraphOverview({ limit: 100 });
    expect(result.edges).toHaveLength(1);
    expect(result.edges[0].type).toBe('similar');
  });

  it('returns at most `limit` nodes', async () => {
    onlyType('memories', Array.from({ length: 20 }, (_, i) => ({ id: `n${i}`, name: `N${i}`, tags: ['shared'] })));
    const { nodes, edges } = await getBrainGraphOverview({ limit: 5 });
    expect(nodes).toHaveLength(5);
    const ids = new Set(nodes.map(n => n.id));
    for (const e of edges) {
      expect(ids.has(e.source) && ids.has(e.target)).toBe(true);
    }
  });

  it('caps the shared_tag explosion — a fully co-tagged set stays bounded', async () => {
    // 40 nodes all sharing the same tags = C(40,2)=780 pairs uncapped. The
    // per-node cap (8) holds it to <= 40*8 — this is the fix for the 1M-edge crash.
    const N = 40;
    onlyType('memories', Array.from({ length: N }, (_, i) => ({ id: `n${i}`, name: `N${i}`, tags: ['x', 'y'] })));
    const { nodes, edges } = await getBrainGraphOverview({ limit: N });
    expect(nodes).toHaveLength(N);
    expect(edges.every(e => e.type === 'shared_tag')).toBe(true);
    expect(edges.length).toBeLessThan((N * (N - 1)) / 2);
    expect(edges.length).toBeLessThanOrEqual(N * 8);
  });

  it('deduplicates repeated tags on a single node when computing Jaccard similarity', async () => {
    onlyType('people', [
      // Unique tags: {x, p, q} vs {x, r, s} → 1/5 = 0.2 (< 0.3), despite repeated 'x'
      { id: 'a', name: 'A', tags: ['x', 'x', 'x', 'p', 'q'] },
      { id: 'b', name: 'B', tags: ['x', 'x', 'r', 's'] },
      // Unique tags: {m, n} vs {m, n, o} → 2/3 (>= 0.3)
      { id: 'c', name: 'C', tags: ['m', 'm', 'n'] },
      { id: 'd', name: 'D', tags: ['m', 'n', 'n', 'o'] }
    ]);
    const { edges } = await getBrainGraphOverview({ limit: 100 });
    expect(edges).toHaveLength(1);
    expect(edges[0]).toEqual({ source: 'c', target: 'd', type: 'shared_tag', weight: 2 / 3 });
  });

  it('includes shared_tag edges at exact 0.3 Jaccard boundary and excludes just below', async () => {
    onlyType('people', [
      // 3 shared / 10 union = 0.3 exact
      { id: 'b1', name: 'B1', tags: ['s1', 's2', 's3', 'u1', 'u2', 'u3'] },
      { id: 'b2', name: 'B2', tags: ['s1', 's2', 's3', 'v1', 'v2', 'v3', 'v4'] },
      // 2 shared / 7 union ≈ 0.2857 < 0.3
      { id: 'l1', name: 'L1', tags: ['k1', 'k2', 'w1', 'w2'] },
      { id: 'l2', name: 'L2', tags: ['k1', 'k2', 'z1', 'z2', 'z3'] }
    ]);
    const { edges } = await getBrainGraphOverview({ limit: 100 });
    expect(edges).toHaveLength(1);
    expect(edges[0].source).toBe('b1');
    expect(edges[0].target).toBe('b2');
    expect(edges[0].type).toBe('shared_tag');
    expect(edges[0].weight).toBeCloseTo(0.3, 10);
  });

  it('produces deterministic top-K shared_tag edges on dense hubs regardless of input order', async () => {
    const records = Array.from({ length: 15 }, (_, i) => ({
      id: `n${String(i).padStart(2, '0')}`,
      name: `N${i}`,
      tags: ['hub', 'shared']
    }));

    onlyType('memories', records);
    const forward = await getBrainGraphOverview({ limit: 15 });

    __resetBrainSearchIndex();
    onlyType('memories', [...records].reverse());
    const reversed = await getBrainGraphOverview({ limit: 15 });

    const normalize = (edges) => edges
      .map(e => `${e.source}-${e.target}:${e.type}:${e.weight}`)
      .sort();

    expect(normalize(forward.edges)).toEqual(normalize(reversed.edges));
    expect(forward.edges.length).toBeGreaterThan(0);
    expect(forward.edges.length).toBeLessThanOrEqual(15 * 8);
  });

  it('emits adjacency-backed induced edges once per in-set pair and excludes out-of-set endpoints', async () => {
    onlyType('people', [
      { id: 'p1', name: 'P1', tags: ['shared'] },
      { id: 'p2', name: 'P2', tags: ['shared'] },
      { id: 'p3', name: 'P3', tags: ['shared'] },
      { id: 'p4', name: 'P4', tags: [] }
    ]);
    loadBridgeMap.mockResolvedValue({
      'people:p1': 'm1',
      'people:p2': 'm2',
      'people:p3': 'm3',
      'people:p4': 'm4'
    });
    memoryBackend.getGraphData.mockResolvedValue({
      edges: [
        { source: 'm2', target: 'm1', type: 'linked', weight: 1 },
        { source: 'm1', target: 'm3', type: 'similar', weight: 0.85 },
        { source: 'm3', target: 'm4', type: 'similar', weight: 0.7 }
      ]
    });

    // Limit to 3 nodes: p1, p2, p3 have higher connectivity scores than p4.
    const { nodes, edges } = await getBrainGraphOverview({ limit: 3 });
    expect(nodes.map(n => n.id).sort()).toEqual(['p1', 'p2', 'p3']);

    // p1-p2 (linked) and p1-p3 (similar) take precedence over shared_tag;
    // p2-p3 has no explicit/semantic edge so it gets shared_tag;
    // p3-p4 is excluded because p4 is outside the bounded node set.
    const sortedEdges = [...edges].sort((a, b) => `${a.source}-${a.target}`.localeCompare(`${b.source}-${b.target}`));
    expect(sortedEdges).toEqual([
      { source: 'p1', target: 'p2', type: 'linked', weight: 1 },
      { source: 'p1', target: 'p3', type: 'similar', weight: 0.85 },
      { source: 'p2', target: 'p3', type: 'shared_tag', weight: 1 }
    ]);
  });
});

describe('getBrainGraphNeighborhood', () => {
  it('returns the focus plus capped neighbors, each connected to the focus', async () => {
    onlyType('memories', [
      { id: 'focus', name: 'F', tags: ['t'] },
      ...Array.from({ length: 6 }, (_, i) => ({ id: `nb${i}`, name: `NB${i}`, tags: ['t'] })),
      ...Array.from({ length: 3 }, (_, i) => ({ id: `other${i}`, name: `O${i}`, tags: ['z'] }))
    ]);
    const { nodes, edges, focusId, mode } = await getBrainGraphNeighborhood({ focusId: 'focus', limit: 80 });
    expect(mode).toBe('neighborhood');
    expect(focusId).toBe('focus');
    const ids = nodes.map(n => n.id);
    expect(ids).toContain('focus');
    expect(ids).not.toContain('other0');
    const neighborIds = ids.filter(id => id !== 'focus');
    expect(neighborIds).toHaveLength(6);
    for (const nb of neighborIds) {
      const connected = edges.some(e =>
        (e.source === 'focus' && e.target === nb) || (e.target === 'focus' && e.source === nb));
      expect(connected).toBe(true);
    }
  });

  it('honors the neighbor limit', async () => {
    onlyType('memories', [
      { id: 'focus', name: 'F', tags: ['t'] },
      ...Array.from({ length: 30 }, (_, i) => ({ id: `nb${i}`, name: `NB${i}`, tags: ['t'] }))
    ]);
    const { nodes } = await getBrainGraphNeighborhood({ focusId: 'focus', limit: 10 });
    expect(nodes.length).toBeLessThanOrEqual(11);
    expect(nodes.some(n => n.id === 'focus')).toBe(true);
  });

  it('flags an unknown focus as notFound', async () => {
    onlyType('memories', [{ id: 'a', name: 'A' }]);
    const res = await getBrainGraphNeighborhood({ focusId: 'missing' });
    expect(res.notFound).toBe(true);
    expect(res.nodes).toEqual([]);
  });

  it('includes neighbors reached via remapped linked/similar edges', async () => {
    onlyType('memories', [{ id: 'focus', name: 'F', tags: [] }, { id: 'friend', name: 'Fr', tags: [] }]);
    loadBridgeMap.mockResolvedValue({ 'memories:focus': 'mem-f', 'memories:friend': 'mem-r' });
    memoryBackend.getGraphData.mockResolvedValue({
      edges: [{ source: 'mem-f', target: 'mem-r', type: 'linked', weight: 1 }]
    });
    const { nodes, edges } = await getBrainGraphNeighborhood({ focusId: 'focus' });
    expect(nodes.map(n => n.id).sort()).toEqual(['focus', 'friend']);
    expect(edges.some(e => e.type === 'linked')).toBe(true);
  });

  it('deduplicates repeated focus and candidate tags when scoring neighborhood shared-tag candidates', async () => {
    onlyType('memories', [
      { id: 'focus', name: 'F', tags: ['x', 'x', 'p', 'q'] },
      // Unique tags: {x, r, s} vs {x, p, q} → 1/5 = 0.2 (< 0.3)
      { id: 'low', name: 'Low', tags: ['x', 'x', 'r', 's'] },
      // Unique tags: {x, p, q} vs {x, p, q} → 3/3 = 1.0 (>= 0.3)
      { id: 'high', name: 'High', tags: ['x', 'p', 'p', 'q'] }
    ]);
    const { nodes, edges } = await getBrainGraphNeighborhood({ focusId: 'focus', limit: 80 });
    expect(nodes.map(n => n.id).sort()).toEqual(['focus', 'high']);
    expect(edges).toEqual([{ source: 'focus', target: 'high', type: 'shared_tag', weight: 1 }]);
  });
});

describe('goals and journal nodes', () => {
  it('includes active goals as graph nodes with correct shape', async () => {
    getGoals.mockResolvedValue({ goals: [
      { id: 'g1', title: 'Run a marathon', description: 'sub-3h', tags: ['fitness'], status: 'active', progress: 42 }
    ] });
    const { nodes } = await getBrainGraphSearchIndex();
    const goalNode = nodes.find(n => n.id === 'g1');
    expect(goalNode).toBeDefined();
    expect(goalNode.brainType).toBe('goals');
    expect(goalNode.label).toBe('Run a marathon');
  });

  it('excludes completed and abandoned goals', async () => {
    getGoals.mockResolvedValue({ goals: [
      { id: 'g1', title: 'Done goal', status: 'completed', tags: [], progress: 100 },
      { id: 'g2', title: 'Dropped goal', status: 'abandoned', tags: [], progress: 0 },
      { id: 'g3', title: 'Active goal', status: 'active', tags: [], progress: 10 }
    ] });
    const { nodes } = await getBrainGraphSearchIndex();
    const ids = nodes.map(n => n.id);
    expect(ids).not.toContain('g1');
    expect(ids).not.toContain('g2');
    expect(ids).toContain('g3');
  });

  it('includes non-empty journal entries as graph nodes', async () => {
    brainStorage.getAll.mockImplementation(async (type) =>
      type === 'journals' ? [{ id: '2026-01-01', content: 'Hello world' }] : []
    );
    const { nodes } = await getBrainGraphSearchIndex();
    const journalNode = nodes.find(n => n.id === '2026-01-01');
    expect(journalNode).toBeDefined();
    expect(journalNode.brainType).toBe('journals');
    expect(journalNode.label).toBe('2026-01-01');
  });

  it('skips empty journal entries (no content and no segments)', async () => {
    brainStorage.getAll.mockImplementation(async (type) =>
      type === 'journals' ? [
        { id: '2026-01-01', content: '' },
        { id: '2026-01-02', content: 'Has content' }
      ] : []
    );
    const { nodes } = await getBrainGraphSearchIndex();
    const ids = nodes.map(n => n.id);
    expect(ids).not.toContain('2026-01-01');
    expect(ids).toContain('2026-01-02');
  });

  it('includes SongBook records as graph nodes labelled by title (#4105)', async () => {
    onlyType('songs', [{ id: 's1', title: 'Example Song', artist: 'Placeholder Band' }]);
    const { nodes } = await getBrainGraphSearchIndex();
    expect(nodes).toEqual([{ id: 's1', label: 'Example Song', brainType: 'songs' }]);
  });

  it('includes Thread records as graph nodes labelled by title and skips archived threads (#7664)', async () => {
    onlyType('threads', [
      { id: 'th1', title: 'Sprint planning', status: 'open', notes: 'Backlog items', tags: ['planning'] },
      { id: 'th2', title: 'Old loop', status: 'archived' }
    ]);
    const { nodes } = await getBrainGraphSearchIndex();
    expect(nodes).toEqual([{ id: 'th1', label: 'Sprint planning', brainType: 'threads' }]);

    const overview = await getBrainGraphOverview({ limit: 50 });
    const thNode = overview.nodes.find(n => n.id === 'th1');
    expect(thNode).toEqual({
      id: 'th1',
      brainType: 'threads',
      label: 'Sprint planning',
      summary: 'Backlog items',
      tags: ['planning'],
      importance: 0.6,
      status: 'open'
    });
    expect(overview.nodes.find(n => n.id === 'th2')).toBeUndefined();
  });
});

describe('Brain graph HTTP responses', () => {
  const app = express();
  app.use('/api/brain', brainGraphRoutes);

  beforeEach(() => {
    brainStorage.getAll.mockImplementation(async (type) => {
      if (type === 'people') return [{ id: 'p1', name: 'A', tags: ['example'] }, { id: 'p2', name: 'B', tags: ['example'] }];
      if (type === 'journals') return [{ id: '2026-01-01', content: 'Example entry' }];
      return [];
    });
    getGoals.mockResolvedValue({ goals: [{ id: 'g1', title: 'Example goal' }] });
    loadBridgeMap.mockResolvedValue({ 'people:p1': 'm1', 'people:p2': 'm2' });
    memoryBackend.getGraphData.mockResolvedValue({ edges: [] });
  });

  it('keeps the existing response fields when all reads succeed', async () => {
    const response = await request(app).get('/api/brain/graph');
    expect(response.status).toBe(200);
    expect(Object.keys(response.body).sort()).toEqual(['edges', 'hasEmbeddings', 'mode', 'nodes']);
    expect(response.body.hasEmbeddings).toBe(false);
    expect(response.body.nodes.map(node => node.id)).toEqual(['p1', 'p2', 'g1', '2026-01-01']);
  });

  it.each(['', '?focus=p1'])('reports a failed edge read while retaining shared-tag edges (%s)', async (query) => {
    memoryBackend.getGraphData.mockRejectedValue(new Error('unavailable'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await request(app).get(`/api/brain/graph${query}`);
      expect(response.status).toBe(200);
      expect(response.body.edgesUnavailable).toBe(true);
      expect(response.body).not.toHaveProperty('hasEmbeddings');
      expect(response.body.nodes.map(node => node.id)).toEqual(expect.arrayContaining(['p1', 'p2']));
      expect(response.body.edges).toEqual([{ source: 'p1', target: 'p2', type: 'shared_tag', weight: 1 }]);
      expect(log).toHaveBeenCalledTimes(1);
    } finally {
      log.mockRestore();
    }
  });

  it.each(['goals', 'journals'])('reports unavailable %s in the graph and search index', async (type) => {
    const failure = new Error('unavailable');
    if (type === 'goals') getGoals.mockRejectedValue(failure);
    else {
      const read = brainStorage.getAll.getMockImplementation();
      brainStorage.getAll.mockImplementation(async (entityType) => {
        if (entityType === 'journals') throw failure;
        return read(entityType);
      });
    }
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const path of ['/graph', '/graph/search-index']) {
        log.mockClear();
        const response = await request(app).get(`/api/brain${path}`);
        expect(response.status).toBe(200);
        expect(response.body.unavailable).toEqual([type]);
        expect(response.body.nodes.map(node => node.id)).toEqual([
          'p1', 'p2', type === 'goals' ? '2026-01-01' : 'g1'
        ]);
        expect(log).toHaveBeenCalledTimes(1);
      }
    } finally {
      log.mockRestore();
    }
  });
});
