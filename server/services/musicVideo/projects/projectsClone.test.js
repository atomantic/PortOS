import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../../lib/mockPathsDataRoot.js';

vi.mock('../../../lib/paths.js', async original => makePathsProxy(await original(), { dataRoot: () => lazyTempDataRoot('mv-clone-test-') }));
vi.mock('../catalogLinks.js', () => ({ queueProjectCatalogLinkSync: vi.fn() }));
vi.mock('../blender/owner.js', async original => {
  const actual = await original();
  return { ...actual, writeBlenderSong: vi.fn(actual.writeBlenderSong) };
});
vi.mock('../../sharing/recordEvents.js', () => ({ emitRecordUpdated: vi.fn(), emitRecordDeleted: vi.fn(), autoSubscribeRecordToAllPeers: vi.fn(async () => {}) }));

const projects = await import('./projects.js');
const filmActions = await import('./projectFilmActions.js');
const file = await import('./projectsFile.js');
const { writeBlenderSong } = await import('../blender/owner.js');
const { blenderSrcDir, blenderSongFile, blenderWorkspaceDir } = await import('../../film/workspace.js');
const { musicVideoFilmOwner } = await import('../blender/owner.js');
const { emitRecordUpdated } = await import('../../sharing/recordEvents.js');
const { loadProductionRules, setProjectHouseRules } = await import('../../productionRules/store.js');
const { houseRulesOff } = await import('../../../lib/productionRules/houseRules.js');
const { shotCodeDir } = await import('../shotCodeStore.js');
afterAll(cleanupTempDataRoots);
beforeEach(() => vi.clearAllMocks());

async function sourceProject({ film = true } = {}) {
  const source = await projects.createProject({ name: 'Example film' });
  const { scenes: [scene] } = await projects.addProjectScenes(source.id, [{ prompt: 'Example shot' }]);
  await file.mutateProjectRecord(source.id, current => ({ project: { ...current, blender: {
    settings: { fps: 24 }, sceneMap: { example: scene.sceneId }, syncedAt: '2026-01-01T00:00:00.000Z', manifestHash: 'example-manifest',
  } } }));
  if (film) {
    await mkdir(blenderSrcDir(musicVideoFilmOwner(source.id)), { recursive: true });
    await writeFile(join(blenderSrcDir(musicVideoFilmOwner(source.id)), 'film.py'), '# Example film source');
    await writeFile(blenderSongFile(musicVideoFilmOwner(source.id)), JSON.stringify({ projectId: source.id }));
  }
  return projects.getProject(source.id);
}

describe('project clone film transaction', () => {
  it('copies a film and rewrites song context for the new project before announcing it', async () => {
    const source = await sourceProject();
    const clone = await filmActions.cloneProject(source.id);
    expect(clone.id).not.toBe(source.id);
    expect(await readFile(join(blenderSrcDir(musicVideoFilmOwner(clone.id)), 'film.py'), 'utf8')).toBe('# Example film source');
    expect(JSON.parse(await readFile(blenderSongFile(musicVideoFilmOwner(clone.id)), 'utf8'))).toMatchObject({ projectId: clone.id, title: clone.name });
    expect(clone.blender.sceneMap.example).toBe(clone.scenes[0].sceneId);
    expect(clone.blender.sceneMap.example).not.toBe(source.scenes[0].sceneId);
    expect(emitRecordUpdated).toHaveBeenLastCalledWith('musicVideoProject', clone.id);
  });

  it('keeps the house rules off in a new version of a video that renders without them', async () => {
    const source = await sourceProject({ film: false });
    const plain = await filmActions.cloneProject(source.id);
    await setProjectHouseRules(`music-video:${source.id}`, true);
    const clone = await filmActions.cloneProject(source.id);
    const rules = await loadProductionRules();
    expect(houseRulesOff(rules, `music-video:${clone.id}`)).toBe(true);
    expect(houseRulesOff(rules, `music-video:${plain.id}`)).toBe(false);
  });

  it('rejects and removes the copied film and live clone when rewriting its song fails', async () => {
    const source = await sourceProject();
    emitRecordUpdated.mockClear();
    writeBlenderSong.mockRejectedValueOnce(new Error('Synthetic song write failure'));
    await expect(filmActions.cloneProject(source.id)).rejects.toThrow('Synthetic song write failure');
    const clone = writeBlenderSong.mock.calls[0][0];
    expect(await projects.getProject(clone.id)).toBeNull();
    expect(await stat(blenderWorkspaceDir(musicVideoFilmOwner(clone.id))).catch(error => error.code)).toBe('ENOENT');
    expect(await readFile(join(blenderSrcDir(musicVideoFilmOwner(source.id)), 'film.py'), 'utf8')).toBe('# Example film source');
    expect(JSON.parse(await readFile(blenderSongFile(musicVideoFilmOwner(source.id)), 'utf8'))).toEqual({ projectId: source.id });
    expect(emitRecordUpdated).not.toHaveBeenCalled();
  });

  it("takes the shots' code to a new version as its own copy, but not to a footage adaptation", async () => {
    const source = await sourceProject({ film: false });
    const [{ sceneId }] = source.scenes, code = { files: ['scenes/s1/shot.py'], run: 'python shot.py', note: null };
    await projects.updateScene(source.id, sceneId, { code });
    await mkdir(join(shotCodeDir(source.id), 'scenes/s1'), { recursive: true });
    await writeFile(join(shotCodeDir(source.id), 'scenes/s1/shot.py'), '# Example shot');
    const { forkShotCodeVersion } = await import('../shotCodeVersions.js');
    const { scene: forked } = await forkShotCodeVersion(source.id, sceneId);
    const clone = await filmActions.cloneProject(source.id);
    const copied = join(shotCodeDir(clone.id), 'scenes/s1/shot.py');
    // Every version of it, with the files of the fork.
    expect(clone.scenes[0].code).toEqual(forked.code);
    expect(clone.scenes[0].code).toMatchObject({ version: { number: 2 }, versions: [code] });
    expect(await readFile(join(shotCodeDir(clone.id), forked.code.files[0], 'scenes/s1/shot.py'), 'utf8')).toBe('# Example shot');
    expect(await readFile(copied, 'utf8')).toBe('# Example shot');
    await writeFile(copied, '# Changed in the new version');
    expect(await readFile(join(shotCodeDir(source.id), 'scenes/s1/shot.py'), 'utf8')).toBe('# Example shot');

    const footage = await filmActions.cloneProject(source.id, { variant: 'video-generation' });
    expect(footage.scenes[0]).not.toHaveProperty('code');
    expect(await stat(shotCodeDir(footage.id)).catch(error => error.code)).toBe('ENOENT');
  });

  it('leaves no copied code behind when the new version fails', async () => {
    const source = await sourceProject();
    await mkdir(shotCodeDir(source.id), { recursive: true });
    await writeFile(join(shotCodeDir(source.id), 'shot.py'), '# Example shot');
    writeBlenderSong.mockRejectedValueOnce(new Error('Synthetic song write failure'));
    await expect(filmActions.cloneProject(source.id)).rejects.toThrow('Synthetic song write failure');
    expect(await stat(shotCodeDir(writeBlenderSong.mock.calls[0][0].id)).catch(error => error.code)).toBe('ENOENT');
    expect(await readFile(join(shotCodeDir(source.id), 'shot.py'), 'utf8')).toBe('# Example shot');
  });

  it('ignores caller-supplied clone ids and film-copy metadata when no film was copied', async () => {
    const source = await sourceProject({ film: false });
    const clone = await filmActions.cloneProject(source.id, { id: source.id, blenderFilm: true });
    expect(clone.id).not.toBe(source.id);
    expect(clone.blender).toEqual({ settings: source.blender.settings });
    expect((await projects.getProject(source.id)).blender.sceneMap).toEqual(source.blender.sceneMap);
  });
});
