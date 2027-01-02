/**
 * Music Video page suite for the Editor page: the shots on a timeline under the player, opening a shot in place.
 * Drives the real page through the shared scaffold in `test/musicVideoPageMocks.jsx`.
 */
import { describe, it, expect, vi } from 'vitest';
// The scaffold registers the mocks, so it loads before any mocked module.
import {
  LocationProbe, NavTo, editResult, installMusicVideoPageHooks, closeShotButton, draftExcerptPreview, finalRenderPreview, locationReadout, modalDialog, nextShotButton,
  previewPanel, previewSourceField, projectSelect, renderMV, PROJECT_WITH_CLIP, PROJECT_ANALYZED, inertAround, exportProjectBundleItem, projectActionsButton,
  projectActionsMenu, projectSettingsItem,
} from '../../../test/musicVideoPageMocks.jsx';
import { screen, fireEvent, within, act, waitFor } from '@testing-library/react';
import { getMusicVideoProject, listMusicVideoProjects, removeMusicVideoSongRange, renderMusicVideoExcerpt, splitMusicVideoAudioLayer, undoMusicVideoBoardEdit, updateMusicVideoProject, updateMusicVideoScene, uploadMusicVideoAudioLayer } from '../../../services/apiMusicVideo.js';
import toast from '../../ui/Toast';
import { filmLookPreset } from '../../../lib/filmLook.js';
import { locator } from '../../../test/locator.js';

const effectsRegion = locator('Role', 'region', { name: 'Effects' });
const timelineRegion = locator('Role', 'region', { name: 'Timeline' });
const loopRangeButton = locator('Role', 'button', { name: 'Loop Range' }, timelineRegion);
const recordButton = locator('Role', 'button', { name: 'Record' }, timelineRegion);
const undoSplitAudioLayerButton = locator('Role', 'button', { name: 'Undo split audio layer' }, timelineRegion);

// The effects library's canvas thumbnails need a real 2D context.
vi.mock('../../../../../server/lib/musicVideo/musicVideoGlitchCanvas.js', () => ({ createMusicVideoGlitchPainter: () => () => {} }));

installMusicVideoPageHooks();

const PROJECT = {
  ...PROJECT_WITH_CLIP,
  audioAnalysis: { ...PROJECT_ANALYZED.audioAnalysis, durationSec: 12 },
  scenes: [
    { sceneId: 's2', order: 1, startSec: 4, endSec: 12, prompt: 'Wide on the rink' },
    { sceneId: 's1', order: 0, startSec: 0, endSec: 4, prompt: 'Close on the skates', referenceImageId: 'frame-a.png', videoHistoryId: 'test-clip' },
  ],
};
const renderAt = (path) => renderMV(path, <><LocationProbe /><NavTo to="/music-video/mv-1/editor?play=excerpt:fixture" /><NavTo to="/music-video/mv-2/editor" /></>);

const songClock = (container) => container.querySelector('[data-song-clock]');

describe('MusicVideo editor page', () => {
  // Uniquely catches the editor losing its own route for the open shot: a tapped clip must open the
  // shot's card on the editor (not send the director to Shots), and closing it must come back here.
  it('opens a tapped clip in the editor, keeps the timeline, and closes back to the editor', async () => {
    listMusicVideoProjects.mockResolvedValue([PROJECT]);
    renderAt('/music-video/mv-1/editor');
    const heading = await screen.findByRole('heading', { level: 2, name: PROJECT.name });
    const header = within(heading.closest('header'));
    expect(projectSelect.get(header)).toHaveValue(PROJECT.id);
    projectActionsButton.click(header);
    const menu = projectActionsMenu.get();
    expect(exportProjectBundleItem.get(within(menu))).toBeEnabled();
    expect(projectSettingsItem.get(within(menu))).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(await header.findByRole('button', { name: 'Editor layout' })).toBeInTheDocument();
    const timeline = await timelineRegion.find();
    const clips = within(within(timeline).getByRole('group', { name: 'Shots' })).getAllByRole('button');
    expect(clips.map((clip) => clip.getAttribute('data-scene-id'))).toEqual(['s1', 's2']);
    expect(modalDialog.query()).not.toBeInTheDocument();

    await act(async () => { fireEvent.click(clips[1]); });
    expect(locationReadout.get()).toHaveTextContent('/music-video/mv-1/editor/scene/s2');
    // The shot opens in the slide-in drawer over the editor; the timeline keeps the page.
    const shot = screen.getByRole('dialog', { name: 'Shot 2' });
    await waitFor(() => expect(closeShotButton.get(within(shot))).toBeInTheDocument());
    expect(inertAround(timeline)).toHaveAttribute('aria-hidden', 'true');
    expect(clips[1]).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Editor', { selector: 'h3' })).toBeInTheDocument();

    await act(async () => { closeShotButton.click(within(shot)); });
    expect(locationReadout.get()).toHaveTextContent(/\/music-video\/mv-1\/editor$/);
    expect(modalDialog.query()).not.toBeInTheDocument();
    expect(timelineRegion.get()).toBeInTheDocument();
  });

  it('moves the playhead on timeline next/previous shot buttons without opening the shot drawer', async () => {
    listMusicVideoProjects.mockResolvedValue([PROJECT]);
    renderAt('/music-video/mv-1/editor');
    const timeline = await timelineRegion.find();
    const next = within(timeline).getByRole('button', { name: 'Next shot on timeline' });
    const previous = within(timeline).getByRole('button', { name: 'Previous shot on timeline' });
    await waitFor(() => expect(next).toBeEnabled());

    await act(async () => { fireEvent.click(next); });
    expect(modalDialog.query()).not.toBeInTheDocument();
    expect(locationReadout.get()).toHaveTextContent(/\/music-video\/mv-1\/editor$/);
    await waitFor(() => expect(previous).toBeEnabled());

    await act(async () => { fireEvent.click(previous); });
    expect(modalDialog.query()).not.toBeInTheDocument();
    expect(locationReadout.get()).toHaveTextContent(/\/music-video\/mv-1\/editor$/);
  });

  it('opens the docked Shot inspector tab and launches the Shot Studio drawer from it', async () => {
    listMusicVideoProjects.mockResolvedValue([PROJECT]);
    renderAt('/music-video/mv-1/editor');
    await timelineRegion.find();

    await act(async () => { fireEvent.click(screen.getByRole('tab', { name: 'Shot' })); });
    const openStudio = await screen.findByRole('button', { name: 'Open Shot Studio' });
    await act(async () => { fireEvent.click(openStudio); });

    const shotDialog = await screen.findByRole('dialog', { name: 'Shot 1' });
    expect(shotDialog).toBeInTheDocument();
  });

  it('reflows at the stage width and keeps the same preview mounted', async () => {
    const observers = new Map();
    vi.stubGlobal('ResizeObserver', vi.fn(function observer(callback) {
      return {
        observe: (element) => observers.set(element, callback),
        disconnect: () => {
          for (const [element, registered] of observers) {
            if (registered === callback) observers.delete(element);
          }
        },
      };
    }));
    try {
      listMusicVideoProjects.mockResolvedValue([{
        ...PROJECT, excerpts: [{ id: 'fixture', startSec: 2, endSec: 9, status: 'complete', filename: 'fixture.mp4' }],
      }]);
      renderAt('/music-video/mv-1/editor?play=excerpt:fixture');
      const video = await draftExcerptPreview.find();
      const preview = previewPanel.get();
      const timeline = timelineRegion.get();
      const stage = [...observers.keys()].find((element) => element.parentElement?.role === 'tabpanel' &&
        element.contains(preview) && element.contains(timeline));
      expect(stage).toBeDefined();
      const resizeStage = (width) => act(() => observers.get(stage)([{ target: stage, contentRect: { width } }]));

      resizeStage(899);
      expect(effectsRegion.query()).not.toBeInTheDocument();
      resizeStage(900);
      const effects = effectsRegion.get();
      expect(effects).not.toHaveClass('w-[24rem]');
      expect(preview.parentElement).not.toHaveClass('min-w-[20rem]');
      expect(draftExcerptPreview.get()).toBe(video);

      resizeStage(320);
      expect(effects).not.toBeInTheDocument();
      expect(draftExcerptPreview.get()).toBe(video);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('starts at picture zero and seeks both ways across the cue with the same shot open in the drawer', async () => {
    const opening = [8, 3, 3.5, 4.5].map((durationSec, order) => ({
      sceneId: 'opening-' + order, order, preMusic: { durationSec }, startSec: null, endSec: null,
      referenceImageId: 'opening-' + order + '.png',
    }));
    const fixture = { ...PROJECT, scenes: [...opening, ...PROJECT.scenes] };
    listMusicVideoProjects.mockResolvedValue([fixture]);
    const { container } = renderAt('/music-video/mv-1/editor');
    const timeline = await timelineRegion.find();
    const clips = within(within(timeline).getByRole('group', { name: 'Shots' })).getAllByRole('button');
    const readout = screen.getByLabelText('Playhead time');
    await waitFor(() => expect(clips[0]).toHaveAttribute('aria-current', 'true'));
    expect(readout).toHaveTextContent('0:00.00');
    expect(screen.getByText('Shot 1 / 6')).toBeVisible();
    expect(songClock(container).dataset.songClock).toBe('-19');
    const next = within(timeline).getByRole('button', { name: 'Next shot on timeline' });
    for (const time of ['0:08.00', '0:11.00', '0:14.50', '0:19.00']) {
      fireEvent.click(next);
      await waitFor(() => expect(readout).toHaveTextContent(time));
    }
    expect(songClock(container).currentTime).toBe(0);
    expect(screen.getByText('Shot 5 / 6')).toBeVisible();
    fireEvent.click(within(timeline).getByRole('button', { name: 'Previous shot on timeline' }));
    await waitFor(() => expect(readout).toHaveTextContent('0:14.50'));
    expect(songClock(container).currentTime).toBe(14.5);
    fireEvent.click(clips[1]);
    const shot = await screen.findByRole('dialog', { name: 'Cold open 2' });
    expect(await within(shot).findByText(/0:08.00–0:11.00/)).toBeVisible();
    expect(songClock(container).currentTime).toBe(8);
    expect(locationReadout.get()).toHaveTextContent('/editor/scene/opening-1');
  });

  it('seeks and loops a final using the file offset while displaying current film time', async () => {
    const lead = 49 / 24;
    const fixture = {
      ...PROJECT, renderHistoryId: 'fixture-final',
      scenes: [...PROJECT.scenes, { sceneId: 'lead', order: -1, preMusic: { durationSec: 3 }, prompt: 'Cold open' }],
    };
    listMusicVideoProjects.mockResolvedValue([fixture]);
    renderAt('/music-video/mv-1/editor');
    await screen.findByRole('option', { name: 'Final render' });
    fireEvent.change(previewSourceField.get(), { target: { value: 'final' } });
    const video = await finalRenderPreview.find();
    Object.defineProperties(video, {
      readyState: { value: 4, configurable: true },
      duration: { value: 15, configurable: true },
    });
    fireEvent.loadedMetadata(video);
    const playhead = screen.getByLabelText('Playhead time');
    const group = screen.getByRole('group', { name: 'In/out range' });
    const next = nextShotButton.get();
    fireEvent.click(next); // Skip the cold open to the song's first shot.
    fireEvent.click(next);
    expect(video.currentTime).toBeCloseTo(lead + 4, 5);
    await waitFor(() => expect(playhead).toHaveTextContent('0:07.00'));
    fireEvent.click(within(group).getByRole('button', { name: 'Set In' }));
    video.currentTime = lead + 5;
    await waitFor(() => expect(playhead).toHaveTextContent('0:08.00'));
    fireEvent.click(within(group).getByRole('button', { name: 'Set Out' }));
    const loop = loopRangeButton.get(within(group));
    await waitFor(() => expect(loop).toBeEnabled());
    fireEvent.click(loop);
    Object.defineProperty(video, 'paused', { value: false, configurable: true });
    video.currentTime = lead + 5.2;
    await waitFor(() => expect(video.currentTime).toBeCloseTo(lead + 4, 5));
  });

  it('sends the song seconds for the displayed film range from an offset preview and shares the render slot with Review', async () => {
    const fixture = {
      ...PROJECT,
      excerpts: [{ id: 'fixture', startSec: 2, endSec: 9, status: 'complete', filename: 'fixture.mp4' }],
      scenes: [...PROJECT.scenes, { sceneId: 'lead', order: -1, preMusic: { durationSec: 3 }, prompt: 'Cold open' }],
    };
    listMusicVideoProjects.mockResolvedValue([fixture, { ...PROJECT, id: 'mv-2', name: 'Second project' }]);
    renderAt('/music-video/mv-1/editor?play=excerpt:fixture');
    const video = await draftExcerptPreview.find();
    const playhead = screen.getByLabelText('Playhead time');
    await waitFor(() => expect(playhead).toHaveTextContent('0:05.00'));
    const setIn = screen.getByRole('button', { name: 'Set In' });
    const setOut = screen.getByRole('button', { name: 'Set Out' });
    const clear = screen.getByRole('button', { name: 'Clear Range' });
    const renderDraft = screen.getByRole('button', { name: 'Render Draft' });
    const loop = loopRangeButton.get();
    expect(renderDraft).toBeDisabled();
    fireEvent.click(setIn);
    fireEvent.click(setOut);
    expect(screen.getByText('Set In before Out and keep both points on the timeline.')).toBeInTheDocument();
    fireEvent.click(clear);
    expect(screen.queryByRole('slider', { name: 'In point' })).not.toBeInTheDocument();
    fireEvent.click(setIn);

    video.currentTime = 4.125;
    await waitFor(() => expect(playhead).toHaveTextContent('0:09.13'));
    fireEvent.click(setOut);
    const marker = screen.getByRole('slider', { name: 'Out point' });
    fireEvent.keyDown(marker, { key: 'ArrowRight', shiftKey: true });
    expect(marker).toHaveAttribute('aria-valuetext', '0:10.125');
    expect(screen.getByText('In 0:05.000 · Out 0:10.125 · 5.125s')).toBeInTheDocument();
    expect(loop).toHaveAttribute('aria-pressed', 'false');
    await waitFor(() => expect(loop).toBeEnabled());
    fireEvent.click(loop);

    let finishKickoff;
    renderMusicVideoExcerpt.mockImplementationOnce(() => new Promise((resolve) => { finishKickoff = resolve; }));
    fireEvent.click(renderDraft);
    expect(renderMusicVideoExcerpt).toHaveBeenCalledWith('mv-1', { startSec: 2, endSec: 7.125 }, { silent: true });
    expect(renderDraft).toBeDisabled();
    await act(async () => finishKickoff({ jobId: 'draft-job' }));
    expect(screen.getByText('Rendering draft · 0%')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('link', { name: 'View drafts in Review' }));
    expect(await screen.findByRole('button', { name: 'Render excerpt' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'go-/music-video/mv-1/editor?play=excerpt:fixture' }));
    expect(await screen.findByText('In 0:05.000 · Out 0:10.125 · 5.125s')).toBeInTheDocument();
    expect(loopRangeButton.get()).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'go-/music-video/mv-2/editor' }));
    await screen.findByRole('heading', { level: 2, name: 'Second project' });
    expect(loopRangeButton.get()).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: 'Clear Range' })).toBeDisabled();
    expect(screen.queryByRole('slider', { name: 'In point' })).not.toBeInTheDocument();
    expect(renderMusicVideoExcerpt).toHaveBeenCalledTimes(1);
  });

  it('removes the selected shots from the song after saying what goes and what moves', async () => {
    listMusicVideoProjects.mockResolvedValue([PROJECT]);
    removeMusicVideoSongRange
      .mockResolvedValueOnce({ basis: 'basis-1', removedSec: 4, canApply: true, blockers: [], newTakes: [],
        shots: [{ sceneId: 's1', change: 'removed' }, { sceneId: 's2', change: 'moved' }, { sceneId: 's3', change: 'moved' }],
        lines: { removed: 1, trimmed: 0 }, layers: { moved: 6, removed: 0, split: 0 } })
      .mockResolvedValueOnce({ project: { ...PROJECT, trackRenderId: 'render-1', scenes: PROJECT.scenes.slice(0, 1) }, cut: { label: 'Before removing 0:00.0 to 0:04.0' } });
    renderMV('/music-video/mv-1/editor');
    const group = await screen.findByRole('group', { name: 'In/out range' });
    const remove = () => within(group).getByRole('button', { name: 'Remove and close the gap' });
    expect(remove()).toBeDisabled();
    fireEvent.click(within(group).getByRole('button', { name: 'Select Shot' }));
    const [startSec, endSec] = [0, 4];
    fireEvent.click(remove());
    expect(await within(group).findByText('Removes 1 shot, 1 lyric line, 4.0 s. 2 shots and 6 sound layers move.')).toBeInTheDocument();
    expect(removeMusicVideoSongRange).toHaveBeenLastCalledWith('mv-1', { startSec, endSec, preview: true }, { silent: true });
    fireEvent.click(within(group).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Removed 4.0 s. The previous edit is saved as the cut “Before removing 0:00.0 to 0:04.0”.'));
    expect(removeMusicVideoSongRange).toHaveBeenLastCalledWith('mv-1', { startSec, endSec, basis: 'basis-1' }, { silent: true });
    expect(within(group).getByText('In — · Out —')).toBeInTheDocument();
  });

  it('says why a range cannot be removed', async () => {
    listMusicVideoProjects.mockResolvedValue([PROJECT]);
    removeMusicVideoSongRange.mockResolvedValue({ basis: 'basis-1', canApply: false, blockers: ['Wait for active production to finish.'] });
    renderMV('/music-video/mv-1/editor');
    const group = await screen.findByRole('group', { name: 'In/out range' });
    fireEvent.click(within(group).getByRole('button', { name: 'Select Shot' }));
    fireEvent.click(within(group).getByRole('button', { name: 'Remove and close the gap' }));
    expect(await within(group).findByRole('alert')).toHaveTextContent('Wait for active production to finish.');
    expect(within(group).queryByRole('button', { name: 'Remove' })).not.toBeInTheDocument();
    // The next shot touches the range, so selecting it adds it and drops what was said of the shorter range.
    fireEvent.click(nextShotButton.get());
    await waitFor(() => expect(screen.getByLabelText('Playhead time')).toHaveTextContent('0:04.00'));
    fireEvent.click(within(group).getByRole('button', { name: 'Select Shot' }));
    expect(within(group).getByText('In 0:00.000 · Out 0:12.000 · 12.000s')).toBeInTheDocument();
    expect(within(group).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('edits whole-video and playhead-shot Film Look on the full editor with live playhead frame previews', async () => {
    const observers = new Map();
    vi.stubGlobal('ResizeObserver', vi.fn(function observer(callback) {
      return {
        observe: (element) => observers.set(element, callback),
        disconnect: () => {
          for (const [element, registered] of observers) {
            if (registered === callback) observers.delete(element);
          }
        },
      };
    }));
    const toDataURL = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/jpeg;base64,PLAYHEADFRAME');
    try {
      updateMusicVideoProject.mockImplementation(async (_id, patch) => ({
        edit: editResult(PROJECT.scenes, [], { updatedAt: '2026-02-01T00:00:00.000Z', project: patch }),
      }));
      updateMusicVideoScene.mockImplementation(async (_id, sceneId, patch) => ({
        ...PROJECT,
        scenes: PROJECT.scenes.map((scene) => (scene.sceneId === sceneId ? { ...scene, ...patch } : scene)),
      }));
      listMusicVideoProjects.mockResolvedValue([{
        ...PROJECT,
        excerpts: [{ id: 'fixture', startSec: 0, endSec: 12, status: 'complete', filename: 'fixture.mp4' }],
      }]);
      renderAt('/music-video/mv-1/editor?play=excerpt:fixture');
      const video = await draftExcerptPreview.find();
      Object.defineProperties(video, {
        readyState: { value: 4, configurable: true },
        videoWidth: { value: 1280, configurable: true },
        videoHeight: { value: 720, configurable: true },
      });

      const preview = previewPanel.get();
      const timeline = timelineRegion.get();
      const stage = [...observers.keys()].find((element) => element.parentElement?.role === 'tabpanel'
        && element.contains(preview) && element.contains(timeline));
      expect(stage).toBeDefined();
      await act(async () => { observers.get(stage)([{ target: stage, contentRect: { width: 1024 } }]); });

      // Switch the full-editor sidebar from Effects to Film Look.
      fireEvent.click(screen.getByRole('tab', { name: /Film Look/ }));
      const lookRegion = screen.getByRole('region', { name: 'Film look' });
      expect(within(lookRegion).getByTestId('film-look-image')).toHaveAttribute('src', 'data:image/jpeg;base64,PLAYHEADFRAME');
      // Preset preview tiles also render over the live playhead frame instead of a static stand-in.
      const kodakBtn = within(lookRegion).getByRole('button', { name: 'Kodak Vision3 500T' });
      expect(kodakBtn.querySelector('img')).toHaveAttribute('src', 'data:image/jpeg;base64,PLAYHEADFRAME');

      // Apply a film stock preset to the whole video from the full editor.
      fireEvent.click(kodakBtn);
      const vision500t = filmLookPreset('kodak-vision3-500t');
      await waitFor(() => expect(updateMusicVideoProject).toHaveBeenCalledWith('mv-1', { filmLook: vision500t }, expect.objectContaining({ silent: true })));
      expect(screen.getByRole('tab', { name: /Film Look/ })).toHaveTextContent('On');

      // Toggle live Film Look preview on the editor player.
      const liveBtn = within(lookRegion).getByRole('button', { name: 'Live on player' });
      const initialPressed = liveBtn.getAttribute('aria-pressed');
      fireEvent.click(liveBtn);
      expect(liveBtn).toHaveAttribute('aria-pressed', initialPressed === 'true' ? 'false' : 'true');

      // Override the shot at the playhead directly from the Film Look tab.
      const shotSelect = within(lookRegion).getByRole('combobox', { name: 'Film look' });
      fireEvent.change(shotSelect, { target: { value: 'super8-trix' } });
      await waitFor(() => expect(updateMusicVideoScene).toHaveBeenCalledWith('mv-1', 's1', { filmLook: filmLookPreset('super8-trix') }, expect.objectContaining({ silent: true })));

      // Tapping an in-shot effects lane on the timeline switches the sidebar straight back to Effects.
      const inShotLane = within(timeline).getByRole('button', { name: /In-shot effects of Shot 1/ });
      fireEvent.click(inShotLane);
      expect(screen.getByRole('tab', { name: 'Effects' })).toHaveAttribute('aria-selected', 'true');
      expect(effectsRegion.get()).toBeVisible();
    } finally {
      toDataURL.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  describe('board undo and audio layer edits', () => {
    const VOICE = { id: 'layer-1', filename: 'music-example.wav', label: 'sky line', startSec: 4, durationSec: 2, volume: 1, muted: false };
    const UNDO = { count: 1, label: 'split audio layer' };
    const withUndo = { ...PROJECT, audioLayers: [VOICE], boardUndo: UNDO };

    it('auditions a saved mute without a write and confirms before removing the layer', async () => {
      listMusicVideoProjects.mockResolvedValue([{ ...PROJECT, audioLayers: [{ ...VOICE, muted: true }] }]);
      const { container } = renderAt('/music-video/mv-1/editor?play=animatic');
      const solo = await screen.findByRole('button', { name: 'Solo sky line' });
      const song = songClock(container);
      fireEvent.click(solo);
      expect(song.muted).toBe(true);
      expect(solo).toHaveAttribute('aria-pressed', 'true');
      fireEvent.click(solo);
      expect(song.muted).toBe(false);
      expect(screen.getByLabelText('Unmute sky line')).toHaveAttribute('aria-pressed', 'true');
      fireEvent.click(screen.getByLabelText('Remove sky line'));
      expect(updateMusicVideoProject).not.toHaveBeenCalled();
      fireEvent.click(screen.getByLabelText('Confirm remove sky line'));
      await waitFor(() => expect(updateMusicVideoProject).toHaveBeenCalledWith('mv-1', { audioLayers: [] }, expect.anything()));
    });

    // A phone shows only the name, so the name has to lead to every sound control of the layer.
    it('lays a row\'s sound controls out from its name, with the level panel among them', async () => {
      listMusicVideoProjects.mockResolvedValue([{ ...PROJECT, audioLayers: [VOICE] }]);
      renderAt('/music-video/mv-1/editor?play=animatic');
      const name = await screen.findByRole('button', { name: 'Sound controls for sky line' });
      expect(name).toHaveAttribute('aria-expanded', 'false');
      fireEvent.click(name);
      expect(name).toHaveAttribute('aria-expanded', 'true');
      for (const label of ['Mute sky line', 'Solo sky line', 'Remove sky line']) expect(screen.getByRole('button', { name: label })).toBeInTheDocument();
      fireEvent.pointerDown(document.body);
      expect(name).toHaveAttribute('aria-expanded', 'false');
      fireEvent.click(name);
      fireEvent.click(screen.getByRole('button', { name: 'Level and settings for sky line' }));
      expect(screen.getByRole('region', { name: 'Audio layer sky line' })).toBeInTheDocument();
      expect(name).toHaveAttribute('aria-expanded', 'false');
    });

    it('opens voice controls from the track name and saves enhancement only on the layer', async () => {
      listMusicVideoProjects.mockResolvedValue([{ ...PROJECT, audioLayers: [VOICE] }]);
      renderAt('/music-video/mv-1/editor?play=animatic');
      fireEvent.click(await screen.findByRole('button', { name: 'Adjust level for sky line' }));
      const mixer = within(screen.getByRole('region', { name: 'Audio layer sky line' }));
      expect(mixer.getByRole('slider', { name: /^Gain/ })).toBeVisible();
      fireEvent.click(mixer.getByRole('checkbox', { name: 'Enhance voice' }));
      await waitFor(() => expect(updateMusicVideoProject).toHaveBeenCalledWith('mv-1', expect.objectContaining({
        audioLayers: [expect.objectContaining({ id: VOICE.id, voiceEnhance: true })],
      }), expect.anything()));
    });

    it('cancels a pending microphone request and stops the stream even if permission arrives late', async () => {
      listMusicVideoProjects.mockResolvedValue([PROJECT]);
      const { container } = renderAt('/music-video/mv-1/editor?play=animatic');
      const timeline = within(await timelineRegion.find());
      const record = recordButton.get(timeline);
      const song = songClock(container);
      const mic = Promise.withResolvers();
      const stop = vi.fn();
      const recorder = vi.fn();
      vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: () => mic.promise } });
      vi.stubGlobal('MediaRecorder', recorder);
      vi.stubGlobal('OfflineAudioContext', vi.fn());
      try {
        fireEvent.click(record);
        expect(song.muted).toBe(true);
        const cancel = timeline.getByRole('button', { name: 'Cancel recording on timeline' });
        expect(cancel).toBe(record);
        expect(inertAround(cancel)).toBeNull();
        fireEvent.click(cancel);
        expect(recordButton.get(timeline)).toBe(record);
        expect(song.muted).toBe(false);
        await act(async () => mic.resolve({ getTracks: () => [{ stop }] }));
        expect(stop).toHaveBeenCalledTimes(1);
        expect(recorder).not.toHaveBeenCalled();
        expect(uploadMusicVideoAudioLayer).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('records only while the preview runs silently, releases the mic and keeps the take through a failed save', async () => {
      listMusicVideoProjects.mockResolvedValue([PROJECT]);
      const { container } = renderAt('/music-video/mv-1/editor?play=animatic');
      const timeline = within(await timelineRegion.find());
      const record = recordButton.get(timeline);
      const song = songClock(container);
      let paused = true;
      Object.defineProperties(song, {
        readyState: { value: 4 }, paused: { get: () => paused },
        play: { value: async () => { paused = false; } }, pause: { value: () => { paused = true; } },
      });
      song.currentTime = 3.125;
      const stop = vi.fn();
      const getUserMedia = vi.fn().mockResolvedValue({ getTracks: () => [{ stop }] });
      const start = vi.fn();
      vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
      vi.stubGlobal('MediaRecorder', function Recorder() {
        this.state = 'inactive';
        this.start = () => { start(song.muted, song.paused); this.state = 'recording'; };
        this.stop = () => {
          this.state = 'inactive';
          this.ondataavailable({ data: new Blob(['audio']) });
          queueMicrotask(() => this.onstop());
        };
      });
      vi.stubGlobal('OfflineAudioContext', function Decoder() {
        this.decodeAudioData = async () => ({ numberOfChannels: 1, sampleRate: 48000, length: 2, getChannelData: () => [0, 0.5] });
      });
      try {
        expect(getUserMedia).not.toHaveBeenCalled();
        fireEvent.click(record);
        const stopRecording = await timeline.findByRole('button', { name: 'Stop recording on timeline' });
        expect(stopRecording).toBe(record);
        expect(inertAround(stopRecording)).toBeNull();
        expect(inertAround(songClock(container))).not.toBeNull();
        expect(inertAround(timeline.getByRole('slider', { name: 'Seek' }))).not.toBeNull();
        expect(screen.getByRole('button', { name: 'Stop recording' })).toBeEnabled();
        const announced = await screen.findByText('Recording', { selector: '[role="status"]' });
        song.currentTime = 4.325;
        await screen.findByText('1.2s');
        expect(announced).toHaveTextContent(/^Recording$/);
        fireEvent.click(stopRecording);
        expect(start).toHaveBeenCalledWith(true, false);
        expect(stop).toHaveBeenCalled();
        const save = await screen.findByRole('button', { name: 'Save as new track' });
        expect(song.paused).toBe(true);
        expect(song.muted).toBe(false);
        expect(song.currentTime).toBe(3.125);
        expect(uploadMusicVideoAudioLayer).not.toHaveBeenCalled();
        fireEvent.change(screen.getByRole('textbox', { name: /Take at/ }), { target: { value: 'Take two' } });
        uploadMusicVideoAudioLayer.mockRejectedValueOnce(new Error('Upload refused'));
        fireEvent.click(save);
        await screen.findByText('Upload refused');
        expect(screen.getByLabelText('Review recording')).toBeInTheDocument();
        uploadMusicVideoAudioLayer.mockResolvedValueOnce({ project: { ...PROJECT, audioLayers: [VOICE] }, layer: VOICE });
        fireEvent.click(save);
        await screen.findByLabelText('Solo sky line');
        expect(uploadMusicVideoAudioLayer).toHaveBeenLastCalledWith('mv-1',
          expect.objectContaining({ name: 'Take two.wav', type: 'audio/wav', size: 48 }), { silent: true, startSec: 3.125 });
        expect(screen.queryByLabelText('Review recording')).toBeNull();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    // Uniquely catches the Editor having no way to reach Board Undo: toolbar button and Cmd/Ctrl+Z.
    it('undoes the latest board edit from the timeline toolbar and on Cmd/Ctrl+Z outside inputs', async () => {
      listMusicVideoProjects.mockResolvedValue([withUndo]);
      undoMusicVideoBoardEdit.mockResolvedValue({ undone: 'split audio layer', edit: editResult(withUndo.scenes, [], { project: { boardUndo: null, audioLayers: [VOICE] } }) });
      renderAt('/music-video/mv-1/editor');
      const timeline = await timelineRegion.find();
      await act(async () => { undoSplitAudioLayerButton.click(within(timeline)); });
      expect(undoMusicVideoBoardEdit).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(within(timelineRegion.get()).queryByRole('button', { name: /^Undo/ })).toBeNull());
    });

    // Uniquely catches the button staying stuck on a step the server dropped as refused.
    it('moves the Undo button to the next step when the server drops a refused one', async () => {
      listMusicVideoProjects.mockResolvedValue([{ ...withUndo, boardUndo: { count: 2, label: 'split audio layer' } }]);
      undoMusicVideoBoardEdit.mockRejectedValue(Object.assign(new Error('The audio layers changed since this edit, so it was not undone and was removed from Undo.'), {
        code: 'BOARD_CHANGED_SINCE_EDIT', context: { boardUndo: { count: 1, label: 'delete shot' } },
      }));
      renderAt('/music-video/mv-1/editor');
      const timeline = await timelineRegion.find();
      await act(async () => { undoSplitAudioLayerButton.click(within(timeline)); });
      await waitFor(() => expect(within(timelineRegion.get()).getByRole('button', { name: 'Undo delete shot' })).toBeInTheDocument());
    });

    it('binds Cmd/Ctrl+Z to Board Undo, leaving text fields, lists and checkboxes alone', async () => {
      listMusicVideoProjects.mockResolvedValue([withUndo]);
      undoMusicVideoBoardEdit.mockResolvedValue({ undone: 'split audio layer', edit: editResult(withUndo.scenes, [], { project: { boardUndo: UNDO } }) });
      renderAt('/music-video/mv-1/editor');
      await timelineRegion.find();
      for (const field of [document.createElement('input'), document.createElement('select'), Object.assign(document.createElement('input'), { type: 'checkbox' })]) {
        document.body.appendChild(field);
        await act(async () => { fireEvent.keyDown(field, { key: 'z', ctrlKey: true }); });
        field.remove();
      }
      expect(undoMusicVideoBoardEdit).not.toHaveBeenCalled();
      await act(async () => { fireEvent.keyDown(window, { key: 'z', metaKey: true }); });
      expect(undoMusicVideoBoardEdit).toHaveBeenCalledTimes(1);
    });

    // Uniquely catches an audio layer edit refetching the project, or skipping the Undo toast.
    it('folds an audio layer split through the board edit path without a refetch, and offers Undo', async () => {
      listMusicVideoProjects.mockResolvedValue([{ ...PROJECT, audioLayers: [VOICE] }]);
      const left = { ...VOICE, durationSec: 1 };
      const right = { ...VOICE, id: 'layer-2', startSec: 5, inSec: 1, durationSec: 1 };
      splitMusicVideoAudioLayer.mockResolvedValue({ edit: editResult(PROJECT.scenes, [], { project: { audioLayers: [left, right], boardUndo: UNDO } }) });
      renderAt('/music-video/mv-1/editor');
      const timeline = await timelineRegion.find();
      const block = within(timeline).getByRole('slider', { name: /^Audio layer sky line/ });
      fireEvent.pointerDown(block, { clientX: 90, pointerId: 1, button: 0 });
      fireEvent.pointerUp(block, { clientX: 90, pointerId: 1 });
      getMusicVideoProject.mockClear();
      await act(async () => { fireEvent.click(within(timeline).getByRole('button', { name: /Split at playhead/ })); });
      expect(splitMusicVideoAudioLayer).toHaveBeenCalledWith('mv-1', 'layer-1', expect.any(Number), expect.objectContaining({ silent: true }));
      await waitFor(() => expect(within(timelineRegion.get()).getAllByRole('slider', { name: /^Audio layer sky line/ })).toHaveLength(2));
      expect(undoSplitAudioLayerButton.get(within(timelineRegion.get()))).toBeInTheDocument();
      expect(getMusicVideoProject).not.toHaveBeenCalled();
    });
  });
});
