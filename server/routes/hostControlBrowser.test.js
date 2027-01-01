import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { request } from '../lib/testHelper.js';
import { callRoute, expectAuthorizedWorkflows, expectRemoteRefusal, hostControlApp, REMOTE_ADDRESS } from '../test/helpers/hostControlTestHarness.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-browser-authority-') }));
afterAll(cleanupTempDataRoots);

// Managed browser profile authority (#12488). Navigate is gated by the default-deny
// write policy (#16018), whose principal matrix lives in services/authGate.test.js.
// This suite keeps what the gate contract cannot see: the HOST_CONTROL_GET_ROUTES
// page and download listings, and the per-request split on GET /api/browser.
const auth = vi.hoisted(() => ({ enabled: false }));
vi.mock('../services/auth.js', async (importOriginal) => ({
  ...await importOriginal(),
  isAuthEnabled: vi.fn(async () => auth.enabled),
}));
vi.mock('../services/settings.js', () => ({
  settingsEvents: new EventEmitter(),
  getSettings: vi.fn(async () => ({})),
}));

const svc = vi.hoisted(() => ({
  navigateToUrlPinned: vi.fn(async (url) => ({ id: 'tab-1', url })),
  getRecentLogs: vi.fn(async () => ({ stdout: 'browser ok', stderr: '' })),
  resolveDownload: vi.fn(async () => null),
  getHealthStatus: vi.fn(async () => ({ connected: true, processRunning: true, status: 'healthy' })),
}));
vi.mock('../services/browserService.js', () => ({ browserEvents: new EventEmitter(), ...svc }));
const browserSnapshot = {
  connected: true,
  processRunning: true,
  status: 'healthy',
  headless: false,
  process: { status: 'online', pid: 1234, memory: 2048, uptime: 1000 },
  version: { Browser: 'Chrome/example', webSocketDebuggerUrl: 'ws://example.test/devtools/browser/example' },
  config: { userDataDir: '/example/browser-profile' },
  pages: [{ id: 'p1', title: 'Inbox', url: 'https://example.com/inbox' }],
  pageCount: 1,
  downloads: { downloadDir: '/example/downloads', files: [{ name: 'secret.json' }] },
};
vi.mock('../services/browserStatus.js', () => ({
  getBrowserStatusSnapshot: vi.fn(async () => browserSnapshot),
}));
vi.mock('../lib/safeUrlFetch.js', async (importOriginal) => ({ ...(await importOriginal()), assertPublicHttpUrl: vi.fn(async () => {}) }));

const mounts = [['/api/browser', (await import('./browser.js')).default]];
const help = vi.hoisted(() => ({
  listTabHelpRequests: vi.fn(async () => []),
  requestTabHelp: vi.fn(async ({ targetId }) => ({ targetId, status: 'waiting' })),
}));
vi.mock('../services/browser/helpRequests.js', () => help);
// The gated reads: [method, path, body, effect, success status].
const listings = [
  ['get', '/api/browser/downloads/secret.json', undefined, svc.resolveDownload, 404],
  ['get', '/api/browser/logs', undefined, svc.getRecentLogs, 200],
  ['get', '/api/browser/health', undefined, svc.getHealthStatus, 200],
  ['get', '/api/browser/help-requests', undefined, help.listTabHelpRequests, 200],
];

beforeEach(() => {
  vi.clearAllMocks();
  auth.enabled = false;
});

describe('managed browser profile authority (#12488)', () => {
  it.each(listings)('refuses %s %s to a remote password-free caller before the browser is read', async (...listing) => {
    await expectRemoteRefusal(mounts, listing);
  });

  it('refuses the live health probe to an unauthenticated remote caller once a password is set (#27763)', async () => {
    auth.enabled = true;
    const app = await hostControlApp(REMOTE_ADDRESS, mounts);
    const response = await callRoute(app, ['get', '/api/browser/health']);
    expect([response.status, response.body.code]).toEqual([401, 'AUTH_REQUIRED']);
    expect(svc.getHealthStatus).not.toHaveBeenCalled();
  });

  it('still navigates and lists for a local operator and a delegated agent session', async () => {
    await expectAuthorizedWorkflows({ auth, mounts, workflows: [
      ['post', '/api/browser/navigate', { url: 'https://example.com/' }, svc.navigateToUrlPinned, 200],
      ['post', '/api/browser/help-requests', { targetId: 'TAB1', reason: 'Sign in' }, help.requestTabHelp, 200],
      ...listings,
    ] });
    expect(svc.navigateToUrlPinned).toHaveBeenLastCalledWith('https://example.com/', expect.anything());
  });

  it('forces an uncached status read only for an operator who asks', async () => {
    const { getBrowserStatusSnapshot } = await import('../services/browserStatus.js');
    for (const [address, path, fresh] of [
      ['127.0.0.1', '/api/browser', false],
      ['127.0.0.1', '/api/browser?fresh=1', true],
      [REMOTE_ADDRESS, '/api/browser?fresh=1', false],
    ]) {
      expect((await request(await hostControlApp(address, mounts)).get(path)).status).toBe(200);
      expect(getBrowserStatusSnapshot).toHaveBeenLastCalledWith({ fresh });
    }
    expect((await request(await hostControlApp('127.0.0.1', mounts)).get('/api/browser?fresh=true')).status).toBe(400);
  });

  it('keeps basic status open and returns the full snapshot only with host control', async () => {
    const remote = await request(await hostControlApp(REMOTE_ADDRESS, mounts)).get('/api/browser');
    expect(remote.status).toBe(200);
    expect(remote.body).toEqual({
      connected: true,
      processRunning: true,
      status: 'healthy',
      headless: false,
      process: { status: 'online' },
      pages: [],
      pageCount: 1,
      downloads: { files: [] },
      contentRedacted: true,
    });

    const local = await request(await hostControlApp('127.0.0.1', mounts)).get('/api/browser');
    expect(local.status).toBe(200);
    expect(local.body).toEqual(browserSnapshot);
  });
});
