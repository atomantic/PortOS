/**
 * The file restore at boot, through the real `start.js`, rsync and migrations. Each start is a child
 * process on a temporary install; only the application behind `index.js` is a stub.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildRunEvent } from '../../lib/agent/agentRunEvents.js';
import { processStartedAt } from '../../lib/processIdentity.js';

const SERVER = join(import.meta.dirname, '../../');
const MIGRATIONS = join(SERVER, '../scripts/migrations');
const LEDGER = readdirSync(MIGRATIONS).filter(name => /^\d.*\.js$/.test(name) && !name.endsWith('.test.js')).sort();
const HOST = hostname().toLowerCase().replace(/[^\w.-]/g, '_') || 'unknown';
const SNAPSHOT = '2026-01-02T03-04-05Z';
const rsyncAvailable = process.platform !== 'win32' && spawnSync('rsync', ['--version']).status === 0;

const childEnv = { ...process.env, NODE_ENV: 'test', PGDATABASE: 'example_test', PGPASSWORD: 'example-only', PGHOST: 'db.example.test' };
delete childEnv.VITEST;

// The server that saved the request has stopped.
const stoppedPid = spawnSync(process.execPath, ['--version']).pid;

let root, snapshot, files;
const live = path => join(root, 'data', path);
const put = (path, value) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
};
const readLive = path => JSON.parse(readFileSync(live(path), 'utf8'));
const readResult = () => readLive('backup-restore/result.json');
const requestPath = () => live('backup-restore/request.json');

function putSnapshot(path, value) {
  put(join(snapshot, 'data', path), value);
  files[path] = createHash('sha256').update(readFileSync(join(snapshot, 'data', path))).digest('hex');
}
const putManifest = () => put(join(snapshot, 'manifest.json'), { generatedAt: '2026-01-02T03:04:05.000Z', fileCount: Object.keys(files).length, files });

/** What the backup route writes after its checks. */
function stage(request = {}) {
  put(requestPath(), {
    version: 1, id: randomUUID(), requestedAt: new Date().toISOString(), destPath: join(root, 'dest'), snapshotId: SNAPSHOT,
    source: null, subdirFilter: null, adoptIdentity: false, attempts: 0, pid: stoppedPid, processStartedAt: 1,
    manifestSha256: createHash('sha256').update(readFileSync(join(snapshot, 'manifest.json'))).digest('hex'), ...request,
  });
}

/** An rsync that does `script` in place of the real one. `$PPID` is PortOS. */
function fakeRsync(script) {
  const path = join(root, 'rsync.sh');
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
  return { PORTOS_RSYNC: path };
}

function start(env = {}) {
  const result = spawnSync(process.execPath, ['--import', pathToFileURL(join(root, 'hooks.mjs')).href, join(SERVER, 'start.js')], {
    encoding: 'utf8', env: { ...childEnv, PORTOS_DATA_ROOT: root, ...env }, timeout: 30_000,
  });
  return { ...result, appStarted: result.stdout.includes('APP_STARTED') };
}

describe.skipIf(!rsyncAvailable)('file restore while PortOS starts', { timeout: 60_000 }, () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'portos-boot-restore-'));
    snapshot = join(root, 'dest/snapshots', HOST, SNAPSHOT);
    files = {};
    writeFileSync(join(root, '.portos-disposable-root'), '');
    // The application runs its data migrations first, as storagePhase.js does.
    writeFileSync(join(root, 'app.mjs'), `
      import { runMigrations } from ${JSON.stringify(pathToFileURL(join(SERVER, '../scripts/run-migrations.js')).href)};
      await runMigrations({ rootDir: process.env.PORTOS_DATA_ROOT });
      console.log('APP_STARTED ' + JSON.stringify(globalThis.loadedBeforeApp));
    `);
    // Records what start.js loads before the application. PostgreSQL never answers.
    writeFileSync(join(root, 'hooks.mjs'), `
      import { registerHooks } from 'node:module';
      const app = ${JSON.stringify(pathToFileURL(join(root, 'app.mjs')).href)};
      const server = ${JSON.stringify(pathToFileURL(SERVER).href)};
      const pg = 'data:text/javascript,' + encodeURIComponent('export default {Client:class{connectionParameters={ssl:false,sslnegotiation:"postgres"}},types:{setTypeParser(){}},Pool:class{on(){}async query(){throw Error("POOL_REACHED")}async connect(){throw Error("POOL_REACHED")}}};');
      const loaded = new Set();
      registerHooks({ resolve(specifier, context, next) {
        if (specifier === 'pg') return { url: pg, shortCircuit: true };
        const resolved = next(specifier, context);
        if (resolved.url === server + 'index.js') {
          globalThis.loadedBeforeApp = [...loaded];
          return { ...resolved, url: app };
        }
        if (resolved.url.startsWith(server)) loaded.add(resolved.url.slice(server.length));
        return resolved;
      } });
    `);
    put(live('settings.json'), { theme: 'live' });
    put(live('notes/kept.md'), 'only here');
    put(live('notes/note.md'), 'live note');
    put(live('migrations.applied.json'), LEDGER);
    putSnapshot('settings.json', { theme: 'snapshot' });
    putSnapshot('notes/note.md', 'saved note');
    putSnapshot('migrations.applied.json', LEDGER);
    putManifest();
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('copies before the application and any store is loaded, without PostgreSQL', () => {
    stage();
    // The user changed a setting between the confirmation and the start.
    put(live('settings.json'), { theme: 'edited after staging' });

    const run = start();

    expect(run.appStarted, run.stderr).toBe(true);
    expect(readLive('settings.json')).toEqual({ theme: 'snapshot' });
    expect(statSync(live('settings.json')).mode & 0o777).toBe(0o600);
    expect(readFileSync(live('notes/note.md'), 'utf8')).toBe('saved note');
    expect(readFileSync(live('notes/kept.md'), 'utf8')).toBe('only here');
    expect(readResult()).toMatchObject({ outcome: 'completed', snapshotId: SNAPSHOT, subdirFilter: null, changedFiles: 2, verification: 'verified' });
    expect(existsSync(requestPath())).toBe(false);

    const loaded = JSON.parse(run.stdout.match(/APP_STARTED (.+)/)[1]);
    expect(loaded).toContain('services/backup/restore.js');
    // Every store names its storage class in its header. These are machine-local records that no restore
    // replaces. Any other one could hold a file from before the copy, and write it back later.
    expect(loaded.filter(path => /Storage: `/.test(readFileSync(join(SERVER, path), 'utf8').slice(0, 4000))).sort()).toEqual([
      'lib/backup/fileRestoreRequest.js', 'lib/databaseMaintenanceJournal.js', 'lib/databaseRestoreRecovery.js', 'lib/maintenanceDeferredUpdate.js',
      'lib/maintenanceJournal.js', 'lib/peer/peerExecutionAuthority.js', 'services/backup/snapshotIndex.js',
    ]);
  });

  it('starts as before when no restore waits', () => {
    const run = start();
    expect(run.appStarted, run.stderr).toBe(true);
    expect(run.stdout).not.toContain('services/backup/restore.js');
    expect(readLive('settings.json')).toEqual({ theme: 'live' });
    expect(existsSync(live('backup-restore'))).toBe(false);
  });

  it('copies only the selected folder', () => {
    stage({ subdirFilter: 'notes' });
    start();
    expect(readFileSync(live('notes/note.md'), 'utf8')).toBe('saved note');
    expect(readLive('settings.json')).toEqual({ theme: 'live' });
    expect(readResult()).toMatchObject({ outcome: 'completed', subdirFilter: 'notes', changedFiles: 1 });
  });

  it('migrates the records of an older snapshot in the same start', () => {
    const migration = '359-quota-burn-task-references.js';
    putSnapshot('cos/quota-burn.json', { families: { grok: { enabled: true, jobs: [{
      id: 'step-1', enabled: true, label: 'Example pass', jobType: 'agent-prompt', params: { prompt: 'Rewrite the example copy.' },
    }] } } });
    putSnapshot('migrations.applied.json', LEDGER.filter(name => name !== migration));
    putManifest();
    stage();
    const run = start();
    expect(run.appStarted, run.stderr).toBe(true);
    expect(readLive('migrations.applied.json')).toContain(migration);
    expect(readLive('cos/quota-burn.json').families.grok.jobs[0].taskRef).toEqual({ kind: 'custom', jobId: 'job-burn-grok-step-1' });
  });

  it('restarts quietly beside the stored files of the removed Quota Burn feature', () => {
    const stored = {
      'cos/quota-burn.json': JSON.stringify({ enabled: true, families: { grok: { enabled: true, jobs: [{ id: 'step-1', enabled: true, taskRef: { kind: 'builtin', taskType: 'security', appId: 'app-example' } }] } } }),
      'cos/quota-burn-runs.json': '{ not a run log',
      'cos/quota-burn-pending.json': '[]',
      'cos/quota-burn-dispatches.json': '{}',
      'cos/quota-burn-completions.json': '{}',
      'cos/quota-burn-denials.json': '',
      'cos/quota-burn-inflight.json': '{}',
    };
    for (const [path, value] of Object.entries(stored)) put(live(path), value);
    put(live('migrations.applied.json'), LEDGER);
    const run = start();
    expect(run.appStarted, run.stderr).toBe(true);
    expect(run.stderr).toBe('');
    for (const [path, value] of Object.entries(stored)) expect(readFileSync(live(path), 'utf8'), path).toBe(value);
  });

  it('says in the restored Persistent Mind history that it is a checkpoint', () => {
    const saved = buildRunEvent({ kind: 'mind.wake', mindId: 'cos-persistent-mind', at: '2026-01-02T03:00:00.000Z', sequence: 41 });
    putSnapshot('cos/mind-events.jsonl', `${JSON.stringify(saved)}\n`);
    putManifest();
    put(live('cos/mind-events.jsonl'), `${JSON.stringify(buildRunEvent({ kind: 'mind.wake', mindId: 'cos-persistent-mind', sequence: 99 }))}\n`);
    stage({ subdirFilter: 'cos' });
    start();
    const history = readFileSync(live('cos/mind-events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(history).toHaveLength(2);
    expect(history[0]).toEqual(saved);
    expect(history[1]).toMatchObject({ kind: 'mind.checkpoint.restored', data: { snapshotId: SNAPSHOT, scope: 'data/cos', previousSequence: 41 } });
    expect(history[1].sequence).toBeGreaterThan(41);
  });

  it.each([
    ['before the first file', 'kill -9 $PPID'],
    ['half way through the copy', 'for last; do :; done; printf "saved note" > "$last/notes/note.md"; kill -9 $PPID'],
  ])('runs the whole copy again after PortOS is killed %s', (_when, script) => {
    stage();
    const killed = start(fakeRsync(script));
    expect(killed.signal).toBe('SIGKILL');
    expect(existsSync(requestPath())).toBe(true);

    const run = start();

    expect(run.appStarted, run.stderr).toBe(true);
    expect(readLive('settings.json')).toEqual({ theme: 'snapshot' });
    expect(readFileSync(live('notes/note.md'), 'utf8')).toBe('saved note');
    // The first start had already replaced some files, so no count is given.
    expect(readResult()).toMatchObject({ outcome: 'completed', changedFiles: null });
    expect(existsSync(requestPath())).toBe(false);
    expect(existsSync(live('backup-admission/cut'))).toBe(false);
  });

  it('does not start beside a PortOS that still runs, and leaves its files and the request alone', () => {
    // This test process stands for the server that saved the request, or for another start that still copies.
    stage({ pid: process.pid, processStartedAt: processStartedAt(process.pid) });
    const request = readFileSync(requestPath(), 'utf8');

    const run = start();

    expect(run).toMatchObject({ status: 1, appStarted: false });
    expect(run.stderr).toContain(`Another PortOS (process ${process.pid}) still runs`);
    expect(readLive('settings.json')).toEqual({ theme: 'live' });
    expect(readFileSync(requestPath(), 'utf8')).toBe(request);
    expect(existsSync(live('backup-restore/result.json'))).toBe(false);
  });

  it('copies when the process number of the old server now belongs to another program', () => {
    stage({ pid: process.pid, processStartedAt: processStartedAt(process.pid) - 60_000 });
    start();
    expect(readResult()).toMatchObject({ outcome: 'completed' });
  });

  it('does not copy again when the request of an ended restore could not be removed', () => {
    stage();
    const request = readFileSync(requestPath(), 'utf8');
    start();
    put(requestPath(), request);
    put(live('settings.json'), { theme: 'edited after the restore' });
    const before = readResult();

    const run = start();

    expect(run.appStarted, run.stderr).toBe(true);
    expect(readLive('settings.json')).toEqual({ theme: 'edited after the restore' });
    expect(readResult()).toEqual(before);
    expect(existsSync(requestPath())).toBe(false);
  });

  it('finishes a copy that was cut off, even when it was requested more than a day ago', () => {
    stage({ attempts: 1, requestedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() });
    const run = start();
    expect(run.appStarted, run.stderr).toBe(true);
    expect(readResult()).toMatchObject({ outcome: 'completed', changedFiles: null });
    expect(readLive('settings.json')).toEqual({ theme: 'snapshot' });
    expect(readFileSync(live('notes/note.md'), 'utf8')).toBe('saved note');
    expect(existsSync(requestPath())).toBe(false);
  });

  describe('with a scheduled message in the snapshot', () => {
    const scheduled = { id: 'draft-1', status: 'approved', body: 'Example message', sendAt: '2099-01-01T00:00:00.000Z' };
    const unscheduled = [{ id: 'draft-1', status: 'approved', body: 'Example message' }];
    beforeEach(() => {
      putSnapshot('messages/drafts.json', [scheduled]);
      putManifest();
    });

    it.each([null, 'messages', 'messages/drafts.json'])('clears its time after a restore of %s', (subdirFilter) => {
      stage({ subdirFilter });
      const run = start();
      expect(run.appStarted, run.stderr).toBe(true);
      expect(readLive('messages/drafts.json')).toEqual(unscheduled);
      expect(readResult()).toMatchObject({ outcome: 'completed' });
      if (process.platform !== 'win32') expect(statSync(live('messages/drafts.json')).mode & 0o777).toBe(0o600);
    });

    it('clears its time after a copy that ended early', () => {
      stage();
      const run = start(fakeRsync(`rsync "$@" || exit $?\necho "rsync: No space left on device (28)" >&2; exit 11`));
      expect(run.appStarted, run.stderr).toBe(true);
      expect(readResult()).toMatchObject({ outcome: 'failed', partial: true });
      expect(readLive('messages/drafts.json')).toEqual(unscheduled);
    });

    // chmod does not block a write for root or on Windows, so the send times could be cleared there.
    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('says the send times could not be cleared when the drafts file cannot be written', () => {
      stage();
      const drafts = live('messages/drafts.json');
      const run = start(fakeRsync(`rsync "$@" || exit $?\nchmod 000 "${drafts}"`));
      try {
        expect(run.appStarted, run.stderr).toBe(true);
        expect(readResult()).toMatchObject({ outcome: 'failed', partial: true, code: 'BACKUP_RESTORE_SEND_TIMES' });
        expect(existsSync(requestPath())).toBe(false);
      } finally {
        chmodSync(drafts, 0o600);
      }
    });

    it('keeps the time of a live draft when the restore copies other files or none', () => {
      put(live('messages/drafts.json'), [scheduled]);
      stage({ subdirFilter: 'notes' });
      expect(start().appStarted).toBe(true);
      stage({ requestedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() });
      expect(start().appStarted).toBe(true);
      expect(readResult()).toMatchObject({ outcome: 'failed', partial: false });
      expect(readLive('messages/drafts.json')).toEqual([scheduled]);
    });
  });

  it('gives up when the restore kills PortOS on every start', () => {
    stage();
    const env = fakeRsync('kill -9 $PPID');
    const starts = [];
    do starts.push(start(env)); while (!starts.at(-1).appStarted && starts.length < 10);
    expect(starts).toHaveLength(6);
    expect(readResult()).toMatchObject({ outcome: 'failed', code: 'BACKUP_RESTORE_ATTEMPTS', partial: true });
    expect(existsSync(requestPath())).toBe(false);
    expect(existsSync(live('backup-admission/cut'))).toBe(false);
  });

  it('starts PortOS and reports a disk that filled up during the copy', () => {
    stage();
    const run = start(fakeRsync('echo "rsync: write failed on \\"note.md\\": No space left on device (28)" >&2; exit 11'));
    expect(run.appStarted, run.stderr).toBe(true);
    expect(readResult()).toMatchObject({ outcome: 'failed', code: 'ENOSPC', partial: true, error: 'The disk is full. Free some space first.' });
    expect(existsSync(requestPath())).toBe(false);
  });

  it('does not say that nothing changed when only the end of the copy fails', () => {
    stage();
    const run = start(fakeRsync(`rsync "$@" || exit $?\nprintf '{ damaged' > "${live('backup-admission/cut/owner.json')}"`));
    expect(run.appStarted, run.stderr).toBe(true);
    expect(readFileSync(live('notes/note.md'), 'utf8')).toBe('saved note');
    expect(readResult()).toMatchObject({ outcome: 'failed', code: 'BACKUP_SNAPSHOT_BUSY', partial: true });
  });

  it.each([
    ['is damaged', () => put(requestPath(), '{ damaged'), 'BACKUP_RESTORE_REQUEST_UNREADABLE'],
    ['comes from another version of PortOS', () => stage({ version: 2 }), 'BACKUP_RESTORE_REQUEST_UNREADABLE'],
    ['names a path outside the data folder', () => stage({ subdirFilter: '../outside' }), 'BACKUP_RESTORE_REQUEST_UNREADABLE'],
    ['names a snapshot outside the destination', () => stage({ snapshotId: '../../elsewhere' }), null],
    ['waited for more than a day', () => stage({ requestedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() }), 'BACKUP_RESTORE_EXPIRED'],
    ['needs a drive that is not connected', () => { stage(); renameSync(join(root, 'dest'), join(root, 'unplugged')); }, 'BACKUP_RESTORE_SNAPSHOT_MISSING'],
    ['was confirmed for other snapshot contents', () => { stage(); putSnapshot('settings.json', { theme: 'later' }); putManifest(); }, 'BACKUP_RESTORE_SNAPSHOT_CHANGED'],
    ['finds a damaged snapshot file', () => { stage(); put(join(snapshot, 'data/notes/note.md'), 'rotten note'); }, 'BACKUP_FILE_INTEGRITY_FAILED'],
  ])('changes nothing and starts PortOS when the request %s', (_what, prepare, code) => {
    prepare();
    const run = start();
    expect(run.appStarted, run.stderr).toBe(true);
    expect(readLive('settings.json')).toEqual({ theme: 'live' });
    expect(readFileSync(live('notes/note.md'), 'utf8')).toBe('live note');
    const result = readResult();
    expect(result).toMatchObject({ outcome: 'failed', partial: code === 'BACKUP_RESTORE_REQUEST_UNREADABLE' });
    if (code) expect(result.code).toBe(code);
    expect(existsSync(requestPath())).toBe(false);
  });
});
