/**
 * Prompt edits on a shot card (#24821): saved on Escape, sent before a render reads them,
 * live for the end-frame button, and never re-sent when a box is only focused.
 * Drives the real page through the shared scaffold in `test/musicVideoPageMocks.jsx`.
 */
import { describe, it, expect, beforeAll } from 'vitest';
// The scaffold registers the mocks, so it loads before any mocked module.
import {
  PROJECT_NO_CLIP,
  renderMV,
  showFrames,
  installMusicVideoPageHooks,
  savedSceneReplies,
} from '../../../test/musicVideoPageMocks.jsx';
import { screen, waitFor, fireEvent, act } from '@testing-library/react';
import { listMusicVideoProjects, renderMusicVideoSceneFrame, updateMusicVideoScene } from '../../../services/apiMusicVideo.js';
import { warmSceneCard } from '../../../test/sceneCardTestWarmup.jsx';
beforeAll(warmSceneCard, 30000);

installMusicVideoPageHooks();

const PROJECT = {
  ...PROJECT_NO_CLIP,
  id: 'mv-prompts',
  scenes: [{ sceneId: 's1', order: 0, prompt: 'waves', framePrompt: 'harbor at dawn', referenceImageId: null, videoHistoryId: null, takes: [] }],
};

const openShot = async (project = PROJECT) => {
  listMusicVideoProjects.mockResolvedValue([project]);
  await act(async () => { renderMV(`/music-video/${project.id}/produce/scene/s1`); });
  await showFrames();
};

describe('Music Video shot prompt saves (#24821)', () => {
  it('saves a typed frame prompt when Escape closes the shot', async () => {
    updateMusicVideoScene.mockImplementation(savedSceneReplies(PROJECT));
    await openShot();
    fireEvent.change(await screen.findByLabelText('Start frame prompt'), { target: { value: 'harbor at dusk' } });
    expect(updateMusicVideoScene).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(updateMusicVideoScene).toHaveBeenCalledWith('mv-prompts', 's1', { framePrompt: 'harbor at dusk' }, expect.anything()));
    expect(updateMusicVideoScene).toHaveBeenCalledTimes(1);
  });

  it('sends no save when a frame prompt is focused and left untouched', async () => {
    await openShot();
    for (const label of ['Start frame prompt', 'End frame prompt']) {
      const box = await screen.findByLabelText(label);
      fireEvent.focus(box);
      fireEvent.blur(box);
    }
    expect(updateMusicVideoScene).not.toHaveBeenCalled();
  });

  it('enables Generate end frame on the first typed character, before the box is left', async () => {
    await openShot();
    const generate = await screen.findByRole('button', { name: 'Generate end frame' });
    expect(generate).toBeDisabled();
    const box = screen.getByLabelText('End frame prompt');
    fireEvent.change(box, { target: { value: '   ' } });
    expect(generate).toBeDisabled();
    fireEvent.change(box, { target: { value: 'her head thrown back' } });
    expect(generate).toBeEnabled();
    fireEvent.change(box, { target: { value: '' } });
    expect(generate).toBeDisabled();
  });

  it('renders a frame only after the prompt edit it follows has saved', async () => {
    let finishSave;
    const reply = savedSceneReplies(PROJECT);
    updateMusicVideoScene.mockImplementationOnce((...args) => new Promise((resolve) => { finishSave = () => resolve(reply(...args)); }));
    await openShot();
    const box = await screen.findByLabelText('Start frame prompt');
    fireEvent.change(box, { target: { value: 'harbor at dusk' } });
    fireEvent.blur(box);
    fireEvent.click(screen.getByRole('button', { name: 'Generate frame' }));
    expect(updateMusicVideoScene).toHaveBeenCalledTimes(1);
    expect(renderMusicVideoSceneFrame).not.toHaveBeenCalled();
    await act(async () => finishSave());
    await waitFor(() => expect(renderMusicVideoSceneFrame).toHaveBeenCalledWith('mv-prompts', 's1', { slot: 'start' }, { silent: true }));
  });

  it('renders at once when no prompt save is in flight', async () => {
    await openShot();
    fireEvent.click(await screen.findByRole('button', { name: 'Generate frame' }));
    expect(renderMusicVideoSceneFrame).toHaveBeenCalledTimes(1);
  });
});
