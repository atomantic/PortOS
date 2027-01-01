/** The boot smoke's open read check, against a stand-in server. The real run is `npm run smoke`. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEV_PROXY_CLIENT_ADDRESS_HEADER } from '../../lib/portosAuthCore.js';
import { APP_READ_ACCESS, openApp } from '../../server/lib/apps/readAccess.js';
import { openSettings, SETTINGS_READ_ACCESS } from '../../server/lib/settings/readAccess.js';
import { checkOpenReads, privateApp, privateSettings, seedPrivateFiles } from './openReadPrivacy.js';

const cleanups = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length) await cleanups.pop()();
});

const installRoot = () => {
  const root = mkdtempSync(join(tmpdir(), 'open-read-privacy-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'data'));
  writeFileSync(join(root, 'data', 'settings.json'), JSON.stringify({ timezone: 'UTC' }));
  writeFileSync(join(root, 'data', 'apps.json'), JSON.stringify({ apps: {} }));
  seedPrivateFiles(root);
  return root;
};

/** A server that keeps what it is sent. `toDevice(path)` is the body that another device gets. */
const startServer = async (root, toDevice, seen = []) => {
  const read = (path) => JSON.parse(readFileSync(join(root, 'data', path), 'utf8'));
  const sent = {
    '/api/settings': read('settings.json'), '/api/tools': [read('tools/example.json')], '/api/apps': Object.values(read('apps.json').apps).map(app => ({ ...app, privateLaunchHost: null })),
    '/api/music-video/example-id/blender': { workspace: { path: root } },
    '/api/voice/avatar/library': read('settings.json').voiceAvatarChannels,
    '/api/catalog/ingredients/example-place/photoreal': { files: { blend: root } },
    '/api/cos/learning/dashboard': { tasks: [{ lastFailure: { message: root } }] },
    '/api/cos/schedule/branch-reconcile': read('cos/task-schedule.json'),
  };
  const server = createServer((req, res) => {
    const device = Boolean(req.headers[DEV_PROXY_CLIENT_ADDRESS_HEADER]);
    if (device) seen.push(req.url);
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const path = req.url.replace(/\/(event|prompt|popular)$/, '');
      if (body) sent[path] = { ...sent[path], ...JSON.parse(body), id: 'example-id', ageYears: 95.123456 };
      res.end(JSON.stringify(device ? toDevice(req.url) ?? {} : sent[path] ?? {}));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return server.address().port;
};

describe('private seeds', () => {
  it('gives every private setting a recognizable value that no open read holds', () => {
    const settings = privateSettings('/example/private-seed-blender');
    for (const key of Object.keys(SETTINGS_READ_ACCESS).filter((name) => SETTINGS_READ_ACCESS[name] !== 'open')) {
      expect(JSON.stringify(settings[key]), key).toMatch(/private-seed-/);
    }
    expect(JSON.stringify(openSettings(settings))).not.toMatch(/private-seed-|12\.345671/);
  });

  it('gives every private app field a recognizable value that the open app list does not hold', () => {
    const app = privateApp();
    for (const field of Object.keys(APP_READ_ACCESS).filter((name) => APP_READ_ACCESS[name] !== 'open')) {
      expect(JSON.stringify(app[field]), field).toMatch(/private-seed-/);
    }
    expect(JSON.stringify(openApp(app))).not.toMatch(/private-seed-/);
    expect(() => privateApp({ ...APP_READ_ACCESS, exampleField: 'operator' })).toThrow('Add exampleField to SHAPED_APP');
  });

  it('asks for a value when a setting becomes private', () => {
    expect(() => privateSettings('/example/blender', { ...SETTINGS_READ_ACCESS, exampleSetting: 'operator' })).toThrow('Add exampleSetting to shapedSettings');
  });
});

describe('checkOpenReads', () => {
  it('passes when another device gets no private value, and leaves reads that call an outside service alone', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const root = installRoot();
    const seen = [];
    await checkOpenReads(await startServer(root, () => ({ ok: true }), seen), root);
    expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^🔒 Another device can read no private value: (\d+) of \1 /));
    expect(seen).toEqual(expect.arrayContaining(['/api/settings', '/api/tools', '/api/local-llm/llama-server/status']));
    expect(seen).not.toContain('/api/image-gen/fal-models');
  });

  it('names each route that gives a private value away', async () => {
    const root = installRoot();
    const leaks = {
      '/api/apps': [{ privateLaunchHost: 'private-seed-app.privateLaunchHost' }],
      '/api/tools': [{ config: { path: 'private-seed-tool.config' } }],
      '/api/catalog/ingredients/example-place/photoreal': { files: { blend: join(root, 'data') } },
      '/api/cos/learning/dashboard': { message: join(root, 'data') },
      '/api/cos/schedule': { supersededSourceEvidence: join(root, 'data') },
      '/api/cos/config': { note: 'private-seed-mind' },
      '/api/cos/health': { ageYears: 95.123456, born: '1931-07-23' },
      '/api/image-video/models': { hubDir: join(root, 'home') },
      '/api/music-video/example-id/blender': { workspace: { path: join(root, 'data') } },
    };
    await expect(checkOpenReads(await startServer(root, (path) => leaks[path]), root)).rejects.toThrow([
      '  GET /api/apps returns private-seed-app.privateLaunchHost',
      '  GET /api/catalog/ingredients/:id/photoreal returns the path of the data folder',
      '  GET /api/cos/config returns private-seed-mind',
      '  GET /api/cos/health returns the birth date, the exact age',
      '  GET /api/cos/learning/dashboard returns the path of the data folder',
      '  GET /api/cos/schedule returns the path of the data folder',
      '  GET /api/image-video/models returns the path of the data folder',
      '  GET /api/music-video/:id/blender returns the path of the data folder',
      '  GET /api/tools returns private-seed-tool.config',
    ].join('\n'));
  });
});
