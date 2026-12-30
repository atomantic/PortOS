import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';

const mocks = vi.hoisted(() => ({
  getPages: vi.fn(),
  evaluateOnPage: vi.fn(),
}));

vi.mock('./messagePlaywrightSync.js', () => ({
  getPages: mocks.getPages,
  evaluateOnPage: mocks.evaluateOnPage,
}));

vi.mock('../lib/fetchWithTimeout.js', () => ({
  fetchWithTimeout: vi.fn(),
}));

import { fetchWithTimeout } from '../lib/fetchWithTimeout.js';
import { mockJsonResponse } from '../lib/testHelper.js';
import { clearTokenCache, getToken, getTokenStatus, testApi } from './messageTokenExtractor.js';

function makeJwt(aud = 'https://outlook.office.com', expSeconds = Math.floor(Date.now() / 1000) + 3600) {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ exp: expSeconds, aud })).toString('base64url');
  return `${header}.${payload}.sig`;
}

const bearer = (token, url = 'https://outlook.office.com/api/v2.0/me') => ({ url, headers: { Authorization: `Bearer ${token}` } });

// `delivered` resolves once the client has read every emitted request: it answers the ping after them.
async function startMockCdpWs(requestsToEmit) {
  let markDelivered;
  const delivered = new Promise((resolve) => { markDelivered = resolve; });
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => wss.once('listening', resolve));
  const { port } = wss.address();
  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.method === 'Network.enable') {
        for (const req of requestsToEmit) {
          ws.send(JSON.stringify({ method: 'Network.requestWillBeSent', params: { request: req } }));
        }
        ws.once('pong', markDelivered);
        ws.ping();
      }
    });
  });
  return {
    delivered,
    url: `ws://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => wss.close(resolve)),
  };
}

describe('messageTokenExtractor strict HTTPS origin matching', () => {
  const openServers = [];

  beforeEach(() => {
    vi.clearAllMocks();
    clearTokenCache();
    mocks.evaluateOnPage.mockResolvedValue(true);
  });

  afterEach(async () => {
    vi.useRealTimers();
    while (openServers.length > 0) {
      await openServers.pop().close();
    }
  });

  it('rejects spoofed Outlook tabs and ignores Bearer tokens sent to non-allowlisted origins', async () => {
    const spoofToken = makeJwt();
    const legitToken = makeJwt();
    const server = await startMockCdpWs([
      { url: 'https://attacker.test/?q=outlook.office.com', headers: { Authorization: `Bearer ${spoofToken}` } },
      { url: 'https://outlook.office.com.attacker.test/api/v2/me', headers: { Authorization: `Bearer ${spoofToken}` } },
      { url: 'http://substrate.office.com/api/v2/me', headers: { Authorization: `Bearer ${spoofToken}` } },
      { url: 'https://outlook.office.com:8443/api/v2/me', headers: { Authorization: `Bearer ${spoofToken}` } },
      { url: 'https://substrate.office.com/api/v2/me', headers: { Authorization: `Bearer ${legitToken}` } },
    ]);
    openServers.push(server);

    const legitPage = { url: 'https://outlook.office.com/mail/inbox', webSocketDebuggerUrl: server.url };
    mocks.getPages.mockResolvedValue([
      { url: 'https://outlook.office.com.attacker.test/mail/', webSocketDebuggerUrl: 'ws://127.0.0.1:1' },
      { url: 'https://attacker.test/outlook.office.com', webSocketDebuggerUrl: 'ws://127.0.0.1:2' },
      { url: 'http://outlook.office.com/mail/', webSocketDebuggerUrl: 'ws://127.0.0.1:3' },
      { url: 'javascript://outlook.office.com/%0aalert(1)', webSocketDebuggerUrl: 'ws://127.0.0.1:4' },
      legitPage,
    ]);

    const result = await getToken('outlook');
    expect(result).toMatchObject({ token: legitToken, fresh: true, provider: 'outlook' });
    expect(mocks.evaluateOnPage).toHaveBeenCalledWith(legitPage, expect.any(String), expect.any(Object));
  });

  it('returns no-tab when only spoofed Outlook or Teams tabs are open', async () => {
    mocks.getPages.mockResolvedValue([
      { url: 'https://outlook.office.com.attacker.test/', webSocketDebuggerUrl: 'ws://127.0.0.1:1' },
      { url: 'https://attacker.test/?q=teams.microsoft.com', webSocketDebuggerUrl: 'ws://127.0.0.1:2' },
      { url: 'http://teams.microsoft.com/v2/', webSocketDebuggerUrl: 'ws://127.0.0.1:3' },
    ]);

    expect(await getToken('outlook')).toMatchObject({ error: 'no-tab', provider: 'outlook' });
    expect(await getToken('teams')).toMatchObject({ error: 'no-tab', provider: 'teams' });
    expect(mocks.evaluateOnPage).not.toHaveBeenCalled();
  });

  it.each([
    ['outlook', 'https://outlook.cloud.microsoft/mail/'],
    ['outlook', 'https://outlook.office365.com/mail/'],
    ['teams', 'https://teams.cloud.microsoft/'],
  ])('finds a redirected %s tab at %s', async (provider, url) => {
    const token = makeJwt();
    const server = await startMockCdpWs([bearer(token, 'https://outlook.cloud.microsoft/owa/service.svc')]);
    openServers.push(server);
    const page = { type: 'page', url, webSocketDebuggerUrl: server.url };
    mocks.getPages.mockResolvedValue([page]);
    mocks.evaluateOnPage.mockResolvedValue(provider === 'teams' ? token : true);

    expect(await getToken(provider)).toMatchObject({ token, fresh: true, provider });
    expect(mocks.evaluateOnPage.mock.calls[0][0]).toBe(page);
  });

  it('refuses lookalike and http: cloud.microsoft tabs', async () => {
    mocks.getPages.mockResolvedValue([
      'https://outlook.cloud.microsoft.attacker.test/mail/',
      'https://attacker.test/teams.cloud.microsoft',
      'https://evil-outlook.cloud.microsoft/mail/',
      'http://outlook.cloud.microsoft/mail/',
      'http://teams.cloud.microsoft/',
    ].map((url) => ({ url, webSocketDebuggerUrl: 'ws://127.0.0.1:1' })));

    expect(await getToken('outlook')).toMatchObject({ error: 'no-tab' });
    expect(await getToken('teams')).toMatchObject({ error: 'no-tab' });
  });

  it('reads a work tab ahead of personal-account and unattachable tabs', async () => {
    const workPage = { url: 'https://teams.cloud.microsoft/', webSocketDebuggerUrl: 'ws://127.0.0.1:1' };
    mocks.getPages.mockResolvedValue([
      { url: 'https://teams.microsoft.com/v2/' },
      { url: 'https://teams.live.com/v2/', webSocketDebuggerUrl: 'ws://127.0.0.1:2' },
      workPage,
    ]);
    mocks.evaluateOnPage.mockResolvedValue(makeJwt());

    await getToken('teams');
    expect(mocks.evaluateOnPage).toHaveBeenCalledWith(workPage, expect.any(String));
  });

  it.each([
    'https://outlook.office.com/',
    'https://outlook.office365.com',
    'https://outlook.office365.com/',
    ['https://substrate.office.com', 'https://outlook.office.com'],
  ])('skips other audiences and takes a later token for %j on the same socket', async (aud) => {
    const wanted = makeJwt(aud);
    const server = await startMockCdpWs([
      ...[
        'https://substrate.office.com',
        'https://outlook.office.com.attacker.test',
        'https://outlook.office.com/api',
        ['https://graph.microsoft.com'],
        undefined,
      ].map((other) => bearer(makeJwt(other ?? null), 'https://substrate.office.com/search')),
      bearer('not-a-jwt'),
      bearer(wanted),
    ]);
    openServers.push(server);
    mocks.getPages.mockResolvedValue([{ url: 'https://outlook.cloud.microsoft/mail/', webSocketDebuggerUrl: server.url }]);

    expect(await getToken('outlook')).toMatchObject({ token: wanted, fresh: true });
  });

  it('returns no-token and caches nothing when only other audiences appear', async () => {
    const server = await startMockCdpWs([bearer(makeJwt('https://substrate.office.com')), bearer('not-a-jwt')]);
    openServers.push(server);
    mocks.getPages.mockResolvedValue([{ url: 'https://outlook.live.com/mail/', webSocketDebuggerUrl: server.url }]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    const pending = getToken('outlook');
    await server.delivered;
    await vi.advanceTimersByTimeAsync(20000);

    expect(await pending).toMatchObject({ error: 'no-token', provider: 'outlook' });
    expect(getTokenStatus('outlook')).toEqual({ provider: 'outlook', cached: false });
  });

  it('attaches only to the legitimate HTTPS Teams tab for localStorage token extraction', async () => {
    const teamsToken = makeJwt();
    const legitTeamsPage = { url: 'https://teams.microsoft.com/v2/', webSocketDebuggerUrl: 'ws://127.0.0.1:9999' };
    mocks.getPages.mockResolvedValue([
      { url: 'https://teams.microsoft.com.attacker.test/v2/', webSocketDebuggerUrl: 'ws://127.0.0.1:1' },
      { url: 'https://attacker.test/teams.microsoft.com', webSocketDebuggerUrl: 'ws://127.0.0.1:2' },
      legitTeamsPage,
    ]);
    mocks.evaluateOnPage.mockResolvedValue(teamsToken);

    const result = await getToken('teams');
    expect(result).toMatchObject({ token: teamsToken, fresh: true, provider: 'teams' });
    expect(mocks.evaluateOnPage).toHaveBeenCalledWith(legitTeamsPage, expect.any(String));
  });
});

describe('messageTokenExtractor testApi redirect guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('passes redirect: error when testing Outlook and Teams bearer tokens', async () => {
    fetchWithTimeout.mockResolvedValue(mockJsonResponse({ value: [] }));

    await testApi('outlook', 'outlook-token', 3);
    await testApi('teams', 'teams-token');

    expect(fetchWithTimeout).toHaveBeenCalledTimes(2);
    expect(fetchWithTimeout).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('https://outlook.office.com/api/v2.0/me/mailfolders/inbox/messages'),
      expect.objectContaining({
        headers: { Authorization: 'Bearer outlook-token' },
        redirect: 'error',
      }),
      expect.any(Number)
    );
    expect(fetchWithTimeout).toHaveBeenNthCalledWith(
      2,
      'https://graph.microsoft.com/v1.0/me?$select=displayName,mail,userPrincipalName',
      expect.objectContaining({
        headers: { Authorization: 'Bearer teams-token' },
        redirect: 'error',
      }),
      expect.any(Number)
    );
  });
});
