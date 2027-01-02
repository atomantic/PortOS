import { openProject, openStage, stagePreloads } from './MusicVideo.testFixtures.jsx';
import { beforeAll, describe, it, expect, onTestFailed, vi } from 'vitest';
import { createTestPhaseDiagnostics } from '../../../lib/testPhaseDiagnostics.js';
import {
  PROJECT_WITH_CLIP, PROJECT_NO_CLIP, pushSocket, MV_ROUTES, renderMV, selectProject, openSettings, openProjectMenu, chooseProjectAction, LocationProbe,
  installMusicVideoPageHooks, alertBox, cancelButton, clipPromptField, deleteProjectControl, deleteRegion, locationReadout, needsAttentionRegion, newProjectButton,
  noTracksInTheMusicLibraryText, previewPanel, projectGrid, projectSelect, projectSwitcher, projectTitleField, retryButton, saveButton, collapsePreviewButton,
} from '../test/musicVideoPageMocks.jsx';
import { render, screen, waitFor, fireEvent, within, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from '../lib/router/index.js';
import { listMusicVideoProjects, listMusicVideoProjectSummaries, listMusicVideoProjectVersions, cloneMusicVideoProject, renderMusicVideoProject, updateMusicVideoProject, updateMusicVideoScene, deleteMusicVideoProject, getMusicVideoProject, resumeMusicVideoRevision, cancelMusicVideoRevision } from '../services/apiMusicVideo.js';
import { listTrackSummaries } from '../services/apiTracks.js';
import toast from '../components/ui/Toast';
import socket from '../services/socket';
import { locator } from '../test/locator.js';

const projectVersionSelect = locator('Role', 'combobox', { name: 'Project version' });
const deleteProjectButton = locator('Role', 'button', { name: 'Delete project' }, deleteRegion);
const expandPreviewButton = locator('Role', 'button', { name: 'Expand preview' }, previewPanel);

const SearchProbe = () => <span data-testid="page-search">{useLocation().search}</span>;
const pageSearch = locator('TestId', 'page-search');

installMusicVideoPageHooks();

beforeAll(async () => {
  await Promise.all([
    stagePreloads.produce(),
    import('../components/musicVideo/shot/ShotCardHost.jsx'),
    import('../components/musicVideo/scene/SceneSettingsGroups.jsx'),
  ]);
});

vi.mock('../services/apiProjectReviews.js', async (importOriginal) => ({ ...(await importOriginal()), getProjectReviews: async () => ({ reviews: [] }) }));

describe('MusicVideo bounded summary index and project isolation (#10169)', () => {
  it('opening /music-video/:id makes one project GET and no full-list call', async () => {
    getMusicVideoProject.mockResolvedValue(PROJECT_WITH_CLIP);
    renderMV('/music-video/mv-1/board');
    await screen.findByRole('heading', { level: 2, name: PROJECT_WITH_CLIP.name });
    expect(getMusicVideoProject).toHaveBeenCalledTimes(1);
    expect(getMusicVideoProject).toHaveBeenCalledWith('mv-1', { silent: true });
    expect(listMusicVideoProjects).not.toHaveBeenCalled();
    expect(listMusicVideoProjectSummaries).not.toHaveBeenCalled();
  });

  it('the index view loads summaries with cursor pagination', async () => {
    listMusicVideoProjectSummaries.mockResolvedValue({
      items: [
        {
          id: 'mv-summary-1',
          name: 'Summary Video',
          version: 1,
          rootProjectId: 'mv-summary-1',
          versionRoot: 'mv-summary-1',
          stage: 'board',
          status: 'ready',
          runStatus: null,
          poster: null,
          preview: { kind: 'none', label: 'No render yet' },
          spend: { spentUsd: 0, capUsd: null },
          updatedAt: '2026-10-04T00:00:00Z',
          sceneCount: 3,
          shotSummary: '3 scenes',
        },
      ],
      total: 1,
      nextCursor: null,
    });
    renderMV('/music-video');
    expect(await projectGrid.find()).toHaveTextContent('Summary Video');
    expect(listMusicVideoProjectSummaries).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 30 }),
      expect.anything(),
    );
  });

  it('a list failure does not break an open project', async () => {
    getMusicVideoProject.mockResolvedValue(PROJECT_WITH_CLIP);
    listMusicVideoProjectSummaries.mockRejectedValueOnce(new Error('List network failure'));
    listMusicVideoProjects.mockRejectedValueOnce(new Error('List network failure'));
    renderMV('/music-video/mv-1/board');
    await screen.findByRole('heading', { level: 2, name: PROJECT_WITH_CLIP.name });
    // The theme's scan lines stay off a page whose pictures are judged.
    expect(document.querySelector('[data-port-media-review]')).toBeInTheDocument();
    expect(alertBox.query()).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: PROJECT_WITH_CLIP.name })).toBeInTheDocument();
  });
});

describe('MusicVideo open project synchronization', () => {
  const initial = { ...PROJECT_WITH_CLIP, updatedAt: '2026-10-04T00:00:00Z' };
  const newer = { ...initial, name: 'Newer Project', updatedAt: '2026-10-04T00:00:02Z' };

  const startReload = async () => {
    let resolveReload;
    getMusicVideoProject.mockImplementationOnce(() => new Promise(resolve => { resolveReload = resolve; }));
    await pushSocket('music-video:project:changed', { id: initial.id });
    expect(resolveReload).toBeTypeOf('function');
    return resolveReload;
  };

  it.each(['production event', 'rename reply'])('keeps a newer %s when an older reload resolves', async (source) => {
    const phase = createTestPhaseDiagnostics(onTestFailed);
    listMusicVideoProjects.mockResolvedValue([initial]);
    getMusicVideoProject.mockResolvedValue(initial);
    await phase('open-shots-project', async () => {
      // Rename starts in the workspace. Production events can arrive while the shot dialog is open.
      const shots = `/music-video/${initial.id}/produce`;
      renderMV(source === 'production event' ? `${shots}/scene/${initial.scenes[0].sceneId}` : shots);
      await screen.findByText(initial.name, { selector: 'h2' });
      const steps = screen.getByRole('tablist', { name: 'Music video steps', hidden: true });
      expect(within(steps).getByRole('tab', { selected: true, hidden: true })).toHaveTextContent(/^Shots/);
    });
    const resolveReload = await phase('register-project-reload', startReload);
    if (source === 'production event') {
      await phase('apply-production-event', () => pushSocket('music-video:production', { projectId: initial.id, project: newer }));
    } else {
      updateMusicVideoProject.mockResolvedValueOnce(newer);
      chooseProjectAction('Rename v1');
      fireEvent.change(projectTitleField.get(), { target: { value: newer.name } });
      saveButton.click();
    }
    await phase('show-newer-project', () => screen.findByText(newer.name, { selector: 'h2' }));
    getMusicVideoProject.mockResolvedValue(newer);
    const calls = getMusicVideoProject.mock.calls.length;

    await phase('settle-stale-reload', () => act(async () => resolveReload({ ...initial, updatedAt: '2026-10-04T00:00:01Z' })));

    expect(getMusicVideoProject).toHaveBeenCalledTimes(calls + 1);
    expect(screen.getByText(newer.name, { selector: 'h2' })).toBeInTheDocument();
  });

  it('a late socket push older than the held revision does not regress the open project', async () => {
    getMusicVideoProject.mockResolvedValue(initial);
    listMusicVideoProjects.mockResolvedValue([initial]);
    renderMV(`/music-video/${initial.id}/produce`);
    await screen.findByText(initial.name, { selector: 'h2' });
    await pushSocket('music-video:production', { projectId: initial.id, project: newer });
    await screen.findByText(newer.name, { selector: 'h2' });
    await pushSocket('music-video:production', { projectId: initial.id, project: { ...initial, name: 'Late Push', updatedAt: '2026-10-04T00:00:01Z' } });
    expect(screen.getByText(newer.name, { selector: 'h2' })).toBeInTheDocument();
    expect(screen.queryByText('Late Push', { selector: 'h2' })).not.toBeInTheDocument();
  });

  it('a socket push keeps shot fields typed and not yet saved', async () => {
    getMusicVideoProject.mockResolvedValue(initial);
    listMusicVideoProjects.mockResolvedValue([initial]);
    updateMusicVideoScene.mockImplementationOnce(() => new Promise(() => {}));
    renderMV(`/music-video/${initial.id}/produce/scene/s1`);
    const prompt = await clipPromptField.find();
    fireEvent.change(prompt, { target: { value: 'Local draft' } });
    fireEvent.blur(prompt);
    await pushSocket('music-video:production', { projectId: initial.id, project: { ...newer, scenes: [{ ...initial.scenes[0], prompt: 'Remote edit' }] } });
    await waitFor(() => expect(clipPromptField.get()).toHaveValue('Local draft'));
  });

  it('warns about a remote shot edit when another project update is queued in the same batch', async () => {
    await Promise.all([stagePreloads.produce(), import('../components/musicVideo/shot/ShotCardHost.jsx')]);
    const subscriptions = vi.spyOn(socket, 'on');
    getMusicVideoProject.mockResolvedValue(initial);
    await act(async () => {
      renderMV(`/music-video/${initial.id}/produce/scene/s1`);
    });
    const prompt = await clipPromptField.find();
    await act(async () => {});
    updateMusicVideoScene.mockImplementationOnce(() => new Promise(() => {}));
    fireEvent.change(prompt, { target: { value: 'Local draft' } });
    fireEvent.blur(prompt);
    expect(updateMusicVideoScene).toHaveBeenCalledWith(initial.id, 's1', { prompt: 'Local draft' }, expect.anything());
    const resolveReload = await startReload();

    const [, onSpend] = subscriptions.mock.calls.find(([event]) => event === 'music-video:render-spend');
    // Let React schedule this socket batch as it does in the browser. The act queue
    // defers the updater even when application code calls flushSync.
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
    try {
      onSpend({ projectId: initial.id, renderSpend: { spentUsd: 1 } });
      resolveReload({ ...newer, scenes: [{ ...initial.scenes[0], prompt: 'Remote edit' }] });
      await screen.findByText(newer.name, { selector: 'h2' });
    } finally {
      vi.unstubAllGlobals();
    }

    expect(clipPromptField.get()).toHaveValue('Local draft');
    expect(toast.info).toHaveBeenCalledWith(expect.stringContaining('A shot changed elsewhere'));
  });
});

describe('MusicVideo per-project workspace (#12039)', () => {
  it('remounts the workspace per project, so switching projects starts from fresh per-project state', async () => {
    const other = { ...PROJECT_WITH_CLIP, id: 'mv-other', name: 'Other Project' };
    listMusicVideoProjects.mockResolvedValue([PROJECT_WITH_CLIP, other]);
    renderMV();
    await selectProject(PROJECT_WITH_CLIP.id);
    await openStage('setup');
    // Song is not reviewed by watching, so the preview starts folded; opening
    // it is per-project state that used to be reset by a selection effect.
    expandPreviewButton.click();
    expect(collapsePreviewButton.get()).toBeInTheDocument();

    await selectProject(other.id);
    await openStage('setup');
    expect(expandPreviewButton.get()).toBeInTheDocument();
    expect(collapsePreviewButton.query()).not.toBeInTheDocument();

    // Coming back starts fresh too: nothing from the first visit is carried over.
    await selectProject(PROJECT_WITH_CLIP.id);
    await openStage('setup');
    expect(expandPreviewButton.get()).toBeInTheDocument();
  });
});

describe('MusicVideo music library load state (#12040)', () => {
  it('shows a failed library read with Retry in the create form, then the tracks once the retry lands', async () => {
    listTrackSummaries.mockRejectedValueOnce(new Error('library offline'));
    renderMV();
    fireEvent.click(await newProjectButton.find());
    const alert = await alertBox.find();
    expect(alert).toHaveTextContent('Could not load the music library — library offline');
    expect(noTracksInTheMusicLibraryText.query()).not.toBeInTheDocument();

    listTrackSummaries.mockResolvedValueOnce([{ id: 't-example', title: 'Example Track' }]);
    retryButton.click();
    expect(await screen.findByRole('option', { name: /Example Track/ })).toBeInTheDocument();
    expect(alertBox.query()).not.toBeInTheDocument();
  });

  it('reads the library as summary rows', async () => {
    renderMV();
    fireEvent.click(await newProjectButton.find());
    await noTracksInTheMusicLibraryText.find();
    expect(alertBox.query()).not.toBeInTheDocument(); // an empty library is not an error
    expect(listTrackSummaries).toHaveBeenCalledWith({ silent: true });
  });
});

describe('MusicVideo project header', () => {
  it('keeps only the picker by the title and hides Delete for active projects', async () => {
    await openProject(PROJECT_WITH_CLIP);
    expect(newProjectButton.query()).toBeNull();
    expect(screen.queryByRole('button', { name: /Autonomous/i })).toBeNull();
    expect(screen.queryByText(/^Project actions/)).toBeNull();
    expect(deleteProjectButton.query()).toBeNull();
    expect(screen.queryByRole('button', { name: /^Fork/ })).toBeNull();
    await openSettings('Project');
    expect(deleteProjectButton.query()).toBeNull();
    expect(screen.getByRole('button', { name: 'Fork as a new project' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Cuts' })).toHaveTextContent('No cuts saved yet.');
  });
});

describe('MusicVideo version title', () => {
  it('opens Request review from the header menu and keeps keyboard focus on the picker across projects', async () => {
    const other = { ...PROJECT_WITH_CLIP, id: 'mv-other', name: 'Other Project' };
    listMusicVideoProjects.mockResolvedValue([PROJECT_WITH_CLIP, other]);
    getMusicVideoProject.mockImplementation(async id => (id === other.id ? other : PROJECT_WITH_CLIP));
    renderMV(`/music-video/${PROJECT_WITH_CLIP.id}/board`, <SearchProbe />);
    await screen.findByRole('heading', { level: 2, name: PROJECT_WITH_CLIP.name });

    chooseProjectAction('Request review');
    expect(await screen.findByRole('dialog', { name: /review/i })).toBeInTheDocument();
    expect(pageSearch.get()).toHaveTextContent('?review=video');
    // Nothing to choose while no shot is made with code.
    expect(screen.queryByLabelText('Look at')).toBeNull();
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /review/i })).toBeNull());
    expect(pageSearch.get()).toBeEmptyDOMElement();

    const picker = projectSelect.get();
    act(() => picker.focus());
    await within(picker).findByRole('option', { name: /Other Project/ });
    fireEvent.change(picker, { target: { value: other.id } });
    await screen.findByRole('heading', { level: 2, name: other.name });
    expect(projectSelect.get()).toHaveFocus();
  });

  it('opens the review of one shot\'s code from its link, and changes what it looks at in the page address', async () => {
    const [first, ...rest] = PROJECT_WITH_CLIP.scenes;
    const coded = { ...PROJECT_WITH_CLIP, scenes: [{ ...first, code: { files: ['scenes/s1/'], run: 'python shot.py', note: null } }, ...rest] };
    listMusicVideoProjects.mockResolvedValue([coded]);
    getMusicVideoProject.mockResolvedValue(coded);
    // Both loaded, the review drawer is on the page before the step that opens the shot's drawer. It still has to lie on top.
    await Promise.all([import('../components/projectReview/ProjectReviewDrawer.jsx'), import('../components/musicVideo/stages/PlanStage.jsx')]);
    renderMV(`/music-video/${coded.id}/board/scene/${first.sceneId}?review=${first.sceneId}`, <SearchProbe />);
    const review = await screen.findByRole('dialog', { name: 'Request review' });
    const lookAt = await within(review).findByLabelText('Look at');
    expect(lookAt).toHaveValue(first.sceneId);
    expect(within(lookAt).getAllByRole('option').map((option) => option.textContent)).toEqual(['The whole video', 'The code of all shots', 'Code of Scene 1']);
    fireEvent.change(lookAt, { target: { value: 'code' } });
    expect(pageSearch.get()).toHaveTextContent('?review=code');
    expect(lookAt).toHaveValue('code');
  });

  it('renames the open version from the header menu', async () => {
    await openProject(PROJECT_WITH_CLIP);
    chooseProjectAction('Rename v1');
    // The editor takes the title's place, so the old heading is gone while editing.
    expect(screen.queryByRole('heading', { level: 2, name: PROJECT_WITH_CLIP.name })).toBeNull();
    updateMusicVideoProject.mockImplementationOnce(async (_id, patch) => ({ ...PROJECT_WITH_CLIP, ...patch }));
    fireEvent.change(projectTitleField.get(), { target: { value: 'Title Renamed' } });
    const save = saveButton.get();
    await act(async () => { fireEvent.click(save); fireEvent.click(save); });
    expect(updateMusicVideoProject).toHaveBeenCalledTimes(1);
    await screen.findByText('Title Renamed', { selector: 'h2' });
  });

  it('returns the keyboard to the menu that holds Rename after Escape, Cancel and Save (#25938)', async () => {
    const user = userEvent.setup();
    updateMusicVideoProject.mockImplementation(async (_id, patch) => ({ ...PROJECT_WITH_CLIP, ...patch }));
    await openProject(PROJECT_WITH_CLIP);
    const actions = () => screen.getByRole('button', { name: 'Project actions' });
    for (const leave of [
      () => user.keyboard('{Escape}'),
      async () => { await user.tab(); await user.tab(); await user.keyboard('{Enter}'); },
      () => user.keyboard(' again{Enter}'),
    ]) {
      actions().focus();
      await user.keyboard('{Enter}');
      await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Rename v1' })).toHaveFocus());
      await user.keyboard('{Enter}');
      expect(screen.getByLabelText('Project title')).toHaveFocus();
      await leave();
      await waitFor(() => expect(actions()).toHaveFocus());
    }
  });
});

describe('MusicVideo needs-attention banner (#9940)', () => {
  const stranded = {
    ...PROJECT_WITH_CLIP,
    revisions: [{ id: 'mvrev-1', status: 'open', sections: [{ sceneId: 's1', kind: 'video', verdict: 'rejected', layer: 'footage' }] }],
  };

  it('keeps a stranded revision\'s Resume and Cancel in the header on every stage after a reload', async () => {
    resumeMusicVideoRevision.mockResolvedValue({ project: stranded, revision: stranded.revisions[0], needsGeneration: [], generating: [] });
    cancelMusicVideoRevision.mockResolvedValue({ project: { ...stranded, revisions: [{ ...stranded.revisions[0], status: 'canceled' }] }, canceledJobIds: [] });
    await openProject(stranded);
    await openStage('produce', false);
    const banner = await needsAttentionRegion.find();
    expect(banner).toHaveTextContent('A section revision is open');
    await openStage('review');
    expect(needsAttentionRegion.get()).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Resume the open revision' }));
    await waitFor(() => expect(resumeMusicVideoRevision).toHaveBeenCalledWith('mv-1', 'mvrev-1', { silent: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel the open revision' }));
    await waitFor(() => expect(cancelMusicVideoRevision).toHaveBeenCalledWith('mv-1', 'mvrev-1', { silent: true }));
    // Cancelling clears the banner: production is unblocked.
    await waitFor(() => expect(needsAttentionRegion.query()).not.toBeInTheDocument());
  });

  it('shows no banner for a healthy project', async () => {
    await openProject(PROJECT_WITH_CLIP, 'produce');
    expect(needsAttentionRegion.query()).not.toBeInTheDocument();
  });
});

describe('MusicVideo project versions', () => {
  it('forks for video generation without rendering or modifying the source', async () => {
    cloneMusicVideoProject.mockResolvedValue({ ...PROJECT_WITH_CLIP, id: 'mv-footage', name: 'Footage Variant', version: 2, composition: { mode: 'composed' } });
    await openProject({ ...PROJECT_WITH_CLIP, composition: { mode: 'document' } });
    await openSettings('Project');
    fireEvent.click(await screen.findByRole('button', { name: 'More ways to fork' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'For video generation' }));
    await waitFor(() => expect(cloneMusicVideoProject).toHaveBeenCalledWith('mv-1', { variant: 'video-generation' }, { silent: true }));
    await screen.findByRole('heading', { level: 2, name: 'Footage Variant' });
    expect(renderMusicVideoProject).not.toHaveBeenCalled();
    expect(updateMusicVideoProject).not.toHaveBeenCalled();
  });

  it('forks the open project and navigates to the editable next version', async () => {
    cloneMusicVideoProject.mockResolvedValue({
      ...PROJECT_WITH_CLIP,
      id: 'mv-v2',
      name: 'Neon Run v2',
      version: 2,
      parentProjectId: 'mv-1',
      renderHistoryId: null,
    });
    await openProject(PROJECT_WITH_CLIP);
    await openSettings('Project');

    const fork = await screen.findByRole('button', { name: 'Fork as a new project' });
    await act(async () => { fireEvent.click(fork); });

    expect(cloneMusicVideoProject).toHaveBeenCalledWith('mv-1', {}, { silent: true });
    await screen.findByRole('heading', { level: 2, name: 'Neon Run v2' });
    expect(openProjectMenu().getByRole('menuitem', { name: 'Rename v2' })).toBeTruthy();
  });

  it('labels both versions in the project picker and switches the title version on the same stage', async () => {
    const v1 = { ...PROJECT_WITH_CLIP, version: 1 };
    const v2 = { ...PROJECT_WITH_CLIP, id: 'mv-v2', rootProjectId: v1.id, parentProjectId: v1.id, version: 2, name: `${v1.name} v2` };
    const other = { ...PROJECT_WITH_CLIP, id: 'mv-other', name: 'Unrelated Project', version: 1 };
    getMusicVideoProject.mockImplementation(async id => [v1, v2, other].find(project => project.id === id));
    listMusicVideoProjectVersions.mockResolvedValue([v2, v1]);
    listMusicVideoProjectSummaries.mockImplementation(async ({ cursor }) => cursor
      ? { items: [v1], total: 3, nextCursor: null }
      : { items: [other, v2], total: 3, nextCursor: '2' });
    render(
      <MemoryRouter initialEntries={[ `/music-video/${v2.id}/board?q=Night` ]}>
        <LocationProbe />
        <SearchProbe />
        {MV_ROUTES}
      </MemoryRouter>,
    );
    const version = await projectVersionSelect.find();
    expect(listMusicVideoProjectVersions).toHaveBeenCalledWith(v1.id, { silent: true });
    expect(version).toHaveValue(v2.id);
    expect(within(version).getAllByRole('option').map(option => option.textContent)).toEqual(['v2', 'v1']);
    expect(openProjectMenu().getByRole('menuitem', { name: 'Rename v2' })).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    const project = projectSwitcher.get();
    fireEvent.focus(project);
    expect(await within(project).findByRole('option', { name: 'Unrelated Project (v1)' })).toBeInTheDocument();
    expect(within(project).getByRole('option', { name: `${v1.name} (v1)` })).toHaveValue(v1.id);
    expect(within(project).getByRole('option', { name: `${v1.name} (v2)` })).toHaveValue(v2.id);

    fireEvent.change(version, { target: { value: v1.id } });
    await screen.findByRole('heading', { level: 2, name: v1.name });
    expect(locationReadout.get()).toHaveTextContent(`/music-video/${v1.id}/board`);
    expect(pageSearch.get()).toHaveTextContent('?q=Night');
    expect(await projectVersionSelect.find()).toHaveValue(v1.id);
  });

  it('distinguishes sibling forks with the same version number, even after equal renames', async () => {
    const v1 = { ...PROJECT_WITH_CLIP, version: 1 };
    const fork = (id, name) => ({ ...v1, id, name, rootProjectId: v1.id, parentProjectId: v1.id, version: 2 });
    const a = fork('mv-fork-a', 'Legato');
    const b = fork('mv-fork-b', 'Legato');
    const c = fork('mv-fork-c', 'Staccato');
    const versions = [v1, c, b, a];
    getMusicVideoProject.mockImplementation(async id => versions.find(project => project.id === id));
    listMusicVideoProjectVersions.mockResolvedValue(versions);
    renderMV(`/music-video/${v1.id}/board`, <LocationProbe />);

    for (const [project, titleLabel, headerLabel] of [
      [a, 'v2 · Legato · Copy 1', 'Legato (v2) · Copy 1'],
      [b, 'v2 · Legato · Copy 2', 'Legato (v2) · Copy 2'],
      [c, 'v2 · Staccato', 'Staccato (v2)'],
    ]) {
      const picker = await projectVersionSelect.find();
      expect(within(picker).getByRole('option', { name: titleLabel })).toHaveValue(project.id);
      // Each open project draws its own picker.
      const projectPicker = projectSelect.get();
      expect(within(projectPicker).getByRole('option', { name: headerLabel })).toHaveValue(project.id);
      fireEvent.change(picker, { target: { value: project.id } });
      expect(await projectVersionSelect.find()).toHaveValue(project.id);
      expect(locationReadout.get()).toHaveTextContent(`/music-video/${project.id}/board`);
      expect(getMusicVideoProject).toHaveBeenCalledWith(project.id, { silent: true });
    }
  });

  it('keeps known versions available while refreshing the family after a fork', async () => {
    const v1 = { ...PROJECT_WITH_CLIP, version: 1 };
    const v2 = { ...v1, id: 'mv-v2', rootProjectId: v1.id, parentProjectId: v1.id, version: 2, name: 'Other take' };
    const newFork = { ...v2, id: 'mv-new-fork', name: 'New take' };
    let failRefresh;
    listMusicVideoProjectVersions.mockResolvedValueOnce([v1, v2]).mockImplementation(() => new Promise((_, reject) => { failRefresh = reject; }));
    getMusicVideoProject.mockImplementation(async id => [v1, v2, newFork].find(project => project.id === id));
    cloneMusicVideoProject.mockResolvedValue(newFork);
    renderMV(`/music-video/${v1.id}/board`);
    await projectVersionSelect.find();
    await openSettings('Project');
    fireEvent.click(await screen.findByRole('button', { name: 'Fork as a new project' }));

    await screen.findByRole('heading', { level: 2, name: newFork.name });
    const picker = projectVersionSelect.get();
    expect(within(picker).getByRole('option', { name: 'v2 · Other take' })).toHaveValue(v2.id);
    await act(async () => failRefresh(new Error('Could not update versions')));
    expect(within(picker).getByRole('option', { name: 'v2 · Other take' })).toHaveValue(v2.id);
  });

  it('omits media type parenthetical in the project picker options', async () => {
    const parentheticalProject = {
      ...PROJECT_WITH_CLIP,
      id: 'mv-exp',
      name: 'You Are the Room - Blueprint v7 (experimental, images)',
    };
    await openProject(parentheticalProject);

    const picker = await projectSwitcher.find();
    const option = Array.from(picker.options).find((opt) => opt.value === 'mv-exp');
    expect(option).toBeDefined();
    expect(option?.textContent).toBe('You Are the Room - Blueprint v7');
  });
});

describe('MusicVideo YouTube audio import (#1945)', () => {
  it('asks for confirmation before deleting a project and allows cancelling or confirming', async () => {
    deleteMusicVideoProject.mockResolvedValue({});
    await openProject({ ...PROJECT_NO_CLIP, libraryArchived: true }, 'setup');
    await openSettings('Project');

    deleteProjectControl.click();
    expect(deleteMusicVideoProject).not.toHaveBeenCalled();
    expect(screen.getByText('Delete?')).toBeTruthy();

    // Cancel deletion
    cancelButton.click();
    expect(deleteMusicVideoProject).not.toHaveBeenCalled();
    expect(deleteProjectControl.get()).toBeTruthy();

    // Arm confirmation again and confirm
    deleteProjectControl.click();
    fireEvent.click(screen.getByRole('button', { name: `Confirm delete project ${PROJECT_NO_CLIP.name}` }));
    await waitFor(() => expect(deleteMusicVideoProject).toHaveBeenCalledWith(PROJECT_NO_CLIP.id, { silent: true }));
  });
});
