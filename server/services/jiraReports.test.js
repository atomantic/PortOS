import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { errorMiddleware } from '../lib/errorHandler.js';
import express from '../lib/http/index.js';
import { closeLoopbackServer, startLoopbackServer } from '../lib/testHelper.js';
import { makePathsProxy } from '../lib/mockPathsDataRoot.js';

const TEST_DATA_ROOT = mkdtempSync(join(tmpdir(), 'jira-reports-test-'));
const REPORTS_DIR = join(TEST_DATA_ROOT, 'jira-reports');
vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: TEST_DATA_ROOT }));

const search = vi.hoisted(() => vi.fn());
const getActiveApps = vi.hoisted(() => vi.fn());
const getAppById = vi.hoisted(() => vi.fn());
vi.mock('./jira.js', () => ({
  getInstances: vi.fn(async () => ({ instances: { jira: { baseUrl: 'https://jira.example.com' } } })),
  createJiraClient: () => ({ search }),
  resolveCustomFieldIds: () => ({ storyPoints: 'customfield_1' }),
  escapeJql: (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"'),
}));
vi.mock('./apps.js', () => ({ getActiveApps, getAppById }));
vi.mock('./aiProvider.js', () => ({ callProviderAISimple: vi.fn() }));
vi.mock('./provider/providers.js', () => ({ getActiveProvider: vi.fn(async () => null), getAllProviders: vi.fn(async () => ({ providers: [] })) }));
vi.mock('./userTimezone.js', () => ({ getUserTimezone: vi.fn(async () => 'America/Los_Angeles') }));

const { generateAllReports, generateReport, getReport, listReports } = await import('./jiraReports.js');
const { default: jiraRoutes } = await import('../routes/jira.js');

const app = (id) => ({ id, name: `App ${id}`, jira: { enabled: true, instanceId: 'jira', projectKey: 'EX' } });
const storeReport = (appId, date) => {
  mkdirSync(REPORTS_DIR, { recursive: true });
  writeFileSync(join(REPORTS_DIR, `${appId}-${date}.json`), JSON.stringify({ appId, date, appName: appId, summary: {} }));
};

beforeEach(() => {
  rmSync(REPORTS_DIR, { recursive: true, force: true });
  vi.useRealTimers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  search.mockReset().mockResolvedValue({ data: { issues: [] } });
});
afterAll(() => rmSync(TEST_DATA_ROOT, { recursive: true, force: true }));

describe('scheduled Jira report receipt', () => {
  const appId = 'example-app';
  const script = fileURLToPath(new URL('../../scripts/jira-status-report.js', import.meta.url));
  const run = promisify(execFile);

  async function requestReceipt(router) {
    const api = express();
    api.use(express.json());
    api.use('/api/jira', router);
    api.use(errorMiddleware);
    const server = await startLoopbackServer(api);
    try {
      const origin = `http://127.0.0.1:${server.address().port}`;
      const { stdout } = await run(process.execPath, [script, origin, appId], {
        env: { ...process.env, PORTOS_API_TOKEN: 'example-token' },
      });
      return JSON.parse(stdout);
    } finally {
      await closeLoopbackServer(server);
    }
  }

  it('accepts the current POST receipt and matches it to the saved report', async () => {
    getAppById.mockResolvedValueOnce(app(appId));
    const receipt = await requestReceipt(jiraRoutes);
    const [saved] = await listReports(appId);
    expect(getAppById).toHaveBeenCalledWith(appId);
    expect(receipt).toEqual({ appId, generatedAt: saved.generatedAt });
    await expect(getReport(appId, saved.date)).resolves.toMatchObject(receipt);
  });

  it('surfaces the report route error when generation is refused', async () => {
    getAppById.mockResolvedValueOnce(null);
    await expect(requestReceipt(jiraRoutes)).rejects.toMatchObject({
      code: 1, stdout: '', stderr: expect.stringMatching(/HTTP 404.*App not found/),
    });
  });

  it.each([
    ['status only', 204, () => '', 'valid JSON'],
    ['malformed JSON', 200, () => '{', 'valid JSON'],
    ['wrong target', 200, () => ({ appId: 'other-app', generatedAt: new Date().toISOString() }), 'appId did not match'],
    ['stale timestamp', 200, () => ({ appId, generatedAt: '2020-01-01T00:00:00.000Z' }), 'outside this request'],
    ['invalid timestamp', 200, () => ({ appId, generatedAt: 'yesterday' }), 'generatedAt was invalid'],
  ])('rejects a %s receipt', async (_kind, status, response, message) => {
    const router = express.Router();
    const post = vi.fn((req, res) => {
      expect(req.body).toEqual({ appId });
      expect(req.get('Authorization')).toBe('Bearer example-token');
      res.status(status).send(response());
    });
    router.post('/reports/generate', post);
    const get = vi.fn((_req, res) => res.sendStatus(500));
    router.get('/reports', get);
    await expect(requestReceipt(router)).rejects.toMatchObject({
      code: 1, stdout: '', stderr: expect.stringContaining(message),
    });
    expect(post).toHaveBeenCalledTimes(1);
    expect(get).not.toHaveBeenCalled();
  });
});

describe('report dates', () => {
  it('files an evening report under the user\'s local day, not the next UTC day', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-03-18T01:30:00Z') });
    const report = await generateReport('one', app('one'));
    expect(report.date).toBe('2026-03-17');
    expect((await listReports('one'))[0].date).toBe('2026-03-17');
  });
});

describe('generateReport', () => {
  it('answers 404 JIRA_INSTANCE_NOT_FOUND for a deleted instance', async () => {
    const orphan = { ...app('one'), jira: { enabled: true, instanceId: 'gone', projectKey: 'EX' } };
    await expect(generateReport('one', orphan)).rejects.toMatchObject({ status: 404, code: 'JIRA_INSTANCE_NOT_FOUND' });
  });
});

describe('completed-work query', () => {
  const closed = { key: 'AB2-12', fields: { summary: 'Sample work', status: { name: 'Closed', statusCategory: { name: 'Done' } } } };
  const completedJql = () => search.mock.calls.map(([p]) => p.jql).filter(jql => jql.includes('statusCategory = Done'));
  const serve = (handler) => search.mockImplementation(async ({ jql }) =>
    jql.includes('openSprints()') ? { data: { issues: [] } } : handler(jql));

  it('lists work finished under any Done-category status and escapes the project key', async () => {
    serve(async () => ({ data: { issues: [closed] } }));
    const report = await generateReport('one', { ...app('one'), jira: { enabled: true, instanceId: 'jira', projectKey: 'E"X' } });

    expect(report.tickets.recentlyCompleted.map(t => t.key)).toEqual(['AB2-12']);
    expect(completedJql()).toEqual([expect.stringContaining('project = "E\\"X" AND assignee = currentUser() AND statusCategory = Done AND statusCategoryChangedDate >= -7d')]);
    expect(search.mock.calls.every(([p]) => p.jql.includes('project = "E\\"X"'))).toBe(true);
  });

  it('falls back to resolutiondate when the server rejects statusCategoryChangedDate', async () => {
    serve(async (jql) => {
      if (jql.includes('statusCategoryChangedDate')) throw Object.assign(new Error('HTTP 400'), { status: 400 });
      return { data: { issues: [closed] } };
    });
    const report = await generateReport('one', app('one'));

    expect(report.summary.recentlyCompletedCount).toBe(1);
    expect(completedJql()[1]).toContain('statusCategory = Done AND resolutiondate >= -7d');
  });

  it('does not fall back on a server failure', async () => {
    serve(async () => { throw Object.assign(new Error('HTTP 503'), { status: 503 }); });
    await expect(generateReport('one', app('one'))).rejects.toThrow('HTTP 503');
    expect(completedJql()).toHaveLength(1);
  });
});

describe('generateAllReports', () => {
  it('keeps the reports that worked and logs the app that failed', async () => {
    getActiveApps.mockResolvedValue([app('one'), app('two')]);
    search.mockRejectedValueOnce(new Error('JIRA 503'));
    const { reports, skipped } = await generateAllReports();
    expect(reports.map(r => r.appId)).toEqual(['two']);
    expect(skipped).toEqual([{ appId: 'one', appName: 'App one', reason: 'JIRA 503' }]);
    expect(console.error).toHaveBeenCalledWith('❌ JIRA status report failed for App one: JIRA 503');
  });

  it('names an app whose instance was deleted without logging it as an error', async () => {
    getActiveApps.mockResolvedValue([app('one'), { ...app('two'), jira: { enabled: true, instanceId: 'gone', projectKey: 'EX' } }]);
    const { reports, skipped } = await generateAllReports();
    expect(reports.map(r => r.appId)).toEqual(['one']);
    expect(skipped).toEqual([expect.objectContaining({ appId: 'two', reason: expect.stringContaining('gone') })]);
    expect(console.error).not.toHaveBeenCalled();
  });

  it('reports the failure when no app succeeded instead of returning an empty success', async () => {
    getActiveApps.mockResolvedValue([app('one')]);
    search.mockRejectedValue(new Error('JIRA 503'));
    await expect(generateAllReports()).rejects.toMatchObject({ status: 502, message: expect.stringContaining('JIRA 503') });
  });
});

describe('generateAllReports with only deleted instances', () => {
  it('answers 404 JIRA_INSTANCE_NOT_FOUND without logging an error', async () => {
    getActiveApps.mockResolvedValue([{ ...app('one'), jira: { enabled: true, instanceId: 'gone', projectKey: 'EX' } }]);
    await expect(generateAllReports()).rejects.toMatchObject({
      status: 404, code: 'JIRA_INSTANCE_NOT_FOUND', message: expect.stringContaining('App one')
    });
    expect(console.error).not.toHaveBeenCalled();
  });
});

describe('stored reports', () => {
  it('does not match another app whose id extends the requested one', async () => {
    storeReport('site', '2026-03-01');
    storeReport('site-admin', '2026-03-09');
    expect((await listReports('site')).map(r => r.appId)).toEqual(['site']);
    expect((await listReports('site'))[0]).toMatchObject({ appId: 'site', date: '2026-03-01' });
    expect((await listReports()).map(r => r.appId)).toEqual(['site-admin', 'site']);
  });
});
