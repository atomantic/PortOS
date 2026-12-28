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
import { clearTokenCache, getToken, testApi } from './messageTokenExtractor.js';

function makeJwt(expSeconds = Math.floor(Date.now() / 1000) + 3600) {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ exp: expSeconds, aud: 'https://outlook.office.com' })).toString('base64url');
  return `${header}.${payload}.sig`;
}

async function startMockCdpWs(requestsToEmit) {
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
      }
    });
  });
  return {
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
