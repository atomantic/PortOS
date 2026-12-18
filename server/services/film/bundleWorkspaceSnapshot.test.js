import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { withStagedBundleExport } from '../../lib/projectBundles/stagedBundleExport.js';
import { snapshotFilmWorkspace } from './bundleWorkspaceSnapshot.js';

const roots = [];
async function tree() {
  const root = await mkdtemp(join(tmpdir(), 'portos-film-workspace-snapshot-'));
  roots.push(root);
  return root;
}
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

it('snapshots every regular workspace file and empty directory without evaluating source', async () => {
  const root = await tree();
  await mkdir(join(root, 'src', 'empty'), { recursive: true });
  await mkdir(join(root, 'renders'));
  const source = 'throw new Error("must remain inert")';
  await writeFile(join(root, 'src', '.hidden.js'), source);
  await writeFile(join(root, 'renders', 'frame.png'), Buffer.from([137, 80, 78, 71]));
  await withStagedBundleExport(async ({ snapshot }) => {
    const result = await snapshotFilmWorkspace(root, snapshot);
    expect(result.directories).toEqual(['renders', 'src', 'src/empty']);
    expect(result.files.map(file => file.path)).toEqual(['renders/frame.png', 'src/.hidden.js']);
    expect(await readFile(result.files[1].stagedPath, 'utf8')).toBe(source);
    expect(await readFile(result.files[0].stagedPath)).toEqual(Buffer.from([137, 80, 78, 71]));
  });
});

it('refuses a symlink rather than exporting a partial workspace', async () => {
  const root = await tree();
  await writeFile(join(root, 'original'), 'example');
  await symlink('original', join(root, 'alias'));
  await withStagedBundleExport(async ({ snapshot }) => {
    await expect(snapshotFilmWorkspace(root, snapshot)).rejects.toMatchObject({ code: 'FILM_WORKSPACE_BUNDLE_EXPORT' });
  });
});


it('refuses a workspace changed while it is being snapshotted', async () => {
  const root = await tree();
  await writeFile(join(root, 'one.py'), '# one');
  await withStagedBundleExport(async ({ snapshot }) => {
    await expect(snapshotFilmWorkspace(root, async path => {
      const staged = await snapshot(path);
      await writeFile(join(root, 'two.py'), '# two');
      return staged;
    })).rejects.toMatchObject({ code: 'FILM_WORKSPACE_BUNDLE_EXPORT' });
  });
});

it('refuses filenames that cannot be restored portably', async () => {
  const root = await tree();
  await writeFile(join(root, 'bad:name.py'), '# source');
  await withStagedBundleExport(async ({ snapshot }) => {
    await expect(snapshotFilmWorkspace(root, snapshot)).rejects.toMatchObject({ code: 'FILM_WORKSPACE_BUNDLE_EXPORT' });
  });
});


it('refuses a file changed after its snapshot while another file is staged', async () => {
  const root = await tree();
  const first = join(root, 'a.py');
  await writeFile(first, '# first');
  await writeFile(join(root, 'b.py'), '# second');
  await withStagedBundleExport(async ({ snapshot }) => {
    await expect(snapshotFilmWorkspace(root, async path => {
      const staged = await snapshot(path);
      if (path.endsWith('/b.py')) await writeFile(first, '# changed later');
      return staged;
    })).rejects.toMatchObject({ code: 'FILM_WORKSPACE_BUNDLE_EXPORT' });
  });
});

it('bounds the requested workspace entry limit before walking the filesystem', async () => {
  const root = await tree();
  await expect(snapshotFilmWorkspace(root, async () => {}, { maxEntries: 16385 })).rejects.toMatchObject({ code: 'FILM_WORKSPACE_BUNDLE_EXPORT' });
});
