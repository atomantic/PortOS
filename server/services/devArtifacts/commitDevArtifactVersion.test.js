import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createDevArtifactModel } from '../../lib/devArtifacts/devArtifactModel.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

const ROOT = () => lazyTempDataRoot('dev-artifact-transaction-');
vi.mock('../../lib/paths.js', async (original) => makePathsProxy(await original(), { dataRoot: ROOT }));

const { holdsBackupAssetPublication } = await import('../../lib/backupSnapshotBoundary.js');
const { commitDevArtifactVersion } = await import('./commitDevArtifactVersion.js');
const { createDevArtifactFileStore } = await import('./devArtifactFileStore.js');

const model = createDevArtifactModel({ kinds: [], statuses: [], types: {}, idPrefix: 'artifact-', noteIdPrefix: 'note-' });
const files = createDevArtifactFileStore({ root: 'development' });
const fileInput = { ownerId: 'owner', artifactId: 'artifact', version: 1, ext: 'html', buffer: Buffer.from('new bytes') };
const relativePath = 'development/owner/dev/artifact/v1.html';
const finalPath = () => files.resolveDevArtifactFile(relativePath);
const stagingDir = () => join(files.devArtifactRoot(), 'owner', 'dev');
const mutate = async (transform, { onCommitted }) => {
  const out = await transform({});
  if (!out.skipPersist) onCommitted(out);
  return out;
};

function commit(overrides = {}) {
  return commitDevArtifactVersion({
    files, model, artifactId: null, fileInput, mutate,
    update: (_current, saved) => saved,
    ...overrides,
  });
}

beforeEach(async () => {
  await rm(files.devArtifactRoot(), { recursive: true, force: true });
});
afterAll(cleanupTempDataRoots);

describe('commitDevArtifactVersion', () => {
  it('stages before the lock and holds backup admission through the record commit', async () => {
    const observedFiles = {
      ...files,
      stageDevArtifactFile: async (input) => {
        expect(holdsBackupAssetPublication()).toBe(true);
        return files.stageDevArtifactFile(input);
      },
    };
    const saved = await commit({
      files: observedFiles,
      mutate: async (transform, options) => {
        expect(holdsBackupAssetPublication()).toBe(true);
        expect(await readdir(stagingDir())).toEqual([expect.stringMatching(/^\.stage-/)]);
        const out = await mutate(transform, options);
        expect(await readFile(finalPath(), 'utf8')).toBe('new bytes');
        return out;
      },
    });
    expect(saved).toEqual({ file: relativePath, bytes: fileInput.buffer.length });
    expect(await readdir(stagingDir())).toEqual(['artifact']);
    expect(holdsBackupAssetPublication()).toBe(false);
  });

  it.each([true, false])('rolls back its own file on a pre-commit failure (upfront staging: %s)', async (stageUpfront) => {
    await expect(commit({
      stageUpfront,
      mutate: async (transform) => {
        await transform({});
        expect(await readFile(finalPath(), 'utf8')).toBe('new bytes');
        throw new Error('record write failed');
      },
    })).rejects.toThrow('record write failed');
    await expect(stat(finalPath())).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readdir(stagingDir())).toEqual(['artifact']);
  });

  it('preserves the file after the commit callback even when the mutator rejects', async () => {
    await expect(commit({
      mutate: async (transform, options) => {
        await mutate(transform, options);
        throw new Error('presentation failed');
      },
    })).rejects.toThrow('presentation failed');
    expect(await readFile(finalPath(), 'utf8')).toBe('new bytes');
  });

  it.each([true, false])('translates a destination collision and preserves existing bytes (upfront staging: %s)', async (stageUpfront) => {
    await mkdir(dirname(finalPath()), { recursive: true });
    await writeFile(finalPath(), 'existing bytes');
    await expect(commit({ stageUpfront })).rejects.toMatchObject({ status: 409, code: 'DEV_ARTIFACT_CONFLICT' });
    expect(await readFile(finalPath(), 'utf8')).toBe('existing bytes');
    expect(await readdir(stagingDir())).toEqual(['artifact']);
  });

  it('rejects a stale version under the lock and cleans up the staged file', async () => {
    await expect(commit({
      artifactId: fileInput.artifactId,
      mutate: (transform) => transform({
        devArtifacts: [{ id: fileInput.artifactId, versions: [{ version: 1 }] }],
      }),
    })).rejects.toMatchObject({ status: 409, code: 'DEV_ARTIFACT_CONFLICT' });
    expect(await readdir(stagingDir())).toEqual([]);
  });

  it('skips all file writes when the deferred guard fails under the lock', async () => {
    const update = vi.fn();
    await expect(commit({ stageUpfront: false, guard: () => false, update }))
      .resolves.toEqual({ project: {}, skipPersist: true });
    expect(update).not.toHaveBeenCalled();
    await expect(stat(stagingDir())).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
