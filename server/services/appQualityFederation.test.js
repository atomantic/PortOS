import { beforeEach, it, expect, vi } from 'vitest';
import { mockNoPeers } from '../lib/mockPathsDataRoot.js';
import { exportPortosQuality, collectAppQuality, buildQualitySnapshot, readReleaseQuality, FEDERATION_LEGACY_CATEGORIES, resetQualityPeerPullState } from './appQualityFederation.js';
import { instanceEvents } from './instanceEvents.js';
import { PORTOS_APP_ID } from '../lib/appIdentity.js';
import { QUALITY_SCORE_BANDS } from '../lib/auditDomains.js';

beforeEach(() => resetQualityPeerPullState());
import { enrichAppsWithQuality, getAppQualityHistory } from './appQuality.js';
import { classifyQualitySnapshot, qualityFileFromWireSnapshot } from './appQualitySnapshotFormat.js';
vi.mock('./instances.js', () => mockNoPeers());
const now = Date.parse('2026-09-10T12:00:00Z');
const peer = { id: 'peer-a', instanceId: 'instance-a', enabled: true, address: '192.0.2.1', port: 5555 };
const getOriginInfo = async () => ({ host: 'github.com', fullName: 'atomantic/PortOS' });
// A score from the table carries the severity that gives it, so the page shows what the row says.
const severityFor = score => QUALITY_SCORE_BANDS.find(band => band.score === score)?.upTo ?? 5;
const row = (category, score, assessed_at = '2026-09-10T10:00:00Z', extra = {}) => ({
  app_id: 'portos-default', category, agent_id: `agent-${category}`, assessed_at,
  report: { version: 1, category, score, worstSeverity: severityFor(score), coverage: 'broad', confidence: 'high',
    summary: 'Private paths /Users/person/project and audit narrative', scannedFiles: 12, totalFiles: 12 }, ...extra,
});
const deps = rows => ({ now, getOriginInfo, readFile: async () => null, getPeers: async () => [peer], query: vi.fn(async () => ({ rows })) });
const response = payload => new Response(JSON.stringify(payload), { status: 200 });

it('includes older and retired local measurements for publication without expanding peer exports', async () => {
  const source = deps([row('retired-audit', 55, '2025-01-01T10:00:00Z'), row('security', 80)]);
  const all = await buildQualitySnapshot({ id: 'portos-default' }, null, source);
  expect(source.query.mock.calls[0][1][1]).toBeNull();
  expect(all.measurements.map(m => m.report.category)).toEqual(['retired-audit', 'security']);
  const peerPayload = await exportPortosQuality(peer.instanceId, 30, source, undefined, ['retired-audit', 'security']);
  expect(peerPayload.measurements.map(m => m.report.category)).toEqual(['security']);
});

// Uniquely pins numeric-only privacy, peer consent and cross-install score convergence.
it('exports only validated local numeric evidence to approved sync peers', async () => {
  const local = deps([row('security', 40)]);
  const payload = await exportPortosQuality(peer.instanceId, 30, local);
  expect(payload).toMatchObject({ schemaVersion: 1, measurements: [{ report: { category: 'security', score: 40 } }] });
  expect(JSON.stringify(payload)).not.toMatch(/Private|Users|agent-security|summary|app_id|github/);
  expect(local.query.mock.calls[0][1][0]).toBe('portos-default');
  expect(local.query.mock.calls[0][1][1].toISOString()).toBe('2026-07-13T00:00:00.000Z');
  for (const caller of [undefined, 'unknown']) expect(await exportPortosQuality(caller, 30, local)).toBeNull();
  for (const disabled of [{ enabled: false }, { syncEnabled: false }, { directions: ['inbound'] }]) {
    const blocked = { ...local, getPeers: async () => [{ ...peer, ...disabled }] };
    expect(await exportPortosQuality(peer.instanceId, 30, blocked)).toBeNull();
    expect(await collectAppQuality({ id: PORTOS_APP_ID }, 30, blocked)).toMatchObject({ records: [], federation: { peers: 0 } });
  }
  expect(await exportPortosQuality(peer.instanceId, 30, { ...local, getOriginInfo: async () => ({}) })).toBeNull();
});

it('combines newest categories in app view and UTC history without changing other apps or forwarding evidence', async () => {
  const remote = await exportPortosQuality(peer.instanceId, 30, deps([row('security', 80), row('performance', 66)]));
  const local = { ...deps([row('security', 40, '2026-09-09T10:00:00Z')]), peerFetch: vi.fn(async () => response(remote)) };
  const apps = await enrichAppsWithQuality([{ id: 'portos-default' }, { id: 'other' }], local);
  // security uses the newer peer run (80) directly; performance is the peer's alone (66).
  expect(apps[0].quality).toMatchObject({ score: 73,ratedCategories: 2, federation: { peers: 1, available: 1, unavailable: 0 } });
  expect(apps[0].quality.categories.find(c => c.id === 'security')).toMatchObject({ sourcePeerId: 'peer-a', agentId: null });
  expect(apps[1].quality.score).toBeNull();
  expect(local.peerFetch.mock.calls[0]).toEqual([expect.stringMatching(/^http:\/\/192\.0\.2\.1:5555\/api\/apps\/quality-federation\?days=30&repositories=[a-f0-9]{64}&categories=security%2C/),
    expect.objectContaining({ signal: expect.any(AbortSignal), redirect: 'error', maxBytes: 4194304 }), peer]);
  const history = await getAppQualityHistory({ id: 'portos-default' }, 30, local);
  expect(history.points.find(p => p.date === '2026-09-09').score).toBe(40);
  expect(history.points.at(-1)).toMatchObject({ score: 73, ratedCategories: 2 });
  expect((await enrichAppsWithQuality([{ id: 'portos-default' }], local))[0].quality.score).toBe(73);
  expect((await exportPortosQuality(peer.instanceId, 30, local)).measurements.map(m => m.report.score)).toEqual([40]);
});

// A peer on an older catalog validates the whole payload strictly: one row in a
// category it does not know would make it drop every measurement from us.
it('sends a requester only the categories it can parse, and the pre-expansion set to one that does not say', async () => {
  const source = deps([row('security', 80), row('privacy', 60)]);
  const legacy = await exportPortosQuality(peer.instanceId, 30, source);
  expect(legacy.measurements.map(m => m.report.category)).toEqual(['security']);
  const current = await exportPortosQuality(peer.instanceId, 30, source, undefined, ['security', 'privacy']);
  expect(current.measurements.map(m => m.report.category).sort()).toEqual(['privacy', 'security']);
  expect(FEDERATION_LEGACY_CATEGORIES).toHaveLength(25);
});

it('sends both original profiles to an older peer and the grouped category only when requested', async () => {
  const source = deps([row('simplify', 65), row('better-complexity', 75), row('code-simplification', 85)]);
  const eligible = ['simplify', 'better-complexity'];
  const old = await exportPortosQuality(peer.instanceId, 30, source, undefined, eligible);
  expect(old.measurements.map(item => item.report.category).sort()).toEqual([...eligible].sort());
  const domains = await exportPortosQuality(peer.instanceId, 30, source, undefined, ['code-simplification']);
  expect(domains.measurements.map(item => item.report.category)).toEqual(['code-simplification']);
});

it('keeps a newer peer\'s known categories when it also sends one this install cannot parse', async () => {
  const remote = await exportPortosQuality(peer.instanceId, 30, deps([row('security', 80)]));
  const withUnknown = { ...remote, measurements: [...remote.measurements,
    { ...remote.measurements[0], measurementId: 'c'.repeat(64), report: { ...remote.measurements[0].report, category: 'example-future-lens' } }] };
  const { records, federation } = await collectAppQuality({ id: PORTOS_APP_ID }, 30, { ...deps([]), peerFetch: async () => response(withUnknown) });
  expect(records.map(record => record.category)).toEqual(['security']);
  expect(federation).toMatchObject({ available: 1, unavailable: 0 });
});

it('reads stored lifecycle measurements under the renamed category', async () => {
  const [app] = await enrichAppsWithQuality(
    [{ id: 'portos-default' }],
    deps([row('react-lifecycle', 74)]),
  );
  expect(app.quality.categories.find(category => category.id === 'ui-runtime-bugs'))
    .toMatchObject({ score: 74,coverage: 'broad', stale: false });
});

it('keeps local scores on old, offline, malformed, oversize or mismatched peers and rejects future evidence', async () => {
  const payload = await exportPortosQuality(peer.instanceId, 30, deps([row('security', 100)]));
  const local = deps([row('security', 40)]);
  // Each failure names the peer and a fixed reason code, never the peer's own error text.
  for (const [fetch, reason] of [
    [async () => new Response('', { status: 404 }), 'incompatible'],
    [async () => new Response('', { status: 403 }), 'refused'],
    [async () => new Response('', { status: 500 }), 'error'],
    [async () => { throw new Error('offline'); }, 'unreachable'],
    [async () => response({ ...payload, schemaVersion: 2 }), 'incompatible'],
    [async () => response({ ...payload, repository: '0'.repeat(64) }), 'different-repository'],
    [async () => new Response('too large', { headers: { 'content-length': '4194305' } }), 'too-large'],
  ]) {
    resetQualityPeerPullState();
    const [app] = await enrichAppsWithQuality([{ id: 'portos-default' }], { ...local, peerFetch: fetch });
    expect(app.quality).toMatchObject({ score: 40, federation: { available: 0, unavailable: 1 } });
    expect(app.quality.federation.unavailablePeers).toEqual([{ id: 'peer-a', name: 'peer-a', reason }]);
  }
  // A malformed ROW costs that row, not the peer: the rest of its evidence counts.
  const oneBad = { ...payload, measurements: [{ ...payload.measurements[0], report: { ...payload.measurements[0].report, score: 101 } }] };
  const [partial] = await enrichAppsWithQuality([{ id: 'portos-default' }], { ...local, peerFetch: async () => response(oneBad) });
  expect(partial.quality).toMatchObject({ score: 40,federation: { available: 1, unavailable: 0 } });
  const future = { ...payload, measurements: [{ ...payload.measurements[0], assessedAt: '2026-09-11T00:00:00Z' }] };
  expect((await collectAppQuality({ id: PORTOS_APP_ID }, 30, { ...local, peerFetch: async () => response(future) })).records).toEqual([]);
});

it('keeps a fresh scored run in the window under newer partial evidence and breaks ties consistently', async () => {
  const partial = row('security', 80);
  partial.report.coverage = 'partial';
  partial.report.scannedFiles = 1;
  const payload = await exportPortosQuality(peer.instanceId, 30, deps([partial]));
  const partialDeps = { ...deps([row('security', 40, '2026-09-09T10:00:00Z')]), peerFetch: async () => response(payload) };
  // #12076: the partial run is the evidence row but the rolling figure still rests on the qualifying run.
  const [partialApp] = await enrichAppsWithQuality([{ id: 'portos-default' }], partialDeps);
  expect(partialApp.quality.score).toBe(40);
  expect(partialApp.quality.categories.find(c => c.id === 'security')).toMatchObject({ score: 40, runScore: 80, coverage: 'partial', sourcePeerId: 'peer-a', window: { runs: 1 } });
  expect((await getAppQualityHistory({ id: 'portos-default' }, 30, partialDeps)).points.at(-1).score).toBe(40);
  const a = row('security', 40, undefined, { agent_id: 'run-a' });
  const b = row('security', 74, undefined, { agent_id: 'run-b' });
  const scores = [];
  for (const [here, there] of [[a, b], [b, a]]) {
    const shared = await exportPortosQuality(peer.instanceId, 30, deps([there]));
    const combined = { ...deps([here]), peerFetch: async () => response(shared) };
    scores.push((await enrichAppsWithQuality([{ id: 'portos-default' }], combined))[0].quality.score);
    scores.push((await getAppQualityHistory({ id: 'portos-default' }, 30, combined)).points.at(-1).score);
  }
  expect(new Set(scores).size).toBe(1);
});

it('matches managed repositories with different local ids and excludes other origins', async () => {
  const getOriginInfo = async path => ({ host: 'github.com', fullName: path === '/unrelated' ? 'owner/other' : 'owner/app' });
  const source = { ...deps([row('security', 84)]), getOriginInfo };
  const payload = await buildQualitySnapshot({ id: 'remote-id', repoPath: '/remote/app' }, 30, source);
  const local = { ...deps([]), getOriginInfo, peerFetch: vi.fn(async () => response(payload)),
    getAppById: async id => ({ id, repoPath: '/local/app' }) };
  const [app] = await enrichAppsWithQuality([{ id: 'local-id', repoPath: '/local/app' }], local);
  expect(app.quality).toMatchObject({ score: 84, federation: { available: 1 } });
  expect(local.peerFetch.mock.calls[0][0]).toContain(`repositories=${payload.repository}`);
  expect((await getAppQualityHistory({ id: 'local-id', repoPath: '/local/app' }, 30, local)).points.at(-1).score).toBe(84);
  expect((await collectAppQuality({ id: 'other', repoPath: '/unrelated' }, 30, local)).records).toEqual([]);
  source.getAllApps = async () => [{ id: 'remote-id', repoPath: '/remote/app' }];
  expect(await exportPortosQuality(peer.instanceId, 30, source, payload.repository)).toEqual(payload);
  expect(source.query.mock.calls.at(-1)[1][0]).toBe('remote-id');
  expect(await exportPortosQuality(peer.instanceId, 30, source, '0'.repeat(64))).toBeNull();
});

// #12076: the wire contract stays v1 numeric. A v2 (slice-scored) run exports
// its run score where an older peer already reads one; the slice text, which
// names repository paths, never leaves the machine. The wire and the file keep the
// stored 64; the page reads both rows by the table (severity 5 is 80).
it('exports a slice-scored v2 record in the v1 numeric wire shape and reads it back into the window', async () => {
  const v2 = row('security', null);
  v2.report = { version: 2, category: 'security', slice: 'server/services/auth and /Users/person/private', sliceScore: 64, worstSeverity: 5,
    coverage: 'broad', confidence: 'high', summary: 'Private narrative', scannedFiles: 19, totalFiles: 20 };
  const payload = await exportPortosQuality(peer.instanceId, 30, deps([v2]));
  expect(payload).toMatchObject({ schemaVersion: 1, measurements: [{ report: { version: 1, category: 'security', score: 64, worstSeverity: 5, coverage: 'broad', confidence: 'high', scannedFiles: 20, totalFiles: 20 } }] });
  expect(JSON.stringify(payload)).not.toMatch(/slice|Users|narrative|summary/i);
  const snapshot = await buildQualitySnapshot(undefined, null, deps([v2]));
  expect(classifyQualitySnapshot(qualityFileFromWireSnapshot(snapshot))).toMatchObject({
    status: 'v3', records: [{ score: 64, coverage: 'broad', scannedFiles: 20, totalFiles: 20 }],
  });
  const peerPayload = { ...payload, measurements: [{ ...payload.measurements[0], measurementId: 'a'.repeat(64), assessedAt: '2026-09-10T09:00:00Z' }] };
  const peerFetch = async () => response(peerPayload);
  const apps = [{ id: 'portos-default' }];
  const [peerOnly] = await enrichAppsWithQuality(apps, { ...deps([]), peerFetch });
  expect(peerOnly.quality.categories.find(c => c.id === 'security'))
    .toMatchObject({ score: 80, sourcePeerId: peer.id, slice: null, window: { runs: 1 } });

  const [app] = await enrichAppsWithQuality(apps, { ...deps([v2]), peerFetch });
  expect(app.quality.categories.find(c => c.id === 'security'))
    .toMatchObject({ score: 80, runScore: 80, slice: v2.report.slice, scannedFiles: 19, totalFiles: 20, window: { runs: 1 } });
});

// PortOS's own release evidence goes through the same `.quality.json` path as
// every managed app: same filename, same reader, same guards.
it('loads release evidence without peers and never re-exports it', async () => {
  const payload = await buildQualitySnapshot(undefined, 30, deps([row('security', 84)]));
  const readPaths = [];
  const local = { ...deps([]), getPeers: async () => [],
    readFile: async path => { readPaths.push(path); return JSON.stringify(payload); } };
  expect((await enrichAppsWithQuality([{ id: 'portos-default' }], local))[0].quality.score).toBe(84);
  expect(readPaths.length).toBeGreaterThan(0);
  expect(readPaths.every(path => path.endsWith('.quality.json'))).toBe(true);
  expect((await getAppQualityHistory({ id: 'portos-default' }, 30, local)).points.at(-1).score).toBe(84);
  expect((await buildQualitySnapshot(undefined, 30, local)).measurements).toEqual([]);
  expect(await readReleaseQuality({ ...local, getOriginInfo: async () => ({ host: 'github.com', fullName: 'fork/PortOS' }) })).toEqual([]);
  expect(await readReleaseQuality({ ...local, readFile: async () => 'broken' })).toEqual([]);
});


const newerInstallSnapshot = (repository, assessedAt) => JSON.stringify({
  schemaVersion: 2, repository, reportVersion: 1,
  categories: ['security', 'example-future-lens'],
  coverage: ['broad', 'partial', 'unavailable', 'not-applicable'], confidence: ['low', 'medium', 'high'],
  measurements: [[assessedAt, 0, 74, 6, 0, 2, 10, 10], [assessedAt, 1, 58, 8, 0, 2, 10, 10]],
});

it('reads historical rows of categories this install cannot run', async () => {
  const getOriginInfo = async () => ({ host: 'github.com', fullName: 'owner/app' });
  const managed = { id: 'local-id', repoPath: '/repo/example-app' };
  const { repository } = await buildQualitySnapshot(managed, 30, { ...deps([row('security', 76)]), getOriginInfo });
  const body = newerInstallSnapshot(repository, '2026-09-10T10:00:00.000Z');
  const records = await readReleaseQuality({ ...deps([]), getOriginInfo, getPeers: async () => [], readFile: async () => body }, managed);
  expect(records.map(record => record.category)).toEqual(['security', 'example-future-lens']);
  const history = await getAppQualityHistory(managed, 30, { ...deps([]), getOriginInfo, getPeers: async () => [], readFile: async () => body });
  expect(history.additionalCategories).toEqual([{ id: 'example-future-lens', label: 'Example future lens' }]);
  expect(history.points.at(-1)).toMatchObject({ score: 74, ratedCategories: 1, categories: { 'example-future-lens': { score: 58 } } });
});

it('reads a managed app\'s committed .quality.json as release evidence and rejects a foreign or broken one', async () => {
  const getOriginInfo = async () => ({ host: 'github.com', fullName: 'owner/app' });
  const managed = { id: 'local-id', repoPath: '/repo/example-app' };
  const published = await buildQualitySnapshot(managed, 30, { ...deps([row('security', 74)]), getOriginInfo });
  const file = body => ({ ...deps([]), getOriginInfo, getPeers: async () => [], readFile: async () => body });

  const local = file(JSON.stringify(published));
  const records = await readReleaseQuality(local, managed);
  expect(records).toMatchObject([{ category: 'security', sourcePeerName: 'Release snapshot', report: { score: 74 } }]);
  expect(JSON.stringify(records)).not.toMatch(/Users|agent-security|app_id|github/);
  expect((await enrichAppsWithQuality([managed], local))[0].quality.score).toBe(74);
  expect((await getAppQualityHistory(managed, 30, local)).points.at(-1).score).toBe(74);

  // A different fork's snapshot is never mixed in.
  expect(await readReleaseQuality({ ...local, getOriginInfo: async () => ({ host: 'github.com', fullName: 'owner/other' }) }, managed)).toEqual([]);
  expect(await readReleaseQuality(file('not json'), managed)).toEqual([]);
  expect(await readReleaseQuality(file(JSON.stringify({ ...published, schemaVersion: 2 })), managed)).toEqual([]);
  expect(await readReleaseQuality(file(JSON.stringify({ quality: published })), managed)).toEqual([]);
  expect(await readReleaseQuality(local, { id: 'local-id' })).toEqual([]);
});

it('reads v2 and legacy snapshot files without writing, and drops future dates', async () => {
  const getOriginInfo = async () => ({ host: 'github.com', fullName: 'owner/app' });
  const managed = { id: 'local-id', repoPath: '/repo/example-app' };
  const published = await buildQualitySnapshot(managed, 30, { ...deps([row('security', 76)]), getOriginInfo });
  const v2 = qualityFileFromWireSnapshot(published);
  const writes = [];
  const file = bodyFor => ({
    ...deps([]), getOriginInfo, getPeers: async () => [],
    writeFile: async () => { writes.push('write'); },
    readFile: async path => bodyFor(path),
  });

  const records = await readReleaseQuality(file(() => v2), managed);
  expect(records).toMatchObject([{ category: 'security', sourcePeerName: 'Release snapshot', report: { score: 76 } }]);
  expect(writes).toEqual([]);
  expect(v2).not.toContain('measurementId');
  expect(v2).not.toContain(published.measurements[0].measurementId);
  expect(JSON.stringify(records)).not.toMatch(/Users|agent-security|app_id|github/);

  const legacy = await readReleaseQuality(file(path => {
    if (path.endsWith('.quality.json')) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return JSON.stringify(published);
  }), managed);
  expect(legacy).toMatchObject([{ report: { score: 76 } }]);

  const occupied = await readReleaseQuality(file(path => {
    if (path.endsWith('.quality.json')) return JSON.stringify({ schemaVersion: 3 });
    return JSON.stringify(published);
  }), managed);
  expect(occupied).toEqual([]);

  const future = JSON.parse(v2);
  future.measurements.push(['2026-09-11T00:00:00.000Z', 0, 10, 1, 0, 2, 12, 12]);
  expect(await readReleaseQuality(file(() => JSON.stringify(future)), managed)).toMatchObject([{ report: { score: 76 } }]);
});

it('keeps one broken checkout from failing the whole list or its own history read', async () => {
  // execGit rejecting inside repositoryKey (spawn failure, timeout) used to
  // escape both release reads and 500 GET /api/apps?includeQuality=true.
  const getOriginInfo = async path => {
    if (path === '/repo/broken') throw new Error('git spawn failed');
    return { host: 'github.com', fullName: 'owner/app' };
  };
  const healthy = { id: 'healthy-id', repoPath: '/repo/example-app' };
  const broken = { id: 'broken-id', repoPath: '/repo/broken' };
  const published = await buildQualitySnapshot(healthy, 30, { ...deps([row('security', 66)]), getOriginInfo });
  const local = { ...deps([]), getOriginInfo, getPeers: async () => [], readFile: async () => JSON.stringify(published) };

  const apps = await enrichAppsWithQuality([healthy, broken], local);
  expect(apps.map(entry => entry.id)).toEqual(['healthy-id', 'broken-id']);
  expect(apps[0].quality.score).toBe(66);
  expect(apps[1].quality.score).toBeNull();
  expect((await getAppQualityHistory(broken, 30, local)).points.at(-1).score).toBeNull();
});

it('exports a repository batch without changing the single-repository payload', async () => {
  const getOriginInfo = async path => ({ host: 'github.com', fullName: path === '/other' ? 'owner/other' : 'atomantic/PortOS' });
  const source = { ...deps([row('security', 80)]), getOriginInfo, getAllApps: async () => [
    { id: 'portos-default', repoPath: '/portos' },
    { id: 'other', repoPath: '/other' },
  ] };
  const portos = await buildQualitySnapshot({ id: 'portos-default', repoPath: '/portos' }, 30, source);
  const missing = 'ab'.repeat(32);
  const batch = await exportPortosQuality(peer.instanceId, 30, source, undefined, ['security'], [portos.repository, missing]);
  expect(batch).toMatchObject({ schemaVersion: 1, repositories: { [missing]: null } });
  expect(batch.repositories[portos.repository].map(item => item.report)).toEqual([{ category: 'security', score: 80, worstSeverity: 5, coverage: 'broad', confidence: 'high', scannedFiles: 12, totalFiles: 12, version: 1 }]);
  expect(batch.measurements).toBeUndefined();
  expect(JSON.stringify(batch)).not.toMatch(/Private|Users|agent-security|summary|github/);
  const single = await exportPortosQuality(peer.instanceId, 30, source);
  expect(single).toMatchObject({ schemaVersion: 1, repository: portos.repository });
  expect(single.repositories).toBeUndefined();
  expect(await exportPortosQuality('unknown', 30, source, undefined, undefined, [portos.repository])).toBeNull();
});

it('pulls each peer once for the list and falls back per repository for an older peer', async () => {
  const getOriginInfo = async path => ({ host: 'github.com', fullName: path });
  const apps = [{ id: 'one', repoPath: '/repo/one' }, { id: 'two', repoPath: '/repo/two' }];
  const source = { ...deps([]), getOriginInfo };
  const repositoryOf = async path => (await buildQualitySnapshot({ id: path, repoPath: path }, 30, source)).repository;
  const [hashOne, hashTwo] = await Promise.all([repositoryOf('/repo/one'), repositoryOf('/repo/two')]);
  const sample = (await exportPortosQuality(peer.instanceId, 30, deps([row('security', 74)]))).measurements[0];
  const peerFetch = vi.fn(async url => (url.includes('repositories=')
    ? response({ schemaVersion: 1, repositories: { [hashOne]: [sample], [hashTwo]: null } })
    : new Response('', { status: 500 })));
  const enriched = await enrichAppsWithQuality(apps, { ...deps([]), getOriginInfo, peerFetch });
  expect(peerFetch).toHaveBeenCalledTimes(1);
  expect(enriched[0].quality).toMatchObject({ score: 74,federation: { peers: 1, available: 1, unavailable: 0 } });
  expect(enriched[1].quality.federation.unavailablePeers).toEqual([{ id: 'peer-a', name: 'peer-a', reason: 'refused' }]);

  resetQualityPeerPullState();
  const legacyFetch = vi.fn(async url => {
    if (url.includes('repositories=')) return new Response('', { status: 404 });
    if (url.includes(`repository=${hashOne}`)) return response({ schemaVersion: 1, repository: hashOne, measurements: [sample] });
    return response({ schemaVersion: 1, repository: hashTwo, measurements: [] });
  });
  const legacyDeps = { ...deps([]), getOriginInfo, peerFetch: legacyFetch };
  const legacy = await enrichAppsWithQuality(apps, legacyDeps);
  expect(legacy[0].quality.score).toBe(74);
  expect(legacy[1].quality.federation).toMatchObject({ available: 1, unavailable: 0 });
  expect(legacyFetch.mock.calls.filter(call => call[0].includes('repositories='))).toHaveLength(1);
  expect(legacyFetch.mock.calls.filter(call => call[0].includes('&repository='))).toHaveLength(2);
  legacyFetch.mockClear();
  await enrichAppsWithQuality(apps, legacyDeps);
  expect(legacyFetch.mock.calls.some(call => call[0].includes('repositories='))).toBe(false);
  expect(legacyFetch).toHaveBeenCalledTimes(2);
});

it('does not wait on a sleeping peer again until the backoff passes or the peer recovers', async () => {
  const getOriginInfo = async () => ({ host: 'github.com', fullName: 'owner/app' });
  const apps = [{ id: 'one', repoPath: '/repo/one' }, { id: 'two', repoPath: '/repo/two' }];
  const asleep = { ...peer, id: 'peer-b', instanceId: 'instance-b', address: '192.0.2.2' };
  let calls = 0;
  const peerFetch = async () => { calls += 1; throw new Error('offline'); };
  const local = { ...deps([]), getOriginInfo, peerFetch, getPeers: async () => [peer, asleep] };
  const first = await enrichAppsWithQuality(apps, local);
  expect(calls).toBe(2);
  expect(first[0].quality.federation).toMatchObject({ peers: 2, available: 0, unavailable: 2 });
  expect(first[0].quality.federation.unavailablePeers).toEqual([
    { id: 'peer-a', name: 'peer-a', reason: 'unreachable' },
    { id: 'peer-b', name: 'peer-b', reason: 'unreachable' },
  ]);
  expect(first[1].quality.federation.unavailablePeers).toEqual(first[0].quality.federation.unavailablePeers);
  const started = Date.now();
  await enrichAppsWithQuality(apps, local);
  expect(Date.now() - started).toBeLessThan(1000);
  expect(calls).toBe(2);

  await enrichAppsWithQuality(apps, { ...local, now: now + 30_000 });
  expect(calls).toBe(4);

  await enrichAppsWithQuality([apps[0]], { ...local, freshPeerPull: true });
  expect(calls).toBe(6);
  await enrichAppsWithQuality(apps, local);
  expect(calls).toBe(6);
  instanceEvents.emit('peer:online', peer);
  const recovered = await enrichAppsWithQuality(apps, local);
  expect(calls).toBe(7);
  expect(recovered[0].quality.federation.unavailablePeers.map(item => item.id)).toEqual(['peer-a', 'peer-b']);
  instanceEvents.emit('sync:progress', { phase: 'complete', peerId: 'peer-b' });
  await enrichAppsWithQuality(apps, local);
  expect(calls).toBe(8);
});

it('keeps the history read off a machine the scores read just found asleep', async () => {
  let calls = 0;
  const local = { ...deps([]), peerFetch: async () => { calls += 1; throw new Error('offline'); } };
  const app = { id: 'portos-default' };
  const scoresRead = () => enrichAppsWithQuality([app], { ...local, freshPeerPull: true });
  await scoresRead();
  const history = await getAppQualityHistory(app, 30, local);
  expect(calls).toBe(1);
  expect(history.federation.unavailablePeers).toEqual([{ id: 'peer-a', name: 'peer-a', reason: 'unreachable' }]);
  await scoresRead();
  expect(calls).toBe(2);
});

it('shares one in-flight batch across overlapping list reads', async () => {
  const getOriginInfo = async () => ({ host: 'github.com', fullName: 'owner/app' });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const peerFetch = vi.fn(async () => {
    await gate;
    return response({ schemaVersion: 1, repositories: {} });
  });
  const local = { ...deps([]), getOriginInfo, peerFetch };
  const apps = [{ id: 'one', repoPath: '/repo/one' }];
  const pending = Promise.all([enrichAppsWithQuality(apps, local), enrichAppsWithQuality(apps, local)]);
  await vi.waitFor(() => expect(peerFetch).toHaveBeenCalledTimes(1));
  release();
  await pending;
  expect(peerFetch).toHaveBeenCalledTimes(1);
});

it('splits a batch above the repository cap', async () => {
  const getOriginInfo = async path => ({ host: 'github.com', fullName: path });
  const apps = Array.from({ length: 101 }, (_, index) => ({ id: `app-${index}`, repoPath: `/repo/${index}` }));
  const peerFetch = vi.fn(async () => response({ schemaVersion: 1, repositories: {} }));
  await enrichAppsWithQuality(apps, { ...deps([]), getOriginInfo, peerFetch });
  expect(peerFetch).toHaveBeenCalledTimes(2);
  const counts = peerFetch.mock.calls.map(call => new URL(call[0]).searchParams.get('repositories').split(',').length);
  expect(counts).toEqual([100, 1]);
});
