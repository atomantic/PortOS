import { openProject, openStage, stagePreloads } from './MusicVideo.testFixtures.jsx';
import { openDisclosure } from '../test/openDisclosure.js';
import { afterEach, beforeAll, beforeEach, describe, it, expect, vi } from 'vitest';
import {
  PROJECT_WITH_CLIP, providerModelsState, PROJECT_NO_CLIP, PROJECT_ANALYZED, MV_ROUTES, settle, STAGE_TABS, openSettings, closeSettings,
  LocationProbe, NavTo, installMusicVideoPageHooks, addSceneButton, aiPlanButton, autonomousRunRegion, cancelButton, castGuideField, changeTrackField, clipPromptField,
  closeShotButton, designAndCompositionMediaField, downloadBundleLink, draftClipBackendField, draftExcerptPreview, finalRenderPreview, locationReadout, midiButton,
  modalDialog, needsAttentionRegion, noProjectsInProgressText, previewPanel, previewSourceField, productionReviewRegion, projectNotFoundText, projectSwitcher,
  renderExcerptButton, renderFinalButton, retryButton, settingsDialog, noStoryboardText, storyboardThumbnails, renderMV, exportProjectBundleItem, openProjectMenu,
} from '../test/musicVideoPageMocks.jsx';
import { MUSIC_VIDEO_STAGES } from '../lib/musicVideoStages.js';
import { render, screen, waitFor, fireEvent, within, act } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate } from '../lib/router/index.js';
import { checkMusicVideoBundle, importMusicVideoBundle, trustImportedMusicVideoSource, createMusicVideoProject, startAutonomousMusicVideo, listMusicVideoProjects, listMusicVideoProjectVersions, planMusicVideoProject, analyzeMusicVideoProject, importMusicVideoTrackLyrics, getMusicVideoProject, approveMusicVideoCastAndSets, stopMusicVideoProduction, buildMusicVideoPublishKit } from '../services/apiMusicVideo.js';
import { developIdea } from '../services/apiBrainThreads.js';
import { getIdeaSuggestions } from '../services/apiBrainIdeas.js';
import { listTrackSummaries } from '../services/apiTracks.js';
import { locator } from '../test/locator.js';

const buildThePublishingKitButton = locator('Role', 'button', { name: 'Build the publishing kit' });
const compositionDocumentPreviewControl = locator('Title', 'Composition document preview');
const drawerSearchReadout = locator('TestId', 'drawer-search');
const historyBackButton = locator('Role', 'button', { name: 'go--1' });
const importProjectBundleField = locator('LabelText', 'Import project bundle');
const newMusicVideoHeading = locator('Role', 'heading', { level: 2, name: 'New music video' });
vi.mock('../services/apiBrainThreads.js', async (importOriginal) => ({ ...(await importOriginal()), listThreads: async () => ({ threads: [] }) }));

installMusicVideoPageHooks();

beforeAll(async () => {
  // Stage navigation assertions share a short interaction budget.
  await Promise.all([
    import('../components/musicVideo/WorkspacePreviewDock.jsx'),
    import('../components/musicVideo/shot/ShotCardHost.jsx'),
    import('../components/musicVideo/stages/CastSetsStage.jsx'),
    import('../components/musicVideo/stages/PlanStage.jsx'),
    stagePreloads.produce(),
    stagePreloads.review(),
  ]);
});

const shotHeading = (id) => document.querySelector(`#scene-${id} [data-shot-heading]`);

describe('MusicVideo stage-only nav URLs (#10303)', () => {
  it('/music-video/board redirects to the newest project at that stage', async () => {
    listMusicVideoProjects.mockResolvedValue([
      { ...PROJECT_NO_CLIP, updatedAt: '2026-01-01T00:00:00Z' },
      { ...PROJECT_WITH_CLIP, updatedAt: '2026-02-01T00:00:00Z' },
    ]);
    getMusicVideoProject.mockResolvedValue(PROJECT_WITH_CLIP);
    renderMV('/music-video/board', <LocationProbe />);
    await waitFor(() => expect(locationReadout.get()).toHaveTextContent('/music-video/mv-1/board'));
    expect(projectNotFoundText.query()).not.toBeInTheDocument();
    expect(await screen.findByRole('heading', { level: 2, name: PROJECT_WITH_CLIP.name })).toBeInTheDocument();
    await waitFor(() => expect(listMusicVideoProjectVersions).toHaveBeenCalledWith(PROJECT_WITH_CLIP.id, { silent: true }));
  });

  it('falls back to the project list when there are no projects', async () => {
    listMusicVideoProjects.mockResolvedValue([]);
    renderMV('/music-video/produce', <LocationProbe />);
    expect(await noProjectsInProgressText.find()).toBeInTheDocument();
    await waitFor(() => expect(locationReadout.get()).toHaveTextContent(/^\/music-video$/));
    expect(projectNotFoundText.query()).not.toBeInTheDocument();
  });
});

describe('MusicVideo stage tabs (#9243)', () => {
  // The dock leaves its players unmounted while folded below xl; these tests drive the desktop dock.
  const realMatchMedia = window.matchMedia;
  beforeEach(() => {
    window.matchMedia = (query) => ({ matches: !query.includes('max-width'), media: query, addEventListener() {}, removeEventListener() {} });
  });
  afterEach(() => { window.matchMedia = realMatchMedia; });

  const renderAt = (path) => renderMV(path, <LocationProbe />);

  const selectedTab = () => within(screen.getByRole('tablist', { name: 'Music video steps' })).getByRole('tab', { selected: true });

  // Uniquely catches Edit shot losing its route (Shots) or the shot's card not opening in the side panel.
  it('opens the shot playing in the preview on Shots in the side panel', async () => {
    await stagePreloads.produce();
    listMusicVideoProjects.mockResolvedValue([{ ...PROJECT_WITH_CLIP, scenes: [{ ...PROJECT_WITH_CLIP.scenes[0], startSec: 0 }] }]);
    renderAt('/music-video/mv-1/cast-sets');
    await screen.findByRole('heading', { level: 2, name: PROJECT_WITH_CLIP.name });
    const dock = await previewPanel.find();
    fireEvent.click(within(dock).getByRole('button', { name: 'Edit shot' }));
    await waitFor(() => expect(locationReadout.get()).toHaveTextContent('/music-video/mv-1/produce/scene/s1'));
    const panel = await waitFor(() => {
      const panel = modalDialog.get();
      expect(panel.querySelector('#scene-s1')).not.toBeNull();
      return panel;
    });
    closeShotButton.click(within(panel));
    await waitFor(() => expect(locationReadout.get()).toHaveTextContent(/\/music-video\/mv-1\/produce$/));
    expect(selectedTab()).toHaveAccessibleName(STAGE_TABS.produce);
  });

  // Uniquely catches the player coming back on Plan, which is checked by reading; watching is on Shots.
  it('opens Plan without a preview', async () => {
    listMusicVideoProjects.mockResolvedValue([PROJECT_WITH_CLIP]);
    renderAt('/music-video/mv-1/board');
    await screen.findByRole('heading', { level: 2, name: PROJECT_WITH_CLIP.name });
    expect(previewPanel.query()).toBeNull();
    await openStage('produce', false);
    expect(previewPanel.get()).toBeInTheDocument();
  });

  it('leads Shots with the player and storyboard approval, keeps approvals off Plan, closes Look with its approval, keeps the run in Project settings and unsaved planning edits across steps', async () => {
    // The storyboard review sits beside the player.
    listMusicVideoProjects.mockResolvedValue([{ ...PROJECT_WITH_CLIP,
      autonomousRun: { status: 'needs-human', stage: 'video', output: {}, brief: {} },
      productionReadiness: { readyForProduction: false, basis: {}, art: { approved: true, problems: [] }, storyboard: { approved: false, problems: [] }, proof: { approved: true, problems: [] } },
    }]);
    renderAt('/music-video/mv-1/cast-sets');
    await screen.findByRole('heading', { level: 2, name: PROJECT_WITH_CLIP.name });
    const review = await productionReviewRegion.find();
    expect(within(review).getByRole('region', { name: 'Approve: Art direction' })).toBeInTheDocument();
    expect(within(review).queryByRole('region', { name: 'Approve: Lyric-timed storyboard' })).toBeNull();
    expect(screen.queryByText('Production approvals')).toBeNull();
    await openDisclosure('Edit art direction and visual guide');
    const castDraft = castGuideField.get(within(review));
    fireEvent.change(castDraft, { target: { value: 'Example unsaved cast direction' } });

    const approvals = { 'cast-sets': 'Art direction', produce: 'Lyric-timed storyboard' };
    for (const stage of ['board', 'produce', 'cast-sets']) {
      await openStage(stage, false);
      // The selected tab also reads its state (", Done") to screen readers; the panel is labelled by the step's heading.
      const title = selectedTab().textContent.split(',')[0];
      const panel = screen.getByRole('tabpanel', { name: title });
      expect(within(panel).getByRole('heading', { level: 3, name: title })).toBeInTheDocument();
      expect(panel).toHaveAccessibleName(title);
      // Plan has no approval: the storyboard is reviewed on Shots.
      if (stage === 'board') {
        expect(productionReviewRegion.query(within(panel))).toBeNull();
        continue;
      }
      const stageReview = await productionReviewRegion.find(within(panel));
      if (stage === 'cast-sets') {
        // Look is reviewed through its visual guide: the step's work comes first and the approval closes it.
        expect(panel.lastElementChild).toBe(stageReview);
      } else {
        // Shots is reviewed by watching: the player leads, the approval beside it, then the work.
        const player = previewPanel.get(within(panel));
        expect(player.compareDocumentPosition(stageReview) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(stageReview.parentElement).toBe(player.parentElement.parentElement);
      }
      expect(within(stageReview).getAllByRole('region', { name: /^Approve: / })).toHaveLength(1);
      expect(within(stageReview).getByRole('region', { name: `Approve: ${approvals[stage]}` })).toBeInTheDocument();
      // The run is no longer a shared panel under every step.
      expect(autonomousRunRegion.query()).toBeNull();
    }
    await openDisclosure('Edit art direction and visual guide');
    expect(castGuideField.get()).toHaveValue('Example unsaved cast direction');

    // The run lives in Project settings › Autopilot, opened from the header.
    fireEvent.click(screen.getByRole('button', { name: /^Autonomous run/ }));
    const drawer = await settingsDialog.find();
    expect(autonomousRunRegion.get(within(drawer))).toBeInTheDocument();
    closeSettings();
    expect(castGuideField.get()).toHaveValue('Example unsaved cast direction');
  });

  it('opens the stage named in the URL, falls back to the project\'s own stage for an unknown one, and the tabs navigate', async () => {
    await stagePreloads.produce();
    listMusicVideoProjects.mockResolvedValue([PROJECT_WITH_CLIP]);
    renderAt('/music-video/mv-1/produce');
    await screen.findByRole('heading', { level: 2, name: PROJECT_WITH_CLIP.name });
    expect(selectedTab()).toHaveTextContent(/^Shots/);
    expect(screen.getByRole('region', { name: 'Composition' })).toBeTruthy();
    expect(addSceneButton.get()).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: STAGE_TABS.board }));
    await waitFor(() => expect(locationReadout.get().textContent).toBe('/music-video/mv-1/board'));
    expect(selectedTab()).toHaveTextContent(/^Storyboard/);
    expect(noStoryboardText.get()).toBeTruthy();
  });

  // Uniquely catches a stage container left unwired from the shell: each step opens from its own deep link.
  it.each(MUSIC_VIDEO_STAGES.map(({ id, label }) => [id, label]))('opens /music-video/:id/%s on its %s tab', async (id, label) => {
    listMusicVideoProjects.mockResolvedValue([PROJECT_WITH_CLIP]);
    renderAt(`/music-video/mv-1/${id}`);
    await screen.findByRole('heading', { level: 2, name: PROJECT_WITH_CLIP.name });
    await waitFor(() => expect(selectedTab()).toHaveTextContent(new RegExp(`^${label}`)));
    expect(locationReadout.get().textContent).toBe(`/music-video/mv-1/${id}`);
    await settle();
  });

  it('falls back to the stage the project is in when the URL names no stage or an unknown one', async () => {
    // Track linked but not analyzed: Setup.
    listMusicVideoProjects.mockResolvedValue([PROJECT_WITH_CLIP]);
    renderAt('/music-video/mv-1/not-a-stage');
    await screen.findByRole('heading', { level: 2, name: PROJECT_WITH_CLIP.name });
    expect(selectedTab()).toHaveTextContent(/^Song/);
  });

  it('keeps the open tab when a stage completes, while the header moves on to the next action', async () => {
    const analyzed = { ...PROJECT_NO_CLIP, audioAnalysis: PROJECT_ANALYZED.audioAnalysis };
    analyzeMusicVideoProject.mockResolvedValue(analyzed);
    await openProject(PROJECT_NO_CLIP);
    expect(selectedTab()).toHaveTextContent(/^Song/);

    fireEvent.click(screen.getByRole('button', { name: 'Analyze song' }));
    await waitFor(() => expect(analyzeMusicVideoProject).toHaveBeenCalledWith('mv-2', { silent: true }));
    // Analysis is done and the shot has no frame or clip: the header now points at making the footage…
    expect(await screen.findByRole('button', { name: 'Make the footage' })).toBeTruthy();
    // …but the tab the director is working in is not pulled out from under them.
    expect(selectedTab()).toHaveTextContent(/^Song/);
  });

  it('every control has exactly one home step or Project settings tab', async () => {
    const project = { ...PROJECT_WITH_CLIP, castAndSets: { status: 'review', revision: 1, plan: {}, images: {} }, audioAnalysis: PROJECT_ANALYZED.audioAnalysis };
    // Each finder searches `root` (the page, or the open settings drawer).
    const steps = {
      setup: {
        'Change track': (root) => changeTrackField.query(root),
        'Song content': (root) => root.queryByRole('radio', { name: 'Vocal song' }),
      },
      story: { Concept: (root) => root.queryByRole('textbox', { name: 'Concept' }) },
      'cast-sets': { 'Cast & Sets check-in': (root) => root.queryByLabelText('Cast & Sets check-in') },
      board: { 'No storyboard for this video': (root) => noStoryboardText.query(root) },
      // Shots: the scene board, its timing tools, the footage, then the composition over it.
      produce: { 'Add scene': (root) => addSceneButton.query(root), 'AI Plan': (root) => aiPlanButton.query(root),
        Footage: () => document.getElementById('mv-generation'), Typography: (root) => root.queryByText(/^Typography —/) },
      review: { 'Render final': (root) => renderFinalButton.query(root), 'Render excerpt': (root) => renderExcerptButton.query(root) },
    };
    const settings = {
      // The render style and the image/video services are set once, here.
      Project: {
        'Render style': () => document.getElementById('mv-toolbar-render-style'),
        'Draft clip backend': (root) => draftClipBackendField.query(root),
        'Clip upscaler': (root) => root.queryByLabelText('Clip upscaler'),
        'SeedVR2 target resolution': (root) => root.queryByLabelText('SeedVR2 target resolution'),
        Media: (root) => designAndCompositionMediaField.query(root),
      },
      Audio: { MIDI: (root) => midiButton.query(root) },
      Autopilot: { 'Automation brief': (root) => root.queryByLabelText('Automation brief'), 'Start production': (root) => root.queryByRole('button', { name: /Start production/ }) },
      Files: { 'Export bundle': (root) => root.queryByRole('button', { name: /^Export bundle$/ }) },
    };
    // Importing a file is deliberately offered twice: a guide is imported where it is chosen (Look),
    // and any other development file in Project settings › Files.
    const importFile = (root) => root.queryByLabelText('Import development file');
    await openProject(project);
    for (const [stage, own] of Object.entries(steps)) {
      await openStage(stage, false);
      if (stage === 'produce') {
        await openDisclosure('Shot timing'); // its tools render on first open
        fireEvent.click(within(storyboardThumbnails.get()).getAllByRole('button')[0]);
        const shot = await modalDialog.find();
        expect(clipPromptField.get(within(shot))).toBeInTheDocument();
        closeShotButton.click(within(shot));
      } else {
        expect(clipPromptField.query()).toBeNull();
      }
      for (const [name, find] of Object.entries(own)) expect(find(screen), `${name} on ${stage}`).toBeTruthy();
      for (const [other, theirs] of [...Object.entries(steps), ...Object.entries(settings)]) {
        if (other === stage) continue;
        for (const [name, find] of Object.entries(theirs)) expect(find(screen), `${name} must not be on ${stage}`).toBeFalsy();
      }
      expect(!!importFile(screen), `Import development file on ${stage}`).toBe(stage === 'cast-sets');
    }
    // The drawer opens over the last step; only the open settings tab's controls are in it.
    for (const [tab, own] of Object.entries(settings)) {
      await openSettings(tab);
      const drawer = within(settingsDialog.get());
      for (const [name, find] of Object.entries(own)) expect(find(drawer), `${name} in ${tab} settings`).toBeTruthy();
      for (const [other, theirs] of [...Object.entries(steps), ...Object.entries(settings)]) {
        if (other === tab) continue;
        for (const [name, find] of Object.entries(theirs)) {
          const found = find(drawer);
          expect(!!found && settingsDialog.get().contains(found), `${name} must not be in ${tab} settings`).toBe(false);
        }
      }
      expect(!!importFile(drawer), `Import development file in ${tab} settings`).toBe(tab === 'Files');
      closeSettings();
    }
  });

  describe('the sticky header\'s next action', () => {
    it('runs the autopilot for a fresh autopilot project', async () => {
      // The check-in is already skipped, so the run goes straight from analysis to the plan.
      const project = { ...PROJECT_NO_CLIP, scenes: [], lyricCues: [], castAndSets: { status: 'skipped' }, automation: { tools: ['image:local'], guidance: '', budgetUsd: null } };
      const analyzed = { ...project, audioAnalysis: PROJECT_ANALYZED.audioAnalysis };
      analyzeMusicVideoProject.mockResolvedValue(analyzed);
      importMusicVideoTrackLyrics.mockResolvedValue({ project: analyzed, imported: 0, markers: 0 });
      planMusicVideoProject.mockResolvedValue({ project: analyzed, scenesAdded: 1, promptsSeeded: false });
      await openProject(project);
      fireEvent.click(screen.getByRole('button', { name: 'Run autopilot' }));
      await waitFor(() => expect(analyzeMusicVideoProject).toHaveBeenCalledWith(project.id, { silent: true }));
      await waitFor(() => expect(planMusicVideoProject).toHaveBeenCalledWith(project.id, { seedPrompts: true }, { silent: true }));
    });

    it('keeps the Cast & Sets reference check-in available from its tab', async () => {
      const waiting = {
        ...PROJECT_ANALYZED, scenes: [], lyricCues: [], automation: { tools: ['image:local'], guidance: '', budgetUsd: null },
        castAndSets: { status: 'review', revision: 1, plan: {}, images: {} },
      };
      const approved = { ...waiting, castAndSets: { ...waiting.castAndSets, status: 'approved' } };
      approveMusicVideoCastAndSets.mockResolvedValue({ project: approved, stage: approved.castAndSets });
      importMusicVideoTrackLyrics.mockResolvedValue({ project: approved, imported: 0, markers: 0 });
      planMusicVideoProject.mockResolvedValue({ project: approved, scenesAdded: 1, promptsSeeded: false });
      await openProject(waiting, 'setup');
      await openStage('cast-sets');
      fireEvent.click(screen.getByRole('button', { name: /Approve & continue/ }));
      await waitFor(() => expect(approveMusicVideoCastAndSets).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(planMusicVideoProject).toHaveBeenCalled());
    });

    it('stops a running production run and shows what it has spent against its cap', async () => {
      const run = {
        id: 'run-1', status: 'running', interrupted: false, directive: '', stopReason: null, error: null, pool: [],
        limits: { maxGenerations: 12, maxReviewAttempts: 3, spendCapUsd: 20 }, usage: { generations: 3, spentUsd: 4.5 }, steps: [],
      };
      const project = { ...PROJECT_ANALYZED, productionRuns: [run] };
      stopMusicVideoProduction.mockResolvedValue({ project, run });
      await openProject(project);
      await openStage('produce', false);
      expect(screen.getByText('$4.50 / $20.00')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Stop production' }));
      await waitFor(() => expect(stopMusicVideoProduction).toHaveBeenCalledWith('mv-3', 'run-1', { silent: true }));
    });

    it('keeps the attention row for a parked production run the Autopilot button does not report', async () => {
      const run = {
        id: 'run-2', status: 'needs-human', interrupted: false, directive: '', stopReason: 'Example stop reason', error: null, pool: [],
        limits: { maxGenerations: 12, maxReviewAttempts: 3, spendCapUsd: 20 }, usage: { generations: 3, spentUsd: 4.5 }, steps: [],
      };
      await openProject({ ...PROJECT_ANALYZED, productionRuns: [run] });
      await openStage('produce', false);
      // "needs-human" has no Resume and the header's Autopilot button stays plain, so the row is the only signal.
      const banner = needsAttentionRegion.get();
      expect(within(banner).getByText('Production needs you')).toBeTruthy();
    });

    it('builds the kit from the Release assets card once; the checklist row has no build button', async () => {
      await openProject({ ...PROJECT_WITH_CLIP, renderHistoryId: 'rh-9' }, 'publish');
      expect(buildMusicVideoPublishKit).not.toHaveBeenCalled();
      const build = await screen.findByRole('button', { name: 'Build publishing kit' });
      expect(screen.queryByRole('button', { name: 'Build the kit' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Open release assets' })).toBeTruthy();
      expect(screen.getAllByRole('button', { name: /Build (the )?publishing kit/ }).length).toBeLessThanOrEqual(2);
      fireEvent.click(build);
      await waitFor(() => expect(buildMusicVideoPublishKit).toHaveBeenCalledTimes(1));
      expect(buildMusicVideoPublishKit.mock.calls[0][0]).toBe(PROJECT_WITH_CLIP.id);
      expect(build).toBeDisabled();
    });

    // Catches an open but untouched setup form locking every step, and a real unsaved change leaving no way back to it.
    it('locks the other steps only for a changed creative setup, and leads back to it', async () => {
      await openProject({ ...PROJECT_WITH_CLIP, audioAnalysis: PROJECT_ANALYZED.audioAnalysis, renderHistoryId: 'rh-9' }, 'story');
      await act(async () => {});
      const setup = () => screen.getByRole('region', { name: 'Creative setup' });
      expect(within(setup()).getByRole('button', { name: 'Save creative setup' })).toBeInTheDocument();
      expect(buildThePublishingKitButton.get()).toBeEnabled();
      fireEvent.change(within(setup()).getByLabelText('Name'), { target: { value: 'Example singer' } });
      const build = buildThePublishingKitButton.get();
      expect(build).toBeDisabled();
      expect(build).toHaveAttribute('title', 'Save or cancel the creative setup before building the publishing kit.');
      fireEvent.click(build);
      expect(buildMusicVideoPublishKit).not.toHaveBeenCalled();
      expect(screen.queryByRole('button', { name: 'Open the creative setup' })).toBeNull();
      await openStage('produce', false);
      fireEvent.click(screen.getByRole('button', { name: 'Open the creative setup' }));
      await waitFor(() => expect(selectedTab()).toHaveTextContent(/^Story/));
      await waitFor(() => expect(setup()).toHaveFocus());
      expect(within(setup()).getByLabelText('Name')).toHaveValue('Example singer');
      cancelButton.click();
      buildThePublishingKitButton.click();
      await waitFor(() => expect(buildMusicVideoPublishKit).toHaveBeenCalledTimes(1));
      expect(selectedTab()).toHaveTextContent(/^Publish/);
    });

    it('takes a finished project on to its release (#9281)', async () => {
      await openProject({ ...PROJECT_WITH_CLIP, audioAnalysis: PROJECT_ANALYZED.audioAnalysis, renderHistoryId: 'rh-9' });
      await openStage('produce', false);
      buildThePublishingKitButton.click();
      await waitFor(() => expect(selectedTab()).toHaveTextContent(/^Publish/));
      expect(screen.getByRole('region', { name: 'Release assets' })).toBeTruthy();
      await waitFor(() => expect(buildMusicVideoPublishKit).toHaveBeenCalledWith(PROJECT_WITH_CLIP.id, { silent: true }));
      expect(screen.getByRole('button', { name: /Build publishing kit/ })).toBeDisabled();
    });
  });

  describe('docked preview', () => {
    const DOCUMENT = { directory: 'music-video/mv-doc/composition/doc-a', entry: 'index.html', updatedAt: '2026-01-01T00:00:00.000Z', source: { kind: 'template', name: 'layered' }, files: 9, bytes: 90000 };
    const docProject = {
      ...PROJECT_WITH_CLIP,
      id: 'mv-doc',
      name: 'Document Project',
      audioAnalysis: null,
      composition: { version: 1, mode: 'document', textCues: [], style: { color: '#ffffff', font: 'sans' }, posterSec: null, document: DOCUMENT },
      scenes: [
        { sceneId: 's1', order: 0, prompt: 'a', referenceImageId: 'img1', videoHistoryId: 'h1', startSec: 0, endSec: 4 },
        { sceneId: 's2', order: 1, prompt: 'b', referenceImageId: 'img1', videoHistoryId: 'h1', startSec: 4, endSec: 8 },
      ],
    };

    it('docks the preview on every stage and seeks it to a scene\'s start when its card is opened', async () => {
      listTrackSummaries.mockResolvedValue([{ id: 't1', title: 'Neon Song', audioFilename: 'neon.mp3' }]);
      await openProject(docProject, 'setup');
      expect(await compositionDocumentPreviewControl.find()).toBeTruthy();

      await openStage('produce', false);
      expect(compositionDocumentPreviewControl.get()).toBeTruthy();
      await waitFor(() => expect(screen.getByText('0.00s / 60.0s')).toBeTruthy());
      fireEvent.click(screen.getByRole('button', { name: 'Open Shot 2' }));
      await waitFor(() => expect(screen.getByText('4.00s / 60.0s')).toBeTruthy());
      fireEvent.click(screen.getByRole('button', { name: 'Previous shot' }));
      await waitFor(() => expect(screen.getByText('0.00s / 60.0s')).toBeTruthy());
    });

    it('falls back to the latest finished draft excerpt when there is no composition document', async () => {
      const project = {
        ...PROJECT_WITH_CLIP,
        excerpts: [
          { id: 'mve-1', startSec: 0, endSec: 10, status: 'complete', filename: 'excerpt-old.mp4', notes: [] },
          { id: 'mve-2', startSec: 10, endSec: 20, status: 'complete', filename: 'excerpt-new.mp4', notes: [] },
        ],
      };
      // Final render plays the newest draft; Storyboard leads with the storyboard animatic instead.
      await openProject(project, 'review');
      const player = await draftExcerptPreview.find();
      expect(player.getAttribute('src')).toBe('/data/videos/excerpt-new.mp4');
      expect(compositionDocumentPreviewControl.query()).toBeNull();
      // Every finished draft stays reachable from the dock's source picker.
      fireEvent.change(previewSourceField.get(), { target: { value: 'excerpt:mve-1' } });
      await waitFor(() => expect(draftExcerptPreview.get().getAttribute('src')).toBe('/data/videos/excerpt-old.mp4'));
      await openStage('cast-sets', false);
      await waitFor(() => expect(previewSourceField.get()).toHaveValue('excerpt:mve-1'));
    });

    // Uniquely catches resizing the Look/Publish preview remounting its player or resetting the chosen source.
    it('expands the Look and Publish preview into the main column and returns the same player to the sidebar', async () => {
      const project = {
        ...PROJECT_WITH_CLIP,
        renderHistoryId: 'rh-9',
        excerpts: [{ id: 'mve-1', startSec: 0, endSec: 10, status: 'complete', filename: 'excerpt-old.mp4', notes: [] }],
      };
      await openProject(project, 'cast-sets');
      fireEvent.change(previewSourceField.get(), { target: { value: 'excerpt:mve-1' } });
      for (const stage of ['cast-sets', 'publish']) {
        if (stage === 'publish') await openStage(stage, false);
        const player = await draftExcerptPreview.find();
        player.currentTime = 3;
        fireEvent.timeUpdate(player);
        const dock = previewPanel.get().closest('.max-xl\\:order-first');
        fireEvent.click(screen.getByRole('button', { name: 'Expand preview into main area' }));
        expect(dock).toHaveClass('xl:col-start-2', 'xl:row-start-1');
        expect(screen.getByRole('tabpanel')).toHaveClass('xl:row-start-2');
        expect(draftExcerptPreview.get()).toBe(player);
        expect(player.currentTime).toBe(3);
        expect(previewSourceField.get()).toHaveValue('excerpt:mve-1');
        const restore = screen.getByRole('button', { name: 'Return preview to sidebar' });
        expect(restore).toHaveAttribute('aria-pressed', 'true');
        fireEvent.click(restore);
        expect(dock).toHaveClass('xl:sticky');
        expect(screen.getByRole('tabpanel')).not.toHaveClass('xl:row-start-2');
        expect(draftExcerptPreview.get()).toBe(player);
        expect(player.currentTime).toBe(3);
      }
      await openStage('board', false);
      expect(screen.queryByRole('button', { name: 'Expand preview into main area' })).toBeNull();
    });

    // Uniquely catches a CSS-hidden folded dock still downloading its media below xl (#24341).
    it('mounts no player in the folded dock below xl', async () => {
      window.matchMedia = (query) => ({ matches: query.includes('max-width'), media: query, addEventListener() {}, removeEventListener() {} });
      await openProject({ ...PROJECT_WITH_CLIP, renderHistoryId: 'rh-9' }, 'setup');
      expect(await previewSourceField.find()).toBeInTheDocument();
      expect(finalRenderPreview.query()).toBeNull();
    });

    it('plays the final render first and keeps a picked draft across stage tabs', async () => {
      const project = {
        ...PROJECT_WITH_CLIP,
        renderHistoryId: 'rh-9',
        excerpts: [{ id: 'mve-1', startSec: 0, endSec: 10, status: 'complete', filename: 'excerpt-old.mp4', notes: [] }],
      };
      await openProject(project, 'setup');
      const final = await finalRenderPreview.find();
      expect(final.getAttribute('src')).toBe('/data/videos/final.mp4');
      fireEvent.change(previewSourceField.get(), { target: { value: 'excerpt:mve-1' } });
      await waitFor(() => expect(draftExcerptPreview.get().getAttribute('src')).toBe('/data/videos/excerpt-old.mp4'));
      await openStage('cast-sets', false);
      expect(draftExcerptPreview.get().getAttribute('src')).toBe('/data/videos/excerpt-old.mp4');
      expect(finalRenderPreview.query()).toBeNull();
    });

    it('keeps the dock with an empty state when there is nothing to play yet', async () => {
      await openProject({ ...PROJECT_WITH_CLIP, trackId: null, uploadedAudioFilename: null });
      await openStage('produce', false);
      const dock = previewPanel.get();
      expect(dock).toHaveTextContent('Nothing to play yet');
      expect(previewSourceField.query(within(dock))).toBeNull();
      expect(compositionDocumentPreviewControl.query(within(dock))).toBeNull();
      expect(draftExcerptPreview.query(within(dock))).toBeNull();
    });

    it('plays the storyboard animatic when the project has a track and shots but no document or finished excerpt', async () => {
      await openProject(PROJECT_WITH_CLIP);
      await openStage('produce', false);
      const dock = previewPanel.get();
      expect(dock).toHaveTextContent('Storyboard animatic');
      expect(dock).not.toHaveTextContent('Nothing to play yet');
    });
  });
});

describe('direct production review navigation', () => {
  it.each([true, false])('opens replacement controls for a registered proof (approved: %s) and restores navigation', async (approved) => {
    await Promise.all([stagePreloads.review(), stagePreloads.produce()]);
    const project = { ...PROJECT_ANALYZED,
      productionReview: { proof: { excerptId: 'proof-1', basis: 'old' }, approvals: approved ? { proof: { excerptId: 'proof-1' } } : {} },
      excerpts: [{ id: 'proof-1', status: 'complete', filename: 'proof.mp4', startSec: 0, endSec: 12, dependencyState: { status: 'stale' } }],
    };
    listMusicVideoProjects.mockResolvedValue([project]);
    renderMV('/music-video/mv-3/review', <><LocationProbe /><NavTo to={-1} /><NavTo to={1} /></>);
    const link = await screen.findByRole('link', { name: 'Open proof controls' });
    expect(link).toHaveAttribute('href', '/music-video/mv-3/produce#mv-review-render');
    fireEvent.click(link);
    expect(await screen.findByRole('button', { name: 'Render a new proof' })).toBeEnabled();
    await waitFor(() => expect(document.getElementById('mv-review-render')).toHaveFocus());
    expect(locationReadout.get()).toHaveTextContent('/produce#mv-review-render');
    historyBackButton.click();
    expect(await screen.findByRole('link', { name: 'Open proof controls' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'go-1' }));
    expect(await screen.findByRole('button', { name: 'Render a new proof' })).toBeEnabled();
  });

  it('focuses the exact step on repeated clicks and restores its deep link with Back/Forward without approval', async () => {
    await stagePreloads.review();
    const project = { ...PROJECT_ANALYZED, scenes: [], castAndSets: { status: 'skipped' }, composition: { mode: 'document' },
      productionReview: { draft: { lyricsMode: 'instrumental', storyboardSource: 'document', storyboard: [{ id: 'shot-1' }, { id: 'shot-2' }] } },
      productionReadiness: { readyForProduction: false, basis: {}, art: { approved: false, problems: [] },
        storyboard: { approved: false, problems: ['Approve art first'] }, proof: { approved: false, problems: ['Approve storyboard first'] } } };
    listMusicVideoProjects.mockResolvedValue([project]);
    renderMV('/music-video/mv-3/review', <><LocationProbe /><NavTo to={-1} /><NavTo to={1} /></>);
    // A skipped sheet left nothing written, so the header sends the director to write it, not to approve it.
    const action = await screen.findByRole('button', { name: 'Write art direction' });
    expect(projectSwitcher.get().querySelector(`option[value="${project.id}"]`).textContent).toBe(project.name);
    fireEvent.click(action);
    // The editor mounts folded at the bottom of the Look step; the jump unfolds it and focuses its first field.
    await waitFor(() => expect(castGuideField.get()).toHaveFocus());
    expect(castGuideField.get().closest('details').open).toBe(true);
    expect(locationReadout.get()).toHaveTextContent('/cast-sets#mv-art-direction-editor');
    // With nothing to review the approval is one quiet line, not instructions and a disabled button.
    const art = document.getElementById('mv-review-art');
    expect(art).toHaveAccessibleName('Approve: Art direction');
    expect(art).toHaveTextContent('Opens once the art direction is written and a visual guide is chosen.');
    expect(within(art).queryByRole('button', { name: 'Approve art direction' })).toBeNull();
    expect(art.className).not.toContain('border-port-accent');
    expect(screen.queryByLabelText('Instance password for this approval')).toBeNull();
    historyBackButton.click();
    expect(locationReadout.get()).toHaveTextContent('/review');
    fireEvent.click(screen.getByRole('button', { name: 'go-1' }));
    await waitFor(() => expect(castGuideField.get()).toHaveFocus());
  });
});

describe('stage checklist and project options', () => {
  it('shows the Previz doneWhen line under the step title instead of hiding it behind an empty checklist', async () => {
    const previzStage = MUSIC_VIDEO_STAGES.find((stage) => stage.id === 'previz');
    expect(previzStage?.doneWhen).toBeTruthy();
    await openProject(PROJECT_NO_CLIP, 'previz');
    expect(screen.getByText(previzStage.doneWhen)).toBeInTheDocument();
  });
});

describe('MusicVideo deep-linking and drawer URL routing (#10168)', () => {
  it('opens scene expanded when loaded via /music-video/:projectId/:stage/scene/:sceneId', async () => {
    listMusicVideoProjects.mockResolvedValue([PROJECT_WITH_CLIP]);
    renderMV(`/music-video/${PROJECT_WITH_CLIP.id}/board/scene/s1`);
    // The open drawer makes the project header inert, so wait for the drawer itself.
    const dialog = await modalDialog.find();
    await waitFor(() => expect(dialog).toContainElement(document.getElementById('scene-s1')));
    expect(document.getElementById('mv-project-picker')).toHaveValue(PROJECT_WITH_CLIP.id);
  });

  it('routes /music-video/:projectId/scene/:sceneId directly to board stage with scene expanded', async () => {
    listMusicVideoProjects.mockResolvedValue([PROJECT_WITH_CLIP]);
    renderMV(`/music-video/${PROJECT_WITH_CLIP.id}/scene/s1`);
    // The open drawer makes the project header inert, so wait for the drawer itself.
    const dialog = await modalDialog.find();
    await waitFor(() => expect(dialog).toContainElement(document.getElementById('scene-s1')));
    expect(document.getElementById('mv-project-picker')).toHaveValue(PROJECT_WITH_CLIP.id);
  });

  it('opens create project drawer via ?new=project and autonomous drawer via ?new=autonomous', async () => {
    listMusicVideoProjects.mockResolvedValue([PROJECT_WITH_CLIP]);
    const { unmount } = renderMV('/music-video?new=project');
    expect(await newMusicVideoHeading.find()).toBeInTheDocument();
    unmount();

    renderMV('/music-video?new=autonomous');
    expect(await screen.findByRole('heading', { level: 2, name: 'Autonomous music video' })).toBeInTheDocument();
  });

  it('starts a video from an idea: its text is in the form to edit, and the new project is linked to it', async () => {
    const idea = { source: { kind: 'brain.idea', id: 'idea-1' }, title: 'Moon garden', text: 'A garden that only grows at night.', excerpt: 'A garden', createdAt: '2026-01-01T00:00:00.000Z' };
    getIdeaSuggestions.mockResolvedValue({ ideas: [idea] });
    createMusicVideoProject.mockResolvedValueOnce({ ...PROJECT_NO_CLIP, id: 'mv-idea', name: idea.title, trackId: null });
    renderMV('/music-video?new=project', <LocationProbe />);
    fireEvent.click(await screen.findByRole('button', { name: 'Start from an idea' }));
    fireEvent.click(screen.getByRole('button', { name: /Moon garden/ }));
    expect(screen.getByLabelText('Name')).toHaveValue('Moon garden');
    const concept = screen.getByLabelText(/^Concept, from your idea/);
    expect(concept).toHaveValue(idea.text);
    expect(createMusicVideoProject).not.toHaveBeenCalled();
    fireEvent.change(concept, { target: { value: 'A garden that only grows at noon.' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Create autopilot project' })));
    expect(createMusicVideoProject.mock.calls.at(-1)[0]).toMatchObject({ name: 'Moon garden', concept: { prompt: 'A garden that only grows at noon.' } });
    expect(developIdea).toHaveBeenCalledWith(idea.source, 'music-video', { targetId: 'mv-idea' });
    getIdeaSuggestions.mockResolvedValue({ ideas: [] });
  });

  it.each([
    { drawer: 'project', open: 'New project', title: 'New music video', input: 'Name', submit: 'Create autopilot project' },
    { drawer: 'autonomous', open: 'Autonomous', title: 'Autonomous music video', input: 'Prompt', submit: 'Start autonomous video' },
  ])('opens the workspace after submitting the $drawer drawer and returns to the index on Back', async ({ drawer, open, title, input, submit }) => {
    const project = { ...PROJECT_NO_CLIP, id: 'mv-created', name: 'Example music video', trackId: null };
    const autonomous = drawer === 'autonomous';
    const start = autonomous ? startAutonomousMusicVideo : createMusicVideoProject;
    start.mockResolvedValueOnce(autonomous ? { project } : project);
    if (autonomous) providerModelsState.providers = [{ id: 'example-api', name: 'Example API', type: 'api', defaultModel: 'example-model' }];
    const SearchProbe = () => <span data-testid="drawer-search">{useLocation().search}</span>;

    try {
      renderMV('/music-video', <><LocationProbe /><SearchProbe /><NavTo to={-1} /></>);
      await act(async () => fireEvent.click(screen.getByRole('button', { name: open })));
      const dialog = await screen.findByRole('dialog', { name: title });
      expect(drawerSearchReadout.get()).toHaveTextContent(`?new=${drawer}`);
      fireEvent.change(within(dialog).getByLabelText(input), { target: { value: project.name } });
      if (autonomous) {
        fireEvent.change(within(dialog).getByLabelText('Code authoring provider'), { target: { value: 'example-api' } });
      }
      const submitButton = within(dialog).getByRole('button', { name: submit });
      expect(submitButton).toBeEnabled();
      await act(async () => {
        fireEvent.click(submitButton);
        if (!autonomous) fireEvent.click(submitButton);
      });

      expect(start).toHaveBeenCalledTimes(1);
      expect(locationReadout.get().textContent).toBe(`/music-video/${project.id}`);
      expect(drawerSearchReadout.get()).toBeEmptyDOMElement();
      expect(await screen.findByRole('heading', { level: 2, name: project.name })).toBeInTheDocument();
      expect(screen.queryByRole('dialog', { name: title })).not.toBeInTheDocument();

      await act(async () => historyBackButton.click());
      expect(locationReadout.get().textContent).toBe('/music-video');
      expect(drawerSearchReadout.get()).toBeEmptyDOMElement();
      expect(screen.queryByRole('dialog', { name: title })).not.toBeInTheDocument();
    } finally {
      providerModelsState.providers = [];
    }
  });

  it('updates the URL when a scene is expanded and removes it when collapsed', async () => {
    await stagePreloads.produce();
    listMusicVideoProjects.mockResolvedValue([PROJECT_WITH_CLIP]);
    renderMV(`/music-video/${PROJECT_WITH_CLIP.id}/produce`, <LocationProbe />);
    await screen.findByRole('heading', { level: 2, name: PROJECT_WITH_CLIP.name });
    expect(locationReadout.get()).toHaveTextContent(`/music-video/${PROJECT_WITH_CLIP.id}/produce`);

    expect(document.getElementById('scene-s1')).toBeNull();
    const thumbnail = screen.getByRole('button', { name: /^Open (Shot 1|Scene 1)/ });
    await act(async () => fireEvent.click(thumbnail));
    expect(document.getElementById('scene-s1')).toBeInTheDocument();
    expect(locationReadout.get()).toHaveTextContent(`/music-video/${PROJECT_WITH_CLIP.id}/produce/scene/s1`);

    await act(async () => closeShotButton.click());
    expect(locationReadout.get()).toHaveTextContent(`/music-video/${PROJECT_WITH_CLIP.id}/produce`);
    expect(document.getElementById('scene-s1')).toBeNull();
    expect(thumbnail).toHaveFocus();
    await settle();
  });

  it('keeps scene routing and focus together when j/k switches the inspector', async () => {
    await stagePreloads.produce();
    const first = { ...PROJECT_WITH_CLIP.scenes[0], sceneId: 's1', order: 0 };
    listMusicVideoProjects.mockResolvedValue([{ ...PROJECT_WITH_CLIP, scenes: [first, { ...first, sceneId: 's2', order: 1 }] }]);
    renderMV(`/music-video/${PROJECT_WITH_CLIP.id}/produce/scene/s1`, <LocationProbe />);
    // The project header is inert as soon as the inspector opens; wait for the scene itself.
    await waitFor(() => expect(shotHeading('s1')).not.toBeNull());
    expect(document.getElementById('mv-project-picker')).toHaveValue(PROJECT_WITH_CLIP.id);
    shotHeading('s1').focus();
    await act(async () => fireEvent.keyDown(document.activeElement, { key: 'j' }));
    expect(locationReadout.get()).toHaveTextContent(`/music-video/${PROJECT_WITH_CLIP.id}/produce/scene/s2`);
    expect(document.querySelector('#scene-s1')).toBeNull();
    expect(shotHeading('s2')).toHaveFocus();
    expect(document.querySelectorAll('video[src^="/data/videos/"]')).toHaveLength(1);
    await act(async () => fireEvent.keyDown(document.activeElement, { key: 'k' }));
    expect(locationReadout.get()).toHaveTextContent(`/music-video/${PROJECT_WITH_CLIP.id}/produce/scene/s1`);
    expect(document.querySelector('#scene-s2')).toBeNull();
    expect(shotHeading('s1')).toHaveFocus();
  });

  it('closes open drawer on back navigation', async () => {
    listMusicVideoProjects.mockResolvedValue([PROJECT_WITH_CLIP]);
    let routerNavigate;
    function NavigateGrabber() {
      const navigate = useNavigate();
      routerNavigate = navigate;
      return null;
    }
    render(
      <MemoryRouter initialEntries={['/music-video', '/music-video?new=project']}>
        <NavigateGrabber />
        {MV_ROUTES}
      </MemoryRouter>
    );
    expect(await newMusicVideoHeading.find()).toBeInTheDocument();
    act(() => routerNavigate(-1));
    await waitFor(() => expect(newMusicVideoHeading.query()).not.toBeInTheDocument());
  });

  it('renders ListLoadError with retry when universe names fail to load in create project drawer', async () => {
    const { listUniverseNames } = await import('../services/apiUniverseBuilder.js');
    listUniverseNames.mockReset();
    listUniverseNames.mockRejectedValueOnce(new Error('Universes offline'));
    listMusicVideoProjects.mockResolvedValue([PROJECT_WITH_CLIP]);

    renderMV('/music-video?new=project');

    expect(await newMusicVideoHeading.find()).toBeInTheDocument();
    expect(await screen.findByText(/Could not load universes/)).toBeInTheDocument();

    listUniverseNames.mockResolvedValueOnce([{ id: 'u1', name: 'Cyberverse' }]);
    retryButton.click();

    await waitFor(() => {
      expect(screen.queryByText(/Could not load universes/)).not.toBeInTheDocument();
    });
    expect(screen.getByRole('option', { name: 'Cyberverse' })).toBeInTheDocument();
  });
});

describe('Music Video native bundles', () => {
  it('uploads from the project list and navigates to the imported project', async () => {
    listMusicVideoProjects.mockResolvedValue([]);
    importMusicVideoBundle.mockResolvedValue({ project: { id: 'mv-imported' } });
    renderMV('/music-video', <LocationProbe />);
    const input = await importProjectBundleField.find();
    const file = new File(['bundle'], 'music-video.zip', { type: 'application/zip' });
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect(importMusicVideoBundle).toHaveBeenCalledWith(file, { silent: true }));
    await waitFor(() => expect(locationReadout.get()).toHaveTextContent('/music-video/mv-imported'));
  });

  it('explains what a bundle can contain when an import fails', async () => {
    listMusicVideoProjects.mockResolvedValue([]);
    importMusicVideoBundle.mockRejectedValue(new Error('Bundle is missing project.json.'));
    renderMV('/music-video', <LocationProbe />);
    const input = await importProjectBundleField.find();
    fireEvent.change(input, { target: { files: [new File(['bundle'], 'bad.zip', { type: 'application/zip' })] } });
    const message = await screen.findByText('Bundle is missing project.json.');
    expect(message.textContent).not.toMatch(/\.\./);
    expect(screen.getByText(/Bundles support footage, code, and document compositions/)).toBeInTheDocument();
    expect(screen.getByText(/Blender films, Eidoverse scenes and code shots are not supported/)).toBeInTheDocument();
    expect(locationReadout.get()).toHaveTextContent('/music-video');
  });

  it('keeps the filter row as the first line under the header and shows no support note there', async () => {
    listMusicVideoProjects.mockResolvedValue([]);
    renderMV('/music-video', <LocationProbe />);
    const filter = await screen.findByRole('group', { name: 'Filter projects by status' });
    expect(screen.queryByText(/Preview, not a full backup/)).not.toBeInTheDocument();
    expect(screen.getByText('Import project bundle')).toHaveAttribute('title', expect.stringMatching(/Preview, not a full backup/));
    expect(filter).toBeInTheDocument();
  });

  it('offers the streaming export on the selected project', async () => {
    listMusicVideoProjects.mockResolvedValue([PROJECT_WITH_CLIP]);
    getMusicVideoProject.mockResolvedValue(PROJECT_WITH_CLIP);
    renderMV('/music-video/mv-1/board', <LocationProbe />);
    await screen.findByRole('heading', { level: 2, name: PROJECT_WITH_CLIP.name });
    checkMusicVideoBundle.mockResolvedValue({ ok: true, omitted: ['Excerpt renders'] });
    exportProjectBundleItem.click(openProjectMenu());
    expect(await downloadBundleLink.find()).toHaveAttribute('href', '/api/music-video/mv-1/bundle-stream');
  });
});

it('requires a source review before trusting an imported Music Video', async () => {
  const project = { ...PROJECT_WITH_CLIP, importedCodeInert: true, bundleImport: { requiresCodeTrust: true, notes: [] } };
  listMusicVideoProjects.mockResolvedValue([project]);
  getMusicVideoProject.mockResolvedValue(project);
  trustImportedMusicVideoSource.mockResolvedValue({ ...project, importedCodeInert: undefined });
  renderMV('/music-video/mv-1/board', <LocationProbe />);
  const button = await screen.findByRole('button', { name: 'Trust imported source' });
  expect(button).toBeDisabled();
  fireEvent.click(screen.getByLabelText('I reviewed this source and trust it to run locally.'));
  expect(button).toBeEnabled();
  fireEvent.click(button);
  await waitFor(() => expect(trustImportedMusicVideoSource).toHaveBeenCalledWith('mv-1', { silent: true }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Trust imported source' })).not.toBeInTheDocument());
});
