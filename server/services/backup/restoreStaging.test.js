/** A confirmed file restore: checked, saved for the next start, and run from that saved request. */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { makePathsProxy } from '../../lib/mockPathsDataRoot.js';

const install = vi.hoisted(() => ({ root: null }));
vi.mock('../../lib/fileUtils.js', async importOriginal => makePathsProxy(await importOriginal(), { dataRoot: () => join(install.root, 'data') }));
const restart = vi.hoisted(() => ({ possible: true, soon: vi.fn() }));
vi.mock('../selfRestart.js', () => ({ canRestartItself: () => restart.possible, restartPortosSoon: restart.soon }));
const drafts = vi.hoisted(() => ({ assertNoDraftIsSending: vi.fn() }));
vi.mock('../messageDrafts.js', () => drafts);

import { maintenance } from '../../lib/maintenanceAdmission.js';
import { dashboardEvents } from '../dashboardEvents.js';
import { applyWaitingFileRestore } from './bootRestore.js';
import { dismissFileRestore, getFileRestoreStatus, stageFileRestore } from './restoreStaging.js';

const HOST = hostname().toLowerCase().replace(/[^\w.-]/g, '_') || 'unknown';
const SNAPSHOT = '2026-01-02T03-04-05Z';
const rsyncAvailable = process.platform !== 'win32' && spawnSync('rsync', ['--version']).status === 0;
const live = path => join(install.root, 'data', path);
const destination = () => join(install.root, 'dest');
const put = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
const roots = [];

describe.skipIf(!rsyncAvailable)('stageFileRestore', () => {
  const changed = vi.fn();
  dashboardEvents.on('backup:changed', changed);
  afterAll(() => {
    dashboardEvents.off('backup:changed', changed);
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });
  beforeEach(() => {
    vi.clearAllMocks();
    drafts.assertNoDraftIsSending.mockReset();
    restart.possible = true;
    install.root = mkdtempSync(join(tmpdir(), 'portos-stage-restore-'));
    roots.push(install.root);
    const snapshot = join(destination(), 'snapshots', HOST, SNAPSHOT);
    put(live('notes/note.md'), 'live note');
    put(join(snapshot, 'data/notes/note.md'), 'saved note');
    put(join(snapshot, 'manifest.json'), JSON.stringify({
      generatedAt: '2026-01-02T03:04:05.000Z', fileCount: 1, files: { 'notes/note.md': createHash('sha256').update('saved note').digest('hex') },
    }));
  });

  const stage = (options = {}) => stageFileRestore(destination(), SNAPSHOT, { subdirFilter: null, adoptIdentity: false, ...options });

  it('saves the request, restarts only the server process and copies nothing until the next start', async () => {
    const staged = await stage({ subdirFilter: './notes/' });

    expect(staged).toEqual({ staged: true, restarting: true, id: expect.any(String) });
    expect(restart.soon).toHaveBeenCalledExactlyOnceWith(['portos-server'], expect.anything());
    expect(readFileSync(live('notes/note.md'), 'utf8')).toBe('live note');
    expect(statSync(live('backup-restore/request.json')).mode & 0o777).toBe(0o600);
    expect(await getFileRestoreStatus({ detailed: false })).toEqual({
      waiting: { id: staged.id, snapshotId: SNAPSHOT, subdirFilter: 'notes', requestedAt: expect.any(String), restarting: true }, result: null,
    });
    expect(changed).toHaveBeenCalledOnce();

    await applyWaitingFileRestore();

    expect(readFileSync(live('notes/note.md'), 'utf8')).toBe('saved note');
    const { waiting, result } = await getFileRestoreStatus({ detailed: true });
    expect(waiting).toBeNull();
    expect(result).toMatchObject({ id: staged.id, outcome: 'completed', subdirFilter: 'notes', changedFiles: 1 });
    expect(await dismissFileRestore(staged.id)).toEqual({ dismissed: true });
    expect(await getFileRestoreStatus({ detailed: true })).toEqual({ waiting: null, result: null });
  });

  // A snapshot from the computer this one replaced: its own instances.json, which the manifest lists.
  const OLD_IDENTITY = JSON.stringify({ self: { instanceId: 'old-machine' } });
  const putOldMachine = (identity = OLD_IDENTITY) => {
    const old = join(destination(), 'snapshots', 'old-machine', SNAPSHOT);
    put(join(old, 'data/notes/note.md'), 'old computer note');
    put(join(old, 'data/instances.json'), identity);
    put(join(old, 'manifest.json'), JSON.stringify({
      generatedAt: '2026-01-02T03:04:05.000Z', fileCount: 2,
      files: {
        'notes/note.md': createHash('sha256').update('old computer note').digest('hex'),
        'instances.json': createHash('sha256').update(OLD_IDENTITY).digest('hex'),
      },
    }));
    return old;
  };

  it('restores a replaced computer\'s snapshot with its identity across the restart', async () => {
    put(live('instances.json'), JSON.stringify({ self: { instanceId: 'new-machine' } }));
    putOldMachine();

    const staged = await stage({ source: 'old-machine', adoptIdentity: true });
    expect(staged.staged).toBe(true);
    await applyWaitingFileRestore();

    expect(readFileSync(live('notes/note.md'), 'utf8')).toBe('old computer note');
    expect(JSON.parse(readFileSync(live('instances.json'), 'utf8')).self.instanceId).toBe('old-machine');
    expect((await getFileRestoreStatus({ detailed: true })).result).toMatchObject({ id: staged.id, outcome: 'completed' });
  });

  it('refuses a damaged identity file of the replaced computer before the restart, when its identity is adopted', async () => {
    put(live('instances.json'), JSON.stringify({ self: { instanceId: 'new-machine' } }));
    putOldMachine('{ damaged');

    await expect(stage({ source: 'old-machine', adoptIdentity: true })).rejects.toMatchObject({ code: 'BACKUP_FILE_INTEGRITY_FAILED' });
    expect(existsSync(live('backup-restore/request.json'))).toBe(false);
    expect(restart.soon).not.toHaveBeenCalled();
  });

  it('keeps one restore at a time, also while the first is still checked', async () => {
    const [first, second] = await Promise.allSettled([stage(), stage({ subdirFilter: 'notes' })]);
    expect(first.status).toBe('fulfilled');
    expect(second.reason).toMatchObject({ status: 409, code: 'BACKUP_RESTORE_PENDING' });
    await expect(stage()).rejects.toMatchObject({ code: 'BACKUP_RESTORE_PENDING' });

    expect(await dismissFileRestore(first.value.id)).toEqual({ cancelled: true });
    await expect(dismissFileRestore(first.value.id)).rejects.toMatchObject({ status: 404 });
    expect(await applyWaitingFileRestore()).toBeNull();
    await expect(stage()).resolves.toMatchObject({ staged: true });
  });

  it('asks for a restart by hand without PM2, and when PM2 cannot restart PortOS', async () => {
    restart.possible = false;
    const staged = await stage();
    expect(staged.restarting).toBe(false);
    expect(restart.soon).not.toHaveBeenCalled();
    await dismissFileRestore(staged.id);

    restart.possible = true;
    await stage();
    changed.mockClear();
    restart.soon.mock.calls[0][1].onFailure();
    expect((await getFileRestoreStatus({ detailed: true })).waiting.restarting).toBe(false);
    expect(changed).toHaveBeenCalledOnce();
  });

  it('saves no request for a snapshot that fails its checks, during a backup or database restore, or during a send', async () => {
    const refuse = async code => {
      await expect(stage()).rejects.toMatchObject({ status: 409, code });
      expect(existsSync(live('backup-restore'))).toBe(false);
      expect(restart.soon).not.toHaveBeenCalled();
    };
    await maintenance.run('backup', 'snapshot', () => refuse('BACKUP_RESTORE_BACKUP_RUNNING'));
    await maintenance.run('backup', `restore-db:${SNAPSHOT}`, () => refuse('BACKUP_RESTORE_BACKUP_RUNNING'));

    drafts.assertNoDraftIsSending.mockImplementation(() => { throw Object.assign(new Error('sending'), { status: 409, code: 'MESSAGE_DRAFTS_RESTORE_BUSY' }); });
    await refuse('MESSAGE_DRAFTS_RESTORE_BUSY');

    put(join(destination(), 'snapshots', HOST, SNAPSHOT, 'data/notes/note.md'), 'rotten');
    await refuse('BACKUP_FILE_INTEGRITY_FAILED');
  });

  it('gives no error text or note to a caller who is not the operator', async () => {
    put(live('backup-restore/result.json'), JSON.stringify({
      version: 1, id: '00000000-0000-4000-8000-000000000001', outcome: 'failed', finishedAt: '2026-01-02T03:04:05.000Z', snapshotId: SNAPSHOT,
      subdirFilter: null, error: 'EACCES /example/path', identityPreserved: { liveInstanceId: 'example' },
    }));
    expect((await getFileRestoreStatus({ detailed: false })).result).toEqual({
      id: '00000000-0000-4000-8000-000000000001', outcome: 'failed', finishedAt: '2026-01-02T03:04:05.000Z', snapshotId: SNAPSHOT, subdirFilter: null,
    });
  });
});
