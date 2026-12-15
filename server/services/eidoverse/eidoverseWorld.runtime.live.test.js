// test-memo: never
import { expect, it, vi } from 'vitest';
import { mocks, rawWorld } from './eidoverseWorld.runtime.test.fixture.js';

// The optional endpoint must be a disposable pinned v4 runtime with the
// translated synthetic world and agent enrollment documented in the fixture.
it.skipIf(!process.env.PORTOS_EIDOVERSE_TEST_WS_URL)('refreshes a translated v4 world through the HTTP route', async () => {
  const { default: express } = await import('../../lib/http/index.js');
  const { request } = await import('../../lib/testHelper.js');
  const { errorMiddleware } = await import('../../lib/errorHandler.js');
  const { default: routes } = await import('../../routes/eidoverseWorldRoutes.js');
  const { getCosPresence } = await import('./eidoverseWorldConnection.js');
  const app = express();
  app.use('/api/eidoverse/world', routes);
  app.use(errorMiddleware);
  mocks.liveWsUrl = process.env.PORTOS_EIDOVERSE_TEST_WS_URL;
  mocks.liveHttpOrigin = process.env.PORTOS_EIDOVERSE_TEST_HTTP_ORIGIN;
  vi.stubEnv('EIDOVERSE_WS_URL', mocks.liveWsUrl);
  vi.stubEnv('PORTOS_EIDOVERSE_AGENT_TOKEN', process.env.PORTOS_EIDOVERSE_TEST_AGENT_TOKEN);
  await rawWorld.updateEidoverseWorldConfig({ world: 'portos-fixture', cosId: 'fixture-cos' });
  try {
    const realToken = process.env.PORTOS_EIDOVERSE_TEST_AGENT_TOKEN;
    vi.stubEnv('PORTOS_EIDOVERSE_AGENT_TOKEN', `${realToken}-invalid`);
    await expect(rawWorld.ensureEidoverseWorldPresence()).rejects.toMatchObject({ code: 'EIDOVERSE_WORLD_V4_SESSION_REFUSED' });
    if (process.env.PORTOS_EIDOVERSE_TEST_UNGRANTED_TOKEN) {
      vi.stubEnv('PORTOS_EIDOVERSE_AGENT_TOKEN', process.env.PORTOS_EIDOVERSE_TEST_UNGRANTED_TOKEN);
      await expect(rawWorld.ensureEidoverseWorldPresence()).rejects.toMatchObject({ code: 'EIDOVERSE_WORLD_GRANT_REQUIRED' });
    }
    vi.stubEnv('PORTOS_EIDOVERSE_AGENT_TOKEN', realToken);
    const first = await request(app).post('/api/eidoverse/world/project');
    expect(first.status, first.body?.error).toBe(200);
    expect(first.body).toMatchObject({ success: true, presence: { connected: true, role: 'owner' } });
    const replica = getCosPresence().connection.getReplica();
    expect(replica.entities.get('portos-design-v2-city-surface').components.get('model')).toMatch(/^store\//);
    expect(replica.entities.get('portos-design-v2-unrelated').components.get('model')).toBe('eidoverse/assets/models/fixture.glb');
    const second = await request(app).post('/api/eidoverse/world/project');
    expect(second.status, second.body?.error).toBe(200);
    expect(second.body).toMatchObject({ success: true, summary: { operationCount: 0 } });
    const { connection } = getCosPresence();
    expect(connection.getReplica().seq).toBe(replica.seq);
    await expect(connection.request('set', { id: 'example-missing', component: 'label', value: 'Example' }))
      .rejects.toMatchObject({ code: 'EIDOVERSE_WORLD_VERB_REJECTED' });
    await expect(rawWorld.sayInEidoverseWorld('Example v4 fixture greeting.')).resolves.toMatchObject({ committed: true });
    expect((await rawWorld.readEidoverseWorldChat()).messages).toContainEqual(expect.objectContaining({ text: 'Example v4 fixture greeting.' }));
  } finally {
    await rawWorld.closeEidoverseWorldConnections();
  }
  expect((await rawWorld.getEidoverseWorldStatus()).presence.connected).toBe(false);
}, 180000);
