/**
 * Music Video dev artifact file store: fsynced staging, exclusive no-replace
 * publication (`MOVE_DEST_EXISTS` / `EEXIST`), and temp-file cleanup.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readdirSync, rmSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

const ROOT = () => lazyTempDataRoot('mv-dev-artifact-store-test-');
vi.mock('../../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot: ROOT }));

const realFsPromises = await vi.importActual('node:fs/promises');
const fsHooks = vi.hoisted(() => ({
  writeFile: null,
  copyFile: null,
  open: null,
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    writeFile: (...args) => (fsHooks.writeFile ? fsHooks.writeFile(...args) : actual.writeFile(...args)),
    copyFile: (...args) => (fsHooks.copyFile ? fsHooks.copyFile(...args) : actual.copyFile(...args)),
    open: (...args) => (fsHooks.open ? fsHooks.open(...args) : actual.open(...args)),
  };
});

const realNoReplaceMove = await vi.importActual('../../lib/noReplaceMove.js');
const moveHooks = vi.hoisted(() => ({ moveWithoutReplace: null }));
vi.mock('../../lib/noReplaceMove.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    moveWithoutReplace: (...args) => (moveHooks.moveWithoutReplace
      ? moveHooks.moveWithoutReplace(...args)
      : actual.moveWithoutReplace(...args)),
  };
});

const { MOVE_DEST_EXISTS } = await import('../../lib/noReplaceMove.js');
const {
  resolveDevArtifactFile,
  stageDevArtifactFile,
  writeDevArtifactFile,
} = await import('./devArtifactStore.js');

const PROJECT_ID = 'mv-store-test-1';
const ARTIFACT_ID = 'mvd-artifact-1';

beforeEach(() => {
  fsHooks.writeFile = null;
  fsHooks.copyFile = null;
  fsHooks.open = null;
  moveHooks.moveWithoutReplace = null;
  rmSync(join(ROOT(), 'music-video'), { recursive: true, force: true });
});
afterAll(cleanupTempDataRoots);

describe('devArtifactStore', () => {
  it('refuses to overwrite an existing v<N>.<ext> (EEXIST) and cleans up its staging file', async () => {
    const first = await writeDevArtifactFile({
      projectId: PROJECT_ID,
      artifactId: ARTIFACT_ID,
      version: 1,
      ext: 'html',
      buffer: Buffer.from('<h1>winner</h1>', 'utf8'),
    });
    const abs = resolveDevArtifactFile(first.file);
    expect(await readFile(abs, 'utf8')).toBe('<h1>winner</h1>');

    // Buffer collision
    await expect(writeDevArtifactFile({
      projectId: PROJECT_ID,
      artifactId: ARTIFACT_ID,
      version: 1,
      ext: 'html',
      buffer: Buffer.from('<h1>loser-buffer</h1>', 'utf8'),
    })).rejects.toMatchObject({ code: MOVE_DEST_EXISTS, cause: { code: 'EEXIST' } });
    expect(await readFile(abs, 'utf8')).toBe('<h1>winner</h1>');

    // Uploaded tempPath collision
    const uploadTmp = join(ROOT(), 'upload-collision.html');
    await writeFile(uploadTmp, '<h1>loser-upload</h1>', 'utf8');
    await expect(writeDevArtifactFile({
      projectId: PROJECT_ID,
      artifactId: ARTIFACT_ID,
      version: 1,
      ext: 'html',
      tempPath: uploadTmp,
    })).rejects.toMatchObject({ code: MOVE_DEST_EXISTS, cause: { code: 'EEXIST' } });
    expect(await readFile(abs, 'utf8')).toBe('<h1>winner</h1>');

    // No stray staging temp files left behind
    expect(readdirSync(join(ROOT(), 'music-video', PROJECT_ID, 'dev'))).toEqual([ARTIFACT_ID]);
    expect(readdirSync(join(ROOT(), 'music-video', PROJECT_ID, 'dev', ARTIFACT_ID))).toEqual(['v1.html']);
  });

  it('fsyncs staged buffer bytes before exclusive move and syncs the parent directory after', async () => {
    const events = [];
    fsHooks.writeFile = async (path, data, options) => {
      events.push(['writeFile', options?.flag, options?.flush]);
      return realFsPromises.writeFile(path, data, options);
    };
    moveHooks.moveWithoutReplace = async (from, to) => {
      events.push(['moveWithoutReplace']);
      return realNoReplaceMove.moveWithoutReplace(from, to);
    };
    fsHooks.open = async (path, flags) => {
      const handle = await realFsPromises.open(path, flags);
      const origSync = handle.sync.bind(handle);
      handle.sync = async () => {
        events.push(['dirSync', path]);
        return origSync();
      };
      return handle;
    };

    const written = await writeDevArtifactFile({
      projectId: PROJECT_ID,
      artifactId: ARTIFACT_ID,
      version: 1,
      ext: 'html',
      buffer: Buffer.from('durable-buffer', 'utf8'),
    });
    const abs = resolveDevArtifactFile(written.file);
    expect(await readFile(abs, 'utf8')).toBe('durable-buffer');
    expect(written.bytes).toBe(Buffer.byteLength('durable-buffer'));

    const expected = [
      ['writeFile', 'wx', true],
      ['moveWithoutReplace'],
      ...(process.platform === 'win32' ? [] : [['dirSync', join(ROOT(), 'music-video', PROJECT_ID, 'dev', ARTIFACT_ID)]]),
    ];
    expect(events).toEqual(expected);
  });

  it('fsyncs staged tempPath copy before exclusive move and syncs the parent directory after', async () => {
    const uploadTmp = join(ROOT(), 'upload-durable.html');
    await realFsPromises.writeFile(uploadTmp, 'durable-upload', 'utf8');
    const events = [];
    fsHooks.copyFile = async (src, dest, mode) => {
      events.push(['copyFile', mode]);
      return realFsPromises.copyFile(src, dest, mode);
    };
    fsHooks.open = async (path, flags) => {
      const handle = await realFsPromises.open(path, flags);
      const origSync = handle.sync.bind(handle);
      handle.sync = async () => {
        const label = path.endsWith('.tmp') ? 'fileSync' : 'dirSync';
        events.push([label]);
        return origSync();
      };
      return handle;
    };
    moveHooks.moveWithoutReplace = async (from, to) => {
      events.push(['moveWithoutReplace']);
      return realNoReplaceMove.moveWithoutReplace(from, to);
    };

    const written = await writeDevArtifactFile({
      projectId: PROJECT_ID,
      artifactId: ARTIFACT_ID,
      version: 1,
      ext: 'html',
      tempPath: uploadTmp,
    });
    expect(await readFile(resolveDevArtifactFile(written.file), 'utf8')).toBe('durable-upload');
    expect(written.bytes).toBe(Buffer.byteLength('durable-upload'));

    const expected = [
      ['copyFile', expect.any(Number)],
      ['fileSync'],
      ['moveWithoutReplace'],
      ...(process.platform === 'win32' ? [] : [['dirSync']]),
    ];
    expect(events).toEqual(expected);
  });

  it('cleans up partial staged temp file when staging fails', async () => {
    const failure = Object.assign(new Error('synthetic ENOSPC'), { code: 'ENOSPC' });
    fsHooks.writeFile = async (path, _data, options) => {
      await realFsPromises.writeFile(path, 'partial', options);
      throw failure;
    };

    await expect(stageDevArtifactFile({
      projectId: PROJECT_ID,
      buffer: Buffer.from('full', 'utf8'),
    })).rejects.toBe(failure);

    expect(readdirSync(join(ROOT(), 'music-video', PROJECT_ID, 'dev'))).toEqual([]);
  });
});
