/**
 * Drawing a shot from its code on the real page: the command the box shows is saved before it runs, and a fork the
 * server makes is on the page at once. SceneCode.test.jsx covers the section itself.
 */
import { describe, it, expect, beforeAll } from 'vitest';
// The scaffold registers the mocks, so it loads before any mocked module.
import {
  editResult, installMusicVideoPageHooks, PROJECT_NO_CLIP, renderProjectStage, savedSceneReplies,
} from '../../../test/musicVideoPageMocks.jsx';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { forkMusicVideoShotCode, listMusicVideoShotCode, renderMusicVideoShotCode, updateMusicVideoScene } from '../../../services/apiMusicVideo.js';
import { warmSceneCard } from '../../../test/sceneCardTestWarmup.jsx';
beforeAll(warmSceneCard, 30000);

installMusicVideoPageHooks();

const SCENE = {
  sceneId: 's1', order: 0, prompt: 'waves', referenceImageId: null, videoHistoryId: null, takes: [],
  code: { files: ['scenes/s1/'], run: './draw {out}', note: null },
};
const PROJECT = { ...PROJECT_NO_CLIP, id: 'mv-code', scenes: [SCENE] };

const listed = (...paths) => listMusicVideoShotCode.mockResolvedValue({ files: paths.map((path) => ({ path, bytes: 4, revision: '1' })) });
const openCode = async () => {
  listed('scenes/s1/shot.py');
  await renderProjectStage(PROJECT, 'produce', 's1');
  const section = within(await screen.findByTestId('shot-group-code'));
  await section.findByRole('button', { name: /^scenes\/s1\// });
  return section;
};

describe('drawing a Music Video shot from its code', () => {
  it('saves the command typed just before Render, and runs that one', async () => {
    let finishSave;
    const reply = savedSceneReplies(PROJECT);
    updateMusicVideoScene.mockImplementationOnce((...args) => new Promise((resolve) => { finishSave = () => resolve(reply(...args)); }));
    renderMusicVideoShotCode.mockResolvedValue({ job: { id: 'job-1', sceneId: 's1', version: 'v1', status: 'queued', progress: null } });
    const section = await openCode();
    const box = section.getByLabelText('How to run it');
    fireEvent.change(box, { target: { value: './draw --fast {out}' } });
    fireEvent.blur(box);
    fireEvent.click(section.getByRole('button', { name: 'Render' }));
    expect(updateMusicVideoScene).toHaveBeenCalledWith('mv-code', 's1', { code: { run: './draw --fast {out}' } }, expect.anything());
    expect(renderMusicVideoShotCode).not.toHaveBeenCalled();
    await act(async () => finishSave());
    await waitFor(() => expect(renderMusicVideoShotCode).toHaveBeenCalledWith('mv-code', 's1', './draw --fast {out}', { silent: true }));
    expect(await section.findByText('Waiting for its turn')).toBeInTheDocument();
  });

  it('runs nothing when the command could not be saved', async () => {
    updateMusicVideoScene.mockRejectedValueOnce(new Error('disk full'));
    const section = await openCode();
    const box = section.getByLabelText('How to run it');
    fireEvent.change(box, { target: { value: './draw --fast {out}' } });
    fireEvent.blur(box);
    await act(async () => { fireEvent.click(section.getByRole('button', { name: 'Render' })); });
    await waitFor(() => expect(section.getByRole('button', { name: 'Render' })).toBeEnabled());
    expect(renderMusicVideoShotCode).not.toHaveBeenCalled();
  });

  it('shows a fork the server made, with its files', async () => {
    const forked = { ...SCENE, code: { ...SCENE.code, files: ['shot-versions/s1-v2-1a2b/'], version: { id: 's1-v2-1a2b', number: 2, from: 'v1' }, versions: [SCENE.code] } };
    forkMusicVideoShotCode.mockResolvedValue({ scene: forked, edit: editResult([forked], ['s1'], { updatedAt: PROJECT.updatedAt ?? null }) });
    const section = await openCode();
    listed('scenes/s1/shot.py', 'shot-versions/s1-v2-1a2b/scenes/s1/shot.py');
    await act(async () => { fireEvent.click(section.getByRole('button', { name: 'Fork Version 1' })); });
    expect(forkMusicVideoShotCode).toHaveBeenCalledWith('mv-code', 's1', expect.anything());
    expect(await section.findByRole('button', { name: 'Version 2 is in use' })).toBeInTheDocument();
    expect(section.getByRole('button', { name: /^Files of Version 2/ })).toBeInTheDocument();
    expect(section.getByText('Version 2 is not drawn yet.')).toBeInTheDocument();
  });
});
