import { afterAll, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { expectHostDetailsHidden } from '../test/helpers/hostControlTestHarness.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

// Real tools registry (one JSON file per tool) over a temp data root.
vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-tools-routes-') }));
afterAll(cleanupTempDataRoots);

const { default: toolsRoutes } = await import('./tools.js');

const app = express();
app.use(express.json());
app.use('/api/tools', toolsRoutes);
app.use(errorMiddleware);

const api = (method, path = '', body) => request(app)[method](`/api/tools${path}`).send(body);
const read = async (id) => (await api('get')).body.find((t) => t.id === id);

describe('tools routes', () => {
  it('registers a tool that reads back in the list, then updates and disables it', async () => {
    const created = await api('post', '', { id: 'sd-api', name: 'Stable Diffusion', category: 'image-generation', description: 'SD API tool', promptHints: 'use for pictures' });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ id: 'sd-api', enabled: true });

    expect(await read('sd-api')).toMatchObject({ name: 'Stable Diffusion', category: 'image-generation' });
    expect((await api('get')).body.map((t) => t.id)).toContain('sd-api');

    const updated = await api('put', '/sd-api', { name: 'Updated SD', enabled: false });
    expect(updated.status).toBe(200);
    expect(await read('sd-api')).toMatchObject({ id: 'sd-api', name: 'Updated SD', category: 'image-generation', enabled: false });
  });

  it('gives the config of a tool to an operator only', async () => {
    await api('post', '', { id: 'example-tool', name: 'Example', category: 'test', config: { path: '/example/HOST-tool' } });
    const { device } = await expectHostDetailsHidden(['/api/tools', toolsRoutes], '', /HOST-/);
    expect(device.find((tool) => tool.id === 'example-tool')).toMatchObject({ name: 'Example', category: 'test', enabled: true });
  });

  it('auto-generates an id when none is supplied and the tool is retrievable under it', async () => {
    const created = await api('post', '', { name: 'Auto Generated Tool', category: 'test' });
    expect(created.status).toBe(201);
    expect(created.body.id).toEqual(expect.any(String));
    expect((await read(created.body.id)).name).toBe('Auto Generated Tool');
  });

  it('answers 404 for an unknown tool on update, without creating it', async () => {
    expect((await api('put', '/nonexistent', { name: 'Test' })).status).toBe(404);
    expect(await read('nonexistent')).toBeUndefined();
  });

  it('refuses a missing name, and path-traversal ids without persisting anything', async () => {
    const before = (await api('get')).body.length;
    expect((await api('post', '', { category: 'test' })).status).toBe(400);
    expect((await api('post', '', { id: '../etc/passwd', name: 'Bad', category: 'test' })).status).toBe(400);
    expect((await api('put', '/..%2Fhack', { name: 'Test' })).status).toBe(400);
    expect((await api('get')).body).toHaveLength(before);
  });
});
