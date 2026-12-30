import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';

const install = vi.hoisted(() => ({ root: '' }));
vi.mock('../lib/paths.js', async (original) => {
  const actual = await original();
  return { ...actual, PATHS: { ...actual.PATHS, get root() { return install.root || actual.PATHS.root; } } };
});
vi.mock('../services/instanceIdentity.js', () => ({ getSelf: vi.fn(async () => null) }));
vi.mock('../services/auth.js', () => ({ isAuthEnabled: vi.fn(async () => false) }));

const writeVersion = (version) => writeFile(join(install.root, 'package.json'), JSON.stringify({ version }));

// A fresh module graph stands in for a process boot.
async function boot() {
  vi.resetModules();
  const { default: routes } = await import('./systemHealth.js');
  const app = express();
  app.use('/api/system', routes);
  return async () => (await request(app).get('/api/system/health')).body.version;
}

describe('GET /api/system/health version', () => {
  beforeEach(async () => { install.root = await mkdtemp(join(tmpdir(), 'portos-running-version-')); });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(install.root, { recursive: true, force: true });
    install.root = '';
  });

  it('keeps the boot version after a pull changes package.json, even on the first request', async () => {
    await writeVersion('1.0.0');
    const version = await boot();
    await writeVersion('2.0.0');
    expect(await version()).toBe('1.0.0');
  });

  it('reports the unknown-version sentinel when package.json was unreadable at boot', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const version = await boot();
    await writeVersion('2.0.0');
    expect(await version()).toBe('0.0.0');
  });
});
