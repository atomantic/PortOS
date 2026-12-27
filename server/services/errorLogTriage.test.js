import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runErrorLogTriage } from './errorLogTriage.js';
import { fingerprintEntry } from '../lib/errorLogFingerprint.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { PATHS } from '../lib/paths.js';

const registryRoot = () => lazyTempDataRoot('portos-error-triage-registry-');
vi.mock('../lib/fileUtils.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: registryRoot,
  overrides: { dataPath: (...parts) => join(registryRoot(), ...parts) },
}));
afterAll(cleanupTempDataRoots);

const FAULT = '❌ Media queue flush timed out while draining pending renders';
const line = (iso, text = FAULT) => `${iso}: ${text}\n`;

function fakeTracker(issues = []) {
  const comments = [];
  const created = [];
  let next = 9000;
  return {
    comments,
    created,
    searches: 0,
    phrases: [],
    async searchIssues(phrase) {
      this.searches += 1;
      this.phrases.push(phrase);
      return issues.map(({ number, state, closedAt }) => ({ number, state, closedAt }));
    },
    async viewIssue(number) {
      const issue = issues.find((i) => i.number === number) || created.find((i) => i.number === number);
      return { number, state: issue.state, closedAt: issue.closedAt || null };
    },
    async commentIssue(number, body) { comments.push({ number, body }); },
    async createIssue(issue) {
      const number = next++;
      created.push({ ...issue, number, state: 'OPEN' });
      return number;
    },
  };
}

describe('runErrorLogTriage', () => {
  let dir;
  let logDir;
  let logFile;
  let stateFile;
  let clock;
  const now = () => new Date(clock);
  const run = (overrides = {}) => runErrorLogTriage({ logDir, stateFile, now, redactionTerms: [], ...overrides });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'error-log-triage-'));
    logDir = join(dir, 'logs');
    logFile = join(logDir, 'portos-server-error.log');
    stateFile = join(dir, 'state.json');
    clock = '2026-10-21T12:00:00.000Z';
    await mkdir(logDir);
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it('re-running over the same log adds no duplicate comment, issue or investigation', async () => {
    await writeFile(logFile, line('2026-10-21T11:00:00.000Z') + line('2026-10-21T11:01:00.000Z') + line('2026-10-21T11:02:00.000Z'));
    // Another app's log in the same PM2 home is not PortOS's to triage.
    await writeFile(join(logDir, 'other-app-error.log'), line('2026-10-21T11:00:00.000Z', '❌ not ours at all, really not ours'));
    const tracker = fakeTracker();
    const fileInvestigation = vi.fn(async () => 'task-1');

    const first = await run({ tracker, fileInvestigation });
    expect(first).toMatchObject({ entries: 3, fingerprints: 1, investigations: 1 });
    expect(fileInvestigation).toHaveBeenCalledOnce();
    expect(fileInvestigation.mock.calls[0][0].description).toContain('Media queue flush timed out');

    clock = '2026-10-23T12:00:00.000Z';
    const second = await run({ tracker, fileInvestigation });
    expect(second).toMatchObject({ entries: 0, investigations: 0 });
    expect(fileInvestigation).toHaveBeenCalledOnce();
    expect(tracker.comments).toEqual([]);
    expect(tracker.created).toEqual([]);
  });

  it('reads only PortOS\'s own processes, and only the last 7 days on first sight', async () => {
    const recent = (text) => line('2026-10-20T11:00:00.000Z', text);
    for (const name of ['portos-cos', 'portos-autofixer', 'portos-browser']) {
      await writeFile(join(logDir, `${name}-error.log`), recent(`❌ Example fault in the ${name} worker loop`));
    }
    for (const name of ['portos-llama-server', 'portos-retired-example-app']) {
      await writeFile(join(logDir, `${name}-error.log`), recent('❌ Example runtime progress written to stderr'));
    }
    await writeFile(logFile, line('2026-10-01T11:00:00.000Z', '❌ Example fault that stopped weeks ago')
      + '❌ Example line that carries no time\n' + recent('❌ Example fault from yesterday'));

    expect(await run({ tracker: null })).toMatchObject({ entries: 4, fingerprints: 4 });

    // Later runs trust the cursor, so an untimed line counts.
    await appendFile(logFile, '❌ Example line that carries no time\n');
    expect(await run({ tracker: null })).toMatchObject({ entries: 1 });
  });

  it('a fingerprint matching an open issue gets at most one evidence comment per day', async () => {
    const tracker = fakeTracker([{ number: 41, state: 'OPEN' }]);
    const fileInvestigation = vi.fn();
    await writeFile(logFile, line('2026-10-21T11:00:00.000Z'));
    await run({ tracker, fileInvestigation, params: { triageMinOccurrences: 1 } });
    clock = '2026-10-21T18:00:00.000Z';
    await appendFile(logFile, line('2026-10-21T17:00:00.000Z'));
    await run({ tracker, fileInvestigation });
    expect(tracker.comments.map((c) => c.number)).toEqual([41]);

    clock = '2026-10-22T19:00:00.000Z';
    await appendFile(logFile, line('2026-10-22T18:00:00.000Z'));
    await run({ tracker, fileInvestigation });
    expect(tracker.comments.map((c) => c.number)).toEqual([41, 41]);
    expect(tracker.searches).toBe(1);
    // A mapped fault never spends an investigation agent.
    expect(fileInvestigation).not.toHaveBeenCalled();
  });

  it('a recurrence after close files exactly one regression issue', async () => {
    const tracker = fakeTracker([{ number: 7, state: 'CLOSED', closedAt: '2026-10-20T00:00:00.000Z' }]);
    await writeFile(logFile, line('2026-10-21T11:00:00.000Z'));
    const first = await run({ tracker });
    expect(first.regressions).toBe(1);
    expect(tracker.created).toHaveLength(1);
    expect(tracker.created[0]).toMatchObject({ labels: ['bug', 'model:medium', 'effort:high'] });
    expect(tracker.created[0].body).toContain('Refs #7');

    clock = '2026-10-23T12:00:00.000Z';
    await appendFile(logFile, line('2026-10-23T11:00:00.000Z'));
    const second = await run({ tracker });
    expect(second.regressions).toBe(0);
    expect(tracker.created).toHaveLength(1);
    // Later evidence lands on the regression issue, not the closed one.
    expect(tracker.comments.map((c) => c.number)).toEqual([tracker.created[0].number]);
  });

  it('lines logged before the close are not a regression', async () => {
    const tracker = fakeTracker([{ number: 7, state: 'CLOSED', closedAt: '2026-10-21T00:00:00.000Z' }]);
    await writeFile(logFile, line('2026-10-20T11:00:00.000Z'));
    const summary = await run({ tracker });
    expect(summary.regressions).toBe(0);
    expect(tracker.created).toEqual([]);
  });

  it('caps investigations per run and waits for the occurrence threshold', async () => {
    const faults = ['❌ Alpha subsystem exploded during warmup', '❌ Beta subsystem exploded during warmup', '❌ Gamma subsystem exploded during warmup'];
    await writeFile(logFile, faults.flatMap((f) => [line('2026-10-21T11:00:00.000Z', f), line('2026-10-21T11:00:01.000Z', f)]).join(''));
    const fileInvestigation = vi.fn(async ({ fingerprint }) => `task-${fingerprint}`);
    const tracker = fakeTracker();

    const below = await run({ tracker, fileInvestigation, params: { triageMinOccurrences: 3, triageMaxInvestigations: 2 } });
    expect(below.investigations).toBe(0);

    clock = '2026-10-21T13:00:00.000Z';
    await appendFile(logFile, faults.map((f) => line('2026-10-21T12:30:00.000Z', f)).join(''));
    const above = await run({ tracker, fileInvestigation, params: { triageMinOccurrences: 3, triageMaxInvestigations: 2 } });
    expect(above.investigations).toBe(2);
    expect(fileInvestigation).toHaveBeenCalledTimes(2);
  });

  it('defers an unmapped fault while the tracker is unreachable instead of investigating blind', async () => {
    await writeFile(logFile, line('2026-10-21T11:00:00.000Z'));
    const fileInvestigation = vi.fn();
    const summary = await run({ tracker: null, fileInvestigation, params: { triageMinOccurrences: 1 } });
    expect(summary.deferred).toBe(1);
    expect(fileInvestigation).not.toHaveBeenCalled();
  });

  it('restarts the cursor when the log is truncated, and never consumes a partial line', async () => {
    const tracker = fakeTracker([{ number: 3, state: 'OPEN' }]);
    await writeFile(logFile, line('2026-10-21T11:00:00.000Z') + '2026-10-21T11:00:01.000Z: ❌ half-writ');
    expect((await run({ tracker })).entries).toBe(1);

    await writeFile(logFile, line('2026-10-21T11:05:00.000Z'));
    clock = '2026-10-21T12:10:00.000Z';
    expect((await run({ tracker })).entries).toBe(1);
    const state = JSON.parse(await readFile(stateFile, 'utf8'));
    expect(state.cursors['portos-server-error.log'].offset).toBe(Buffer.byteLength(line('2026-10-21T11:05:00.000Z')));
  });

  it('keeps private values out of everything it sends to the tracker', async () => {
    const tracker = fakeTracker([{ number: 5, state: 'OPEN' }]);
    await writeFile(logFile, line('2026-10-21T11:00:00.000Z', '❌ Nightly backup upload failed on studio-mac for /Users/alice/Library/x.db via 192.0.2.10'));
    await run({ tracker, redactionTerms: ['studio-mac'] });
    const sent = tracker.comments.map((c) => c.body).join('\n');
    expect(sent).toContain('Nightly backup upload failed on <redacted>');
    for (const leaked of ['studio-mac', 'alice', '192.0.2.10']) expect(sent).not.toContain(leaked);
  });

  it('redacts unsorted overlapping install terms across multi-line entries', async () => {
    const tracker = fakeTracker([{ number: 8, state: 'OPEN' }]);
    await writeFile(logFile, [
      line('2026-10-21T11:00:00.000Z', '❌ Render pipeline stalled on studio render worker for studio'),
      '2026-10-21T11:00:00.001Z:     at flushJob (/srv/app/render.js:42:5)\n',
      '2026-10-21T11:00:00.002Z:     Caused by Deployment Hollow Harbor project disconnect on studio.internal\n',
    ].join(''));
    await run({
      tracker,
      redactionTerms: ['studio', 'studio render', 'studio.internal', 'Deployment Hollow', 'Hollow Harbor project', 'xy'],
    });
    const state = JSON.parse(await readFile(stateFile, 'utf8'));
    const [record] = Object.values(state.fingerprints);
    expect(record.template).toBe('❌ Render pipeline stalled on <redacted> worker for <redacted>');
    expect(record.excerpt).toBe([
      '❌ Render pipeline stalled on <redacted> worker for <redacted>',
      '    at flushJob (/srv/app/render.js:42:5)',
      '    Caused by Deployment <redacted> disconnect on <redacted>',
    ].join('\n'));
    const sent = tracker.comments.map((c) => c.body).join('\n');
    for (const leaked of ['studio render', 'studio.internal', 'studio', 'harbor project']) {
      expect(sent.toLowerCase()).not.toContain(leaked);
    }
  });

  it.each([
    ['Kelvin sign before ASCII', ['\u212Aelvin Project', 'Kelvin Project', 'München Registry']],
    ['ASCII before Kelvin sign', ['Kelvin Project', '\u212Aelvin Project', 'München Registry']],
  ])('redacts both Kelvin sign and ASCII Kelvin terms (%s)', async (_label, redactionTerms) => {
    const tracker = fakeTracker([{ number: 9, state: 'OPEN' }]);
    await writeFile(logFile, [
      line('2026-10-21T11:00:00.000Z', '❌ Sync failed for \u212Aelvin Project and Kelvin Project on München Registry'),
      '2026-10-21T11:00:00.001Z:     Caused by Kelvin Project / \u212Aelvin Project mismatch\n',
    ].join(''));
    await run({ tracker, redactionTerms });
    const state = JSON.parse(await readFile(stateFile, 'utf8'));
    const [record] = Object.values(state.fingerprints);
    expect(record.template).toBe('❌ Sync failed for <redacted> and <redacted> on <redacted>');
    expect(record.excerpt).toBe([
      '❌ Sync failed for <redacted> and <redacted> on <redacted>',
      '    Caused by <redacted> / <redacted> mismatch',
    ].join('\n'));
    const sent = tracker.comments.map((c) => c.body).join('\n');
    for (const leaked of ['\u212Aelvin Project', 'Kelvin Project', 'München Registry']) {
      expect(sent).not.toContain(leaked);
    }
  });

  describe('using the install registries', () => {
    const privateTerms = [
      'ExampleStudio', 'ExamplePeer', 'example-peer.internal', 'example-relay.internal',
      'ExampleStudio Render', 'ExampleNightly', 'ExampleDrops', 'ExampleTickets',
    ];
    const searchText = 'Repeated background synchronization failed before retry on';
    const fault = `${searchText} ExampleStudio with examplepeer at https://example-peer.internal via example-relay.internal for ExampleStudio Render during ExampleNightly in ExampleDrops and ExampleTickets on ExampleCheckout and QA`;
    const timestamp = '2026-10-21T11:00:00.000Z';
    const readState = async () => JSON.parse(await readFile(stateFile, 'utf8'));
    const runWithRegistries = (overrides) => run({
      redactionTerms: undefined, params: { triageMinOccurrences: 1 }, ...overrides,
    });

    beforeEach(async () => {
      const writeRegistry = (name, value) => writeFile(join(registryRoot(), name), JSON.stringify(value));
      await Promise.all(['cos', 'sharing'].map(path => mkdir(join(registryRoot(), path), { recursive: true })));
      await Promise.all([
        writeRegistry('instances.json', {
          self: { name: 'ExampleStudio' },
          peers: [{ name: 'ExamplePeer', host: 'example-peer.internal', address: 'example-relay.internal' }],
        }),
        writeRegistry('apps.json', { apps: {
          'portos-default': { name: 'ExampleCheckout', repoPath: PATHS.root },
          render: { name: 'ExampleStudio Render', repoPath: join(registryRoot(), 'example-render'), archived: true },
          qa: { name: 'QA', repoPath: join(registryRoot(), 'example-qa') },
        } }),
        writeRegistry('cos/autonomous-jobs.json', { jobs: [{ id: 'example-job', name: 'ExampleNightly' }] }),
        writeRegistry('sharing/buckets.json', { buckets: [{ id: 'example-bucket', name: 'ExampleDrops', path: registryRoot() }] }),
        writeRegistry('jira.json', { instances: { example: { name: 'ExampleTickets' } } }),
      ]);
    });

    it.each([
      { issues: [{ number: 5, state: 'OPEN' }], delivery: 'comments' },
      { issues: [{ number: 7, state: 'CLOSED', closedAt: '2026-10-20T00:00:00.000Z' }], delivery: 'regressions' },
      { issues: [], delivery: 'investigations' },
    ])('redacts registry values from $delivery and tracker searches', async ({ issues, delivery }) => {
      await writeFile(logFile, line(timestamp, fault) + '    Caused by an ExampleNightly fault\n');
      const tracker = fakeTracker(issues);
      const fileInvestigation = vi.fn(async () => 'task-1');
      expect(await runWithRegistries({ tracker, fileInvestigation })).toMatchObject({ [delivery]: 1 });

      const [record] = Object.values((await readState()).fingerprints);
      const expected = `${searchText} <redacted> with <redacted> at https://<redacted> via <redacted> for <redacted> during <redacted> in <redacted> and <redacted> on ExampleCheckout and QA`;
      expect(record.template).toBe(expected);
      expect(record.excerpt).toBe(`${expected}\n    Caused by an <redacted> fault`);
      expect(tracker.phrases).toEqual([searchText]);
      const published = JSON.stringify([tracker.phrases, tracker.comments, tracker.created, fileInvestigation.mock.calls]);
      for (const term of privateTerms) expect(published.toLowerCase()).not.toContain(term.toLowerCase());
    });

    it.each(['instances.json', 'apps.json', 'cos/autonomous-jobs.json', 'sharing/buckets.json', 'jira.json'])(
      'keeps the cursor and outbound actions untouched when %s is unreadable',
      async (registry) => {
        const tracker = fakeTracker();
        const fileInvestigation = vi.fn(async () => 'task-1');
        await writeFile(logFile, line(timestamp));
        await runWithRegistries({ tracker: null, fileInvestigation });
        const before = await readFile(stateFile, 'utf8');
        await appendFile(logFile, line(timestamp, fault));
        await writeFile(join(registryRoot(), registry), '{');

        await expect(runWithRegistries({ tracker, fileInvestigation })).rejects.toThrow();
        expect(await readFile(stateFile, 'utf8')).toBe(before);
        expect(tracker.phrases).toEqual([]);
        expect(tracker.comments).toEqual([]);
        expect(tracker.created).toEqual([]);
        expect(fileInvestigation).not.toHaveBeenCalled();
      },
    );

    it('preserves the fingerprint of ordinary lines and replaces previously stored text', async () => {
      const ordinary = fingerprintEntry({ head: FAULT });
      const tracker = fakeTracker();
      const fileInvestigation = vi.fn(async () => 'task-1');
      await writeFile(stateFile, JSON.stringify({
        fingerprints: { [ordinary.fingerprint]: { template: privateTerms[0], excerpt: privateTerms[0], count: 1 } },
      }));
      await writeFile(logFile, line(timestamp));

      expect(await runWithRegistries({ tracker, fileInvestigation })).toMatchObject({ investigations: 1 });
      expect((await readState()).fingerprints).toMatchObject({
        [ordinary.fingerprint]: { template: ordinary.template, excerpt: ordinary.excerpt, count: 2 },
      });
      expect(tracker.phrases).toEqual(['Media queue flush timed out while draining pending renders']);
      expect(fileInvestigation.mock.calls[0][0].description).not.toContain(privateTerms[0]);
    });
  });
});
