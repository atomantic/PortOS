import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdir, readdir, writeFile, rm, utimes } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { acquireBackupSnapshotCut } from '../lib/backupSnapshotBoundary.js';
import { _sweepScreenshots } from './screenshotsGc.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-09-25T00:00:00Z');

let dir;
let attachmentsDir;

async function put(name, ageDays, folder = dir) {
  const p = join(folder, name);
  await writeFile(p, 'x');
  const secs = (NOW - ageDays * DAY) / 1000;
  await utimes(p, secs, secs);
}

const tasks = (list) => async () => ({ user: { tasks: list }, cos: { tasks: [] } });

beforeEach(async () => {
  dir = join(tmpdir(), `portos-screenshotsgc-${process.pid}-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
  attachmentsDir = `${dir}-attachments`;
  await mkdir(attachmentsDir, { recursive: true });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  await rm(attachmentsDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('_sweepScreenshots', () => {
  it('expires shell drops after 7 days, even when a task names them', async () => {
    await put('shell-aaaa1111-old.png', 8);
    await put('shell-bbbb2222-new.png', 6);
    const result = await _sweepScreenshots({
      now: NOW,
      dir,
      attachmentsDir,
      readTasks: tasks([{ status: 'pending', metadata: { screenshots: ['/api/screenshots/shell-aaaa1111-old.png'] } }]),
    });
    expect(existsSync(join(dir, 'shell-aaaa1111-old.png'))).toBe(false);
    expect(existsSync(join(dir, 'shell-bbbb2222-new.png'))).toBe(true);
    expect(result).toEqual({ deleted: 1, keptReferenced: 0, keptYoung: 1 });
  });

  it('keeps a 40-day-old screenshot a live task references and removes unreferenced ones', async () => {
    await put('my shot.png', 40);
    await put('orphan.png', 40);
    await put('done-task.png', 40);
    await put('recent.png', 20);
    const result = await _sweepScreenshots({
      now: NOW,
      dir,
      attachmentsDir,
      readTasks: tasks([
        { status: 'pending', metadata: { screenshots: [`/api/screenshots/${encodeURIComponent('my shot.png')}`] } },
        { status: 'completed', metadata: { screenshots: ['/api/screenshots/done-task.png'] } },
      ]),
    });
    expect(existsSync(join(dir, 'my shot.png'))).toBe(true);
    expect(existsSync(join(dir, 'orphan.png'))).toBe(false);
    expect(existsSync(join(dir, 'done-task.png'))).toBe(false);
    expect(existsSync(join(dir, 'recent.png'))).toBe(true);
    expect(result).toEqual({ deleted: 2, keptReferenced: 1, keptYoung: 1 });
  });

  it('leaves old Mind attachments and upload recovery markers to their owning cleanup', async () => {
    const owned = ['mind-claimed-photo.png', 'mind-unindexed-photo.png', '.mind-pending-unindexed'];
    for (const name of [...owned, 'ordinary.png']) await put(name, 90);
    await _sweepScreenshots({ now: NOW, dir, attachmentsDir, readTasks: tasks([]) });
    for (const name of owned) expect(existsSync(join(dir, name))).toBe(true);
    expect(existsSync(join(dir, 'ordinary.png'))).toBe(false);
  });

  it('deletes nothing from either folder and logs an error when the task store read throws', async () => {
    await put('old.pdf', 90, attachmentsDir);
    await put('shell-cccc3333-old.png', 30);
    await put('old.png', 90);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await _sweepScreenshots({
      now: NOW,
      dir,
      attachmentsDir,
      readTasks: async () => { throw new Error('TASKS.md unreadable'); },
    });
    expect(result.skipped).toBe(true);
    expect(existsSync(join(dir, 'shell-cccc3333-old.png'))).toBe(true);
    expect(existsSync(join(dir, 'old.png'))).toBe(true);
    expect(existsSync(join(attachmentsDir, 'old.pdf'))).toBe(true);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('TASKS.md unreadable'));
  });
});

describe('_sweepScreenshots during a backup or restore', () => {
  it('defers without reading tasks or deleting, then sweeps on the next pass', async () => {
    await put('old.pdf', 90, attachmentsDir);
    await put('old.png', 90);
    const readTasks = vi.fn(tasks([]));
    const release = await acquireBackupSnapshotCut();
    try {
      expect(await _sweepScreenshots({ now: NOW, dir, attachmentsDir, readTasks })).toMatchObject({ deferred: true, deleted: 0 });
      expect(readTasks).not.toHaveBeenCalled();
      expect(existsSync(join(attachmentsDir, 'old.pdf'))).toBe(true);
      expect(existsSync(join(dir, 'old.png'))).toBe(true);
    } finally {
      await release();
    }
    expect(await _sweepScreenshots({ now: NOW, dir, attachmentsDir, readTasks })).toMatchObject({ deleted: 2 });
  });
});

describe('_sweepScreenshots attachments', () => {
  const sweep = (list) => _sweepScreenshots({ now: NOW, dir, attachmentsDir, readTasks: tasks(list) });
  const task = (status, ...attachments) => ({ status, metadata: { attachments } });
  const entry = (name) => ({ filename: name, path: `/api/attachments/${encodeURIComponent(name)}` });
  const remaining = async () => (await readdir(attachmentsDir)).sort();

  it('keeps files of any age that an unfinished task lists, by path or filename', async () => {
    const kept = ['pending.pdf', 'running.pdf', 'blocked.pdf', 'challenged.pdf', 'my report.pdf', 'by-name.pdf', 'legacy.pdf', 'lone.pdf'];
    for (const name of kept) await put(name, 400, attachmentsDir);
    const result = await sweep([
      task('pending', entry('pending.pdf')),
      task('in_progress', entry('running.pdf')),
      task('blocked', entry('blocked.pdf'), null, {}, { path: 7 }),
      task('challenged', entry('challenged.pdf')),
      task('pending', { path: '/api/attachments/my%20report.pdf' }),
      task('pending', { filename: 'by-name.pdf' }),
      task('pending', '/data/cos/attachments/legacy.pdf'),
      { status: 'pending', metadata: { attachments: entry('lone.pdf') } },
    ]);
    expect(await remaining()).toEqual([...kept].sort());
    expect(result).toEqual({ deleted: 0, keptReferenced: kept.length, keptYoung: 0 });
  });

  it('removes old files that only finished or deleted tasks listed, and keeps young ones', async () => {
    for (const name of ['done.pdf', 'failed.pdf', 'deleted-task.pdf', 'shell-aged.pdf']) await put(name, 31, attachmentsDir);
    await put('recent.pdf', 29, attachmentsDir);
    await put('shell-recent.pdf', 8, attachmentsDir);
    await mkdir(join(attachmentsDir, 'folder'));
    const result = await sweep([
      task('completed', entry('done.pdf')),
      task('failed', entry('failed.pdf')),
    ]);
    expect(await remaining()).toEqual(['folder', 'recent.pdf', 'shell-recent.pdf']);
    expect(result).toEqual({ deleted: 4, keptReferenced: 0, keptYoung: 2 });
  });
});
