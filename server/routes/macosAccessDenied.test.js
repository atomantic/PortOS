import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { opendir, readdir } from 'node:fs/promises';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { request } from '../lib/testHelper.js';
import { createTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

const DESTINATION = '/example/backup-volume';
const NODE = '/example/bin/node';
const SETTINGS_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles';
const NOTES = '/api/notes/detect';
const BACKUP = '/api/backup/snapshots';
const tempRoot = createTempDataRoot('portos-vault-denial-');
const VAULT_PATH = join(tempRoot, 'private-vault');
const NOTE_PATH = 'example.md';

vi.mock('../lib/fileUtils.js', async importOriginal =>
  makePathsProxy(await importOriginal(), { dataRoot: tempRoot })
);
vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal(),
  opendir: vi.fn(),
  readdir: vi.fn(),
}));
vi.mock('../lib/runCliBounded.js', () => ({
  runCliBounded: vi.fn(async () => ({ code: 0, stdout: '1 /example/bin/node' })),
}));
vi.mock('../services/backup.js', async () => ({
  listSnapshots: (await import('../services/backup/snapshots.js')).listSnapshots,
}));
vi.mock('../services/backup/restore.js', () => ({}));
vi.mock('../services/backup/dbRestore.js', () => ({}));
vi.mock('../services/backupRestoreRecovery.js', () => ({}));
vi.mock('../services/auth.js', async importOriginal => ({
  ...await importOriginal(),
  isAuthEnabled: vi.fn(async () => false),
}));
vi.mock('../services/settings.js', async importOriginal => ({
  ...await importOriginal(),
  getSettings: vi.fn(async () => ({ backup: { destPath: DESTINATION } })),
}));

const { authGate, hostControlRouteGate } = await import('../services/authGate.js');
const { default: backupRoutes } = await import('./backup.js');
const { default: notesRoutes } = await import('./notes.js');
const { getFolderAccessHealth, refreshFolderAccessHealth } = await import('../services/folderAccessHealth.js');
const { addVault, DEFAULT_ICLOUD_OBSIDIAN } = await import('../services/obsidian.js');
mkdirSync(VAULT_PATH);
writeFileSync(join(VAULT_PATH, NOTE_PATH), 'Example note');
const vault = await addVault({ name: 'Example vault', path: VAULT_PATH });
const vaultRoute = path => `/api/notes/vaults/${vault.id}/${path}`;
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

function buildApp(remoteAddress = '127.0.0.1') {
  const app = express();
  app.use((req, _res, next) => {
    Object.defineProperty(req.socket, 'remoteAddress', { value: remoteAddress });
    next();
  });
  app.use(authGate, hostControlRouteGate);
  app.use('/api/notes', notesRoutes);
  app.use('/api/backup', backupRoutes);
  app.use(errorMiddleware);
  return app;
}

function readError(code, path = '/example/private-folder') {
  return Object.assign(new Error(`${code}: scandir '${path}'`), { code, path });
}

describe('Full Disk Access remediation on Notes and Backup reads', () => {
  let platform;
  beforeEach(() => {
    platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    vi.spyOn(process, 'execPath', 'get').mockReturnValue(NODE);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    readdir.mockReset();
    opendir.mockReset().mockResolvedValue({ close: vi.fn() });
  });
  afterEach(async () => {
    await getFolderAccessHealth();
    vi.restoreAllMocks();
  });

  it.each([NOTES, BACKUP])('refreshes the cached folder probe after %s returns a denial', async route => {
    await refreshFolderAccessHealth();
    expect(await getFolderAccessHealth()).toContainEqual({ type: 'vault', status: 'ok' });

    opendir.mockRejectedValue(readError('EPERM', VAULT_PATH));
    readdir.mockRejectedValue(readError('EPERM', VAULT_PATH));
    const response = await request(buildApp()).get(route);
    expect(response.body.code).toBe('MACOS_ACCESS_DENIED');
    expect(await getFolderAccessHealth()).toContainEqual({ type: 'vault', status: 'denied' });
  });

  it('takes a fresh sample when recheck arrives during a route-triggered probe', async () => {
    let finishInitialProbe;
    opendir.mockImplementationOnce(() => new Promise((_, reject) => {
      finishInitialProbe = () => reject(readError('EPERM', VAULT_PATH));
    }));
    readdir.mockRejectedValue(readError('EPERM', VAULT_PATH));
    await request(buildApp()).get(NOTES);
    await vi.waitFor(() => expect(finishInitialProbe).toBeTypeOf('function'));

    const recheck = refreshFolderAccessHealth();
    finishInitialProbe();

    expect(await recheck).toContainEqual({ type: 'vault', status: 'ok' });
  });

  it.each([
    [NOTES, 'EPERM'], [BACKUP, 'EPERM'], [NOTES, 'EACCES'], [BACKUP, 'EACCES'],
  ])('returns exact grant targets for %s (%s) without disclosing the folder', async (route, code) => {
    readdir.mockRejectedValue(readError(code));
    const response = await request(buildApp()).get(route);

    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({
      error: 'macOS denied folder access.',
      code: 'MACOS_ACCESS_DENIED',
      context: {
        fullDiskAccess: { paths: [NODE], launchedBy: 'launchd', settingsUrl: SETTINGS_URL },
        remediation: expect.stringContaining(NODE),
      },
    });
    expect(JSON.stringify([response.body, console.log.mock.calls, console.error.mock.calls]))
      .not.toContain('/example/private-folder');
    expect(console.error).not.toHaveBeenCalled();
  });

  it.each(['scan', 'folders', 'graph', 'tags', 'search?q=example', `note?path=${NOTE_PATH}`])(
    'classifies a vault permission denial on %s without logging the vault path',
    async route => {
      readdir.mockRejectedValue(readError('EPERM', VAULT_PATH));
      const response = await request(buildApp()).get(vaultRoute(route));

      expect(response.status).toBe(403);
      expect(response.body).toMatchObject({
        code: 'MACOS_ACCESS_DENIED',
        context: { fullDiskAccess: { paths: [NODE], launchedBy: 'launchd', settingsUrl: SETTINGS_URL } },
      });
      expect(console.error).not.toHaveBeenCalled();
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Route refused'));
      expect(JSON.stringify([response.body, console.log.mock.calls])).not.toContain(VAULT_PATH);
    }
  );

  it('preserves the central filesystem response for a non-macOS vault denial without logging the path', async () => {
    platform.mockReturnValue('win32');
    readdir.mockRejectedValue(readError('EACCES', VAULT_PATH));
    const response = await request(buildApp()).get(vaultRoute('scan'));

    expect(response.status).toBe(500);
    expect(response.body).toMatchObject({ code: 'EACCES', error: 'Filesystem operation failed' });
    expect(JSON.stringify([response.body, console.log.mock.calls, console.error.mock.calls])).not.toContain(VAULT_PATH);
  });

  it.each(['linux', 'win32'])('preserves the existing permission-failure responses on %s', async os => {
    platform.mockReturnValue(os);
    readdir.mockRejectedValue(readError('EPERM'));
    const notes = await request(buildApp()).get(NOTES);
    const backup = await request(buildApp()).get(BACKUP);

    expect(notes.status).toBe(500);
    expect(notes.body).toMatchObject({ code: 'EPERM', error: 'Filesystem operation failed' });
    expect(backup.status).toBe(500);
    expect(backup.body).toMatchObject({
      code: 'BACKUP_INVENTORY_UNAVAILABLE',
      context: { operation: 'read-snapshots-root', filesystemCode: 'EPERM' },
    });
  });

  it('serves successful reads and distinguishes missing folders', async () => {
    readdir.mockResolvedValue([]);
    const app = buildApp();
    for (const [route, folder] of [[NOTES, DEFAULT_ICLOUD_OBSIDIAN], [BACKUP, join(DESTINATION, 'snapshots')]]) {
      const response = await request(app).get(route);
      expect(response.status).toBe(200);
      expect(response.body).toEqual([]);
      expect(readdir).toHaveBeenCalledWith(folder, { withFileTypes: true });
    }

    readdir.mockRejectedValue(readError('ENOENT'));
    const notes = await request(app).get(NOTES);
    expect(notes.status).toBe(200);
    expect(notes.body).toEqual([]);
    const backup = await request(app).get(BACKUP);
    expect(backup.status).toBe(500);
    expect(backup.body).toMatchObject({
      code: 'BACKUP_INVENTORY_UNAVAILABLE',
      context: { operation: 'read-destination', filesystemCode: 'ENOENT' },
    });
  });

  it('keeps the backup inventory response free of grant paths for a password-free remote caller', async () => {
    readdir.mockRejectedValue(readError('EPERM'));
    const response = await request(buildApp('192.0.2.10')).get(BACKUP);
    expect(response.status).toBe(500);
    expect(response.body.code).toBe('BACKUP_INVENTORY_UNAVAILABLE');
    expect(JSON.stringify(response.body)).not.toContain(NODE);
  });
});
