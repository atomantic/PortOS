/**
 * Music Video page suite for the Final render step container (`useReviewStageWiring`): the final render job and draft excerpts.
 * Drives the real page through the shared scaffold in `test/musicVideoPageMocks.jsx`.
 */
import { beforeAll, describe, it, expect } from 'vitest';
// The scaffold registers the mocks, so it loads before any mocked module.
import {
  PROJECT_WITH_CLIP, PROJECT_NO_CLIP, renderMV, selectProject, openStage, openProject, sendStreamFrame, dropStream, installMusicVideoPageHooks, addButton,
  changeTrackField, finalRenderIsOutOfDateText, finalRenderRegion, projectSwitcher, renderExcerptButton, renderFinalButton,
} from '../../../test/musicVideoPageMocks.jsx';
import { screen, waitFor, fireEvent, act } from '@testing-library/react';
import toast from '../../ui/Toast';
import { listMusicVideoProjects, renderMusicVideoProject, updateMusicVideoProject, cancelMusicVideoRender, musicVideoRenderEventsUrl, renderMusicVideoExcerpt, musicVideoExcerptRenderEventsUrl, deleteMusicVideoExcerpt, addMusicVideoExcerptNote, updateMusicVideoExcerptNote, deleteMusicVideoExcerptNote, getMusicVideoProject, getMusicVideoActiveRender, getMusicVideoPreviousFinal } from '../../../services/apiMusicVideo.js';
import { locator } from '../../../test/locator.js';

const cancelRenderButton = locator('Role', 'button', { name: 'Cancel render' });
const reattachToTheFinalRenderButton = locator('Role', 'button', { name: 'Reattach to the final render' });
const rendererStoppedText = locator('Text', 'Renderer stopped');
const openInMediaHistoryText = locator('Text', /Open in Media History/i, undefined, finalRenderRegion);

installMusicVideoPageHooks();
beforeAll(async () => {
  // Keep Vite's first transform of the real panels outside the navigation waits.
  await Promise.all([import('./ReviewStage.jsx'), import('./ProduceStage.jsx')]);
});

describe('MusicVideo render control (#1760)', () => {
  it('enables Render and kicks off the job when a scene has a clip', async () => {
    await openProject(PROJECT_WITH_CLIP, 'review');
    const renderBtn = await renderFinalButton.find();
    expect(renderBtn).toHaveProperty('disabled', false);

    fireEvent.click(renderBtn);
    await waitFor(() => expect(renderMusicVideoProject).toHaveBeenCalledWith('mv-1', { silent: true }));
  });

  it('reloads the project when render finishes so stale render status clears and new render loads', async () => {
    const staleProject = {
      ...PROJECT_WITH_CLIP,
      renderHistoryId: 'rh-old',
      renderDependencyState: { status: 'stale', reasons: ['Scene clip changed'] },
    };
    const freshProject = {
      ...PROJECT_WITH_CLIP,
      renderHistoryId: 'rh-new',
      status: 'complete',
      renderDependencyState: { status: 'current', reasons: [] },
    };
    let currentProject = staleProject;
    getMusicVideoProject.mockImplementation(async (id) => (id === staleProject.id ? currentProject : null));
    await openProject(staleProject, 'review');
    expect(finalRenderIsOutOfDateText.getAll().length).toBeGreaterThan(0);

    currentProject = freshProject;
    renderFinalButton.click();
    await cancelRenderButton.findAll();

    await sendStreamFrame(musicVideoRenderEventsUrl('job-1'), { type: 'complete', result: { id: 'rh-new' } });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Music video rendered'));
    await waitFor(() => expect(getMusicVideoProject).toHaveBeenCalledWith(staleProject.id, { silent: true }));
    await waitFor(() => expect(finalRenderIsOutOfDateText.queryAll()).toHaveLength(0));
  });

  it('reserves preparation across project navigation and applies completion to the captured project', async () => {
    const other = { ...PROJECT_WITH_CLIP, id: 'mv-other', name: 'Other Project' };
    listMusicVideoProjects.mockResolvedValue([PROJECT_WITH_CLIP, other]);
    let resolveKickoff;
    renderMusicVideoProject.mockImplementationOnce(() => new Promise((resolve) => { resolveKickoff = resolve; }));
    renderMV();
    await selectProject(PROJECT_WITH_CLIP.id);
    await openStage('review');

    renderFinalButton.click();
    expect(screen.getByText('Preparing render…')).toBeInTheDocument();
    // No job id yet, so there is nothing to stop.
    expect(cancelRenderButton.query()).not.toBeInTheDocument();
    await openStage('setup');
    expect(changeTrackField.get()).toBeDisabled();
    fireEvent.change(changeTrackField.get(), { target: { value: 'other-track' } });
    expect(updateMusicVideoProject).not.toHaveBeenCalled();

    await selectProject(other.id);
    await openStage('review');
    const otherRender = screen.getByRole('button', { name: 'Rendering another project…' });
    expect(otherRender).toBeDisabled();
    fireEvent.click(otherRender);
    expect(renderMusicVideoProject).toHaveBeenCalledTimes(1);
    expect(cancelRenderButton.query()).not.toBeInTheDocument();
    await openStage('setup');
    expect(changeTrackField.get()).not.toBeDisabled();

    await act(async () => { resolveKickoff({ jobId: 'render-first' }); });
    await sendStreamFrame(musicVideoRenderEventsUrl('render-first'), { type: 'progress', progress: 0.375 });
    await selectProject(PROJECT_WITH_CLIP.id);
    await openStage('review');
    expect(screen.getByText('38%')).toBeInTheDocument();
    // The header offers no second render while this one is in flight — it shows the progress.
    expect(screen.getByRole('button', { name: 'Rendering… 38%' })).toBeDisabled();
    await openStage('setup');
    expect(changeTrackField.get()).toBeDisabled();

    // A metadata frame omits progress; the final-render adapter keeps 38%.
    await sendStreamFrame(musicVideoRenderEventsUrl('render-first'), { type: 'status', message: 'Finishing output' });
    await openStage('review');
    expect(screen.getByText('38%')).toBeInTheDocument();
    await selectProject(other.id);
    // The server persists the render result before it emits the terminal
    // frame; the project is read back whole when it is next opened.
    listMusicVideoProjects.mockResolvedValue([{ ...PROJECT_WITH_CLIP, renderHistoryId: 'rh-9' }, other]);
    await sendStreamFrame(musicVideoRenderEventsUrl('render-first'), { type: 'complete', result: { id: 'rh-9' } });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Music video rendered'));
    await openStage('review');
    expect(openInMediaHistoryText.query()).not.toBeInTheDocument();
    await selectProject(PROJECT_WITH_CLIP.id);
    await openStage('review');
    expect(openInMediaHistoryText.get().closest('a')).toHaveAttribute('href', expect.stringContaining('preview=video%3Arh-9'));
  });

  it('recovers from a preparing 409 and attaches/cancels an existing render with a job id', async () => {
    renderMusicVideoProject
      .mockRejectedValueOnce(Object.assign(new Error('Render is still preparing'), { status: 409, context: { jobId: null } }))
      .mockRejectedValueOnce(Object.assign(new Error('Render already exists'), { status: 409, context: { jobId: 'existing-render' } }));
    await openProject(PROJECT_WITH_CLIP, 'review');
    renderFinalButton.click();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Render is still preparing'));
    expect(renderFinalButton.get()).toBeEnabled();
    await openStage('setup');
    expect(changeTrackField.get()).toBeEnabled();
    await openStage('review');

    renderFinalButton.click();
    // Stopping discards the partial render, so the first tap only asks.
    fireEvent.click((await cancelRenderButton.findAll())[0]);
    expect(cancelMusicVideoRender).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Stop the render' }));
    expect(cancelMusicVideoRender).toHaveBeenCalledWith('existing-render', { silent: true });
    await waitFor(() => expect(screen.getAllByText('Stopping…').length).toBeGreaterThan(0));
    expect(toast.error).toHaveBeenCalledTimes(1);
    await sendStreamFrame(musicVideoRenderEventsUrl('existing-render'), { type: 'canceled' });
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith('Render cancelled'));
    // A cancelled render says nothing about the project's status: the page asks the server (#9940).
    await waitFor(() => expect(getMusicVideoProject).toHaveBeenCalledWith('mv-1', { silent: true }));
    expect(renderFinalButton.get()).toBeEnabled();
  });

  it('attributes a render failure after navigation and releases the slot after a dropped stream', async () => {
    const other = { ...PROJECT_WITH_CLIP, id: 'mv-other', name: 'Other Project' };
    listMusicVideoProjects.mockResolvedValue([PROJECT_WITH_CLIP, other]);
    renderMusicVideoProject.mockResolvedValueOnce({ jobId: 'render-failing' }).mockResolvedValueOnce({ jobId: 'render-dropped' });
    renderMV();
    await selectProject(PROJECT_WITH_CLIP.id);
    await openStage('review');
    renderFinalButton.click();
    await cancelRenderButton.findAll();
    await selectProject(other.id);
    await openStage('review');
    await sendStreamFrame(musicVideoRenderEventsUrl('render-failing'), { type: 'error', error: 'Renderer stopped' });
    expect(toast.error).toHaveBeenCalledWith('Renderer stopped');
    // The picker shows only the project name: no status word or shot counts. The failure stays on mv-1.
    const picker = projectSwitcher.get();
    expect(picker.querySelector('option[value="mv-1"]').textContent).toBe(PROJECT_WITH_CLIP.name);
    expect(picker.querySelector('option[value="mv-other"]').textContent).toBe(other.name);
    expect(rendererStoppedText.query()).not.toBeInTheDocument();
    await selectProject(PROJECT_WITH_CLIP.id);
    await openStage('review');
    expect(rendererStoppedText.get()).toBeInTheDocument();
    await openStage('compose');
    expect(rendererStoppedText.get()).toBeInTheDocument();
    await selectProject(other.id);
    await openStage('review');

    renderFinalButton.click();
    await cancelRenderButton.findAll();
    await sendStreamFrame(musicVideoRenderEventsUrl('render-dropped'), { type: 'progress', progress: 0.4 });
    await dropStream(musicVideoRenderEventsUrl('render-dropped'));
    expect(toast.info).toHaveBeenCalledWith('Lost connection to the render — check Media History for the result');
    await waitFor(() => expect(getMusicVideoProject).toHaveBeenCalledWith('mv-other', { silent: true }));
    expect(renderFinalButton.get()).toBeEnabled();
  });

  it('re-attaches a live final render on load without a Render click (#9940)', async () => {
    getMusicVideoActiveRender.mockResolvedValue({ jobId: 'render-live' });
    await openProject({ ...PROJECT_WITH_CLIP, status: 'rendering' }, 'review');
    await cancelRenderButton.findAll();
    await sendStreamFrame(musicVideoRenderEventsUrl('render-live'), { type: 'progress', progress: 0.5 });
    await waitFor(() => expect(screen.getByText('50%')).toBeInTheDocument());
    expect(getMusicVideoActiveRender).toHaveBeenCalledWith('mv-1', { silent: true });
    // A page load only READS the render — it never starts one.
    expect(renderMusicVideoProject).not.toHaveBeenCalled();
    // It is on screen, so the header does not flag it as an unwatched render.
    expect(reattachToTheFinalRenderButton.query()).not.toBeInTheDocument();
  });

  it('flags a rendering project nobody is watching and reattaches on request (#9940)', async () => {
    getMusicVideoActiveRender.mockResolvedValueOnce({ jobId: null }).mockResolvedValueOnce({ jobId: 'render-late' });
    await openProject({ ...PROJECT_WITH_CLIP, status: 'rendering' }, 'review');
    const reattach = await reattachToTheFinalRenderButton.find();
    fireEvent.click(reattach);
    await cancelRenderButton.findAll();
    await sendStreamFrame(musicVideoRenderEventsUrl('render-late'), { type: 'progress', progress: 0.25 });
    await waitFor(() => expect(screen.getByText('25%')).toBeInTheDocument());
    expect(renderMusicVideoProject).not.toHaveBeenCalled();
    await waitFor(() => expect(reattachToTheFinalRenderButton.query()).not.toBeInTheDocument());
  });

  it('disables Render when no scene has a generated clip', async () => {
    await openProject(PROJECT_NO_CLIP, 'review');
    const renderBtn = await renderFinalButton.find();
    expect(renderBtn).toHaveProperty('disabled', true);
  });

  it('keeps full-quality and sharing controls together in the final render section', async () => {
    await openProject({ ...PROJECT_WITH_CLIP, renderHistoryId: 'rh-9' }, 'review');
    const fullQuality = await screen.findByRole('link', { name: /Download MP4/i });
    const sharing = await screen.findByRole('button', { name: 'Prepare sharing copy' });
    const section = fullQuality.closest('#mv-final-video');
    expect(section).toHaveAccessibleName('Final render');
    expect(section).toContainElement(sharing);
    expect(sharing).toHaveClass('min-h-[44px]');
    const link = await openInMediaHistoryText.find();
    // Media History matches video items by their `video:<id>` key via ?preview=.
    expect(link.closest('a').getAttribute('href')).toContain('preview=video%3Arh-9');
  });

  it('switches the final back to the kept previous final with one PATCH of renderHistoryId', async () => {
    getMusicVideoPreviousFinal.mockResolvedValue({ previous: { id: 'rh-8', createdAt: '2026-01-02T03:04:05Z' } });
    await openProject({ ...PROJECT_WITH_CLIP, renderHistoryId: 'rh-9' }, 'review');
    fireEvent.click(await screen.findByRole('button', { name: 'Use previous final' }));
    await waitFor(() => expect(updateMusicVideoProject).toHaveBeenCalledWith('mv-1', { renderHistoryId: 'rh-8' }, expect.anything()));
  });
});

describe('MusicVideo draft excerpt render (#8986)', () => {
  it('kicks off an excerpt render with the typed range and shows progress', async () => {
    await openProject(PROJECT_WITH_CLIP, 'review');
    fireEvent.change(screen.getByLabelText('Start (sec)'), { target: { value: '10' } });
    fireEvent.change(screen.getByLabelText('End (sec)'), { target: { value: '20' } });
    renderExcerptButton.click();
    await waitFor(() => expect(renderMusicVideoExcerpt).toHaveBeenCalledWith('mv-1', { startSec: 10, endSec: 20 }, { silent: true }));
    await sendStreamFrame(musicVideoExcerptRenderEventsUrl('mve-job-1'), { type: 'progress', progress: 0.5 });
    await screen.findByText(/Rendering draft — 50%/);
  });

  it('reloads the project on a completed excerpt render and shows the player + contact sheet + notes', async () => {
    getMusicVideoProject.mockResolvedValue({
      ...PROJECT_WITH_CLIP,
      excerpts: [{
        id: 'mve-1', startSec: 10, endSec: 20, status: 'complete',
        filename: 'excerpt-1.mp4', contactSheetFilename: 'excerpt-1-sheet.png', error: null,
        notes: [{ id: 'mvn-1', atSec: 3, note: 'lip-sync drifts here', verdict: null }],
      }],
    });
    await openProject(PROJECT_WITH_CLIP, 'review');
    renderExcerptButton.click();
    await waitFor(() => expect(renderMusicVideoExcerpt).toHaveBeenCalled());
    await sendStreamFrame(musicVideoExcerptRenderEventsUrl('mve-job-1'), { type: 'complete', result: { excerptId: 'mve-1', filename: 'excerpt-1.mp4' } });

    await screen.findByLabelText(/Play excerpt/i);
    expect(screen.getByText('lip-sync drifts here')).toBeInTheDocument();
    expect(screen.queryByAltText(/contact sheet/i)).toBeNull();
    fireEvent.click(screen.getByText(/Contact sheet \(cut\/cue frames\)/));
    const contactSheet = await screen.findByAltText(/contact sheet/i);
    expect(contactSheet.getAttribute('src')).toBe('/data/video-poster-thumbnails/excerpt-1-sheet.webp');
  });

  it('adds, edits and removes a review note against the excerpt', async () => {
    const project = {
      ...PROJECT_WITH_CLIP,
      excerpts: [{
        id: 'mve-1', startSec: 10, endSec: 20, status: 'complete',
        filename: 'excerpt-1.mp4', contactSheetFilename: null, error: null, notes: [],
      }],
    };
    addMusicVideoExcerptNote.mockResolvedValue({
      project: { ...project, excerpts: [{ ...project.excerpts[0], notes: [{ id: 'mvn-1', atSec: 0, note: 'looks great', verdict: null }] }] },
      note: { id: 'mvn-1', atSec: 0, note: 'looks great', verdict: null },
    });
    await openProject(project, 'review');

    fireEvent.change(screen.getByLabelText('New review note'), { target: { value: 'looks great' } });
    addButton.click();
    await waitFor(() => expect(addMusicVideoExcerptNote).toHaveBeenCalledWith('mv-1', 'mve-1', { atSec: 0, note: 'looks great' }, { silent: true }));
    await screen.findByText('looks great');

    updateMusicVideoExcerptNote.mockResolvedValue({
      project: { ...project, excerpts: [{ ...project.excerpts[0], notes: [{ id: 'mvn-1', atSec: 0, note: 'looks great', verdict: 'approved' }] }] },
      note: { id: 'mvn-1', atSec: 0, note: 'looks great', verdict: 'approved' },
    });
    // A note can render before the add action clears its in-flight gate.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Looks good' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Looks good' }));
    await waitFor(() => expect(updateMusicVideoExcerptNote).toHaveBeenCalledWith('mv-1', 'mve-1', 'mvn-1', { verdict: 'approved' }, { silent: true }));

    deleteMusicVideoExcerptNote.mockResolvedValue({ ...project, excerpts: [{ ...project.excerpts[0], notes: [] }] });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Delete note' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Delete note' }));
    await waitFor(() => expect(deleteMusicVideoExcerptNote).toHaveBeenCalledWith('mv-1', 'mve-1', 'mvn-1', { silent: true }));
    await waitFor(() => expect(screen.queryByText('looks great')).not.toBeInTheDocument());
  });

  it('deletes a completed excerpt', async () => {
    const project = {
      ...PROJECT_WITH_CLIP,
      excerpts: [{ id: 'mve-1', startSec: 10, endSec: 20, status: 'complete', filename: 'excerpt-1.mp4', contactSheetFilename: null, error: null, notes: [] }],
    };
    deleteMusicVideoExcerpt.mockResolvedValue({ ...project, excerpts: [] });
    await openProject(project, 'review');
    fireEvent.click(screen.getByRole('button', { name: /^Delete$/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm delete' }));
    await waitFor(() => expect(deleteMusicVideoExcerpt).toHaveBeenCalledWith('mv-1', 'mve-1', { silent: true }));
    await waitFor(() => expect(screen.queryByLabelText(/Play excerpt/i)).not.toBeInTheDocument());
  });
});
