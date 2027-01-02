import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('../models/DefaultModelWidget', () => ({ DefaultModelRunsOn: () => <span>Runs on Claude Code</span> }));
vi.mock('../../hooks/useDefaultModel', () => ({
  default: () => ({ status: 'ready', source: 'browser', providerId: 'claude', model: 'opus', effort: 'high' }),
  defaultModelSelection: (snapshot) => ({ providerId: snapshot.providerId, model: snapshot.model, effort: snapshot.effort }),
}));
const api = vi.hoisted(() => ({
  getProjectReviews: vi.fn(),
  requestProjectReview: vi.fn(),
  decideProjectReviewFinding: vi.fn(),
  applyProjectReviewFindings: vi.fn(),
  cancelProjectReview: vi.fn(),
}));
vi.mock('../../services/apiProjectReviews.js', () => api);
const listeners = vi.hoisted(() => new Map());
vi.mock('../../services/socket', () => ({
  default: { on: (event, handler) => listeners.set(event, handler), off: (event) => listeners.delete(event) },
}));

import { MemoryRouter } from '../../lib/router/index.js';
import { filmLookPreset } from '../../lib/filmLook.js';
import { SHOT_SETTING_FIELDS } from '../../../../server/lib/projectReview/shotSettingFields.js';
import ProjectReviewDrawer from './ProjectReviewDrawer';
import { shotSettingLines } from '../film/shotSettingLines.js';

const reported = {
  id: 'prv-1', mode: 'review', status: 'reported', createdAt: '2026-12-22T10:00:00.000Z', providerId: 'claude', model: 'opus', effort: 'high',
  note: '', taskId: 'task-1', prompt: 'Director\'s review ...', summary: 'Strong opening; the bridge drags.', changes: [], links: [],
  findings: [
    { id: 'f1', area: 'prompts', severity: 'high', title: 'Vague clip prompt', recommendation: 'Name the action', status: 'open',
      edit: { type: 'shot-text', sceneId: 's1', field: 'prompt', value: 'She turns toward the window.' } },
    { id: 'f2', area: 'edit', severity: 'medium', title: 'Recut the bridge', recommendation: 'Cut on the downbeat', status: 'open' },
  ],
};

const renderDrawer = (props = {}) => render(
  <MemoryRouter><ProjectReviewDrawer open onClose={() => {}} kind="music-video" targetId="mv-1" title="Example" {...props} /></MemoryRouter>,
);

beforeEach(() => {
  vi.clearAllMocks();
  api.getProjectReviews.mockResolvedValue({ kind: 'music-video', targetId: 'mv-1', name: 'Example', reviews: [reported] });
});

describe('ProjectReviewDrawer', () => {
  it('draws a focus ring on every mode label, since the radio inside is visually hidden', async () => {
    renderDrawer();
    await screen.findByText('Vague clip prompt');
    const radios = screen.getAllByRole('radio');
    expect(radios.length).toBeGreaterThan(1);
    for (const radio of radios) {
      expect(radio.closest('label').className).toContain('has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-port-accent');
    }
  });

  it('requests a review on the picked model with the director\'s focus note', async () => {
    api.getProjectReviews.mockResolvedValue({ reviews: [] });
    api.requestProjectReview.mockResolvedValue({ review: { ...reported, id: 'prv-2', status: 'queued', findings: [], summary: '' } });
    renderDrawer();
    await screen.findByText('No reviews yet.');
    fireEvent.change(screen.getByLabelText('Focus (optional)'), { target: { value: 'The chorus' } });
    fireEvent.click(screen.getByRole('button', { name: 'Request review' }));
    await waitFor(() => expect(api.requestProjectReview).toHaveBeenCalledWith('music-video', 'mv-1', {
      mode: 'review', note: 'The chorus', providerId: 'claude', model: 'opus', effort: 'high',
    }));
    expect(await screen.findByText('Waiting for a Chief of Staff slot…')).toBeTruthy();
  });

  it('switches to Act mode, which starts an agent that makes the edits', async () => {
    api.requestProjectReview.mockResolvedValue({ review: { ...reported, id: 'prv-3', mode: 'action', status: 'queued', findings: [] } });
    renderDrawer();
    await screen.findByText('Vague clip prompt');
    fireEvent.click(screen.getByLabelText('Act'));
    fireEvent.click(screen.getByRole('button', { name: 'Start agent' }));
    await waitFor(() => expect(api.requestProjectReview.mock.calls[0][2]).toMatchObject({ mode: 'action' }));
  });

  it('accepts a finding with an edit and hands picked findings to an agent', async () => {
    api.decideProjectReviewFinding.mockResolvedValue({ review: { ...reported, findings: [{ ...reported.findings[0], status: 'applied' }, reported.findings[1]] } });
    api.applyProjectReviewFindings.mockResolvedValue({ review: { ...reported, id: 'prv-4', mode: 'action', status: 'queued', sourceReviewId: 'prv-1', findings: [], summary: '' } });
    renderDrawer();
    await screen.findByText('Vague clip prompt');
    expect(screen.getByText('She turns toward the window.')).toBeTruthy();
    // Only a finding with an edit PortOS can apply offers Accept.
    expect(screen.getAllByRole('button', { name: 'Accept edit' })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Accept edit' }));
    await waitFor(() => expect(api.decideProjectReviewFinding).toHaveBeenCalledWith('music-video', 'mv-1', 'prv-1', 'f1', 'accept'));
    expect(await screen.findByText('Applied')).toBeTruthy();

    fireEvent.click(screen.getByLabelText('Hand "Recut the bridge" to an agent'));
    fireEvent.click(screen.getByRole('button', { name: 'Have an agent make 1' }));
    await waitFor(() => expect(api.applyProjectReviewFindings).toHaveBeenCalledWith('music-video', 'mv-1', 'prv-1', {
      findingIds: ['f2'], providerId: 'claude', model: 'opus', effort: 'high',
    }));
    const run = await screen.findByRole('article', { name: /Agent pass|Agent edits/ });
    expect(within(run).getByText('Queued')).toBeTruthy();
  });

  describe('of a film\'s shot settings', () => {
    const settings = (id, set, before, more = {}) => ({
      id, area: 'pacing', severity: 'low', title: `Idea ${id}`, recommendation: 'R', status: 'open', edit: { type: 'shot-settings', shotId: 'pier', set, before }, ...more,
    });
    const filed = (findings, more = {}) => ({
      ...reported, id: 'prv-20', origin: 'session', providerId: null, model: null, effort: null, taskId: null, prompt: '', summary: 'Two ideas.', findings, ...more,
    });
    const linesOf = (title) => within(screen.getByText(title).closest('li')).getAllByRole('listitem').map((line) => line.textContent);

    it('lists each setting with its old and new value, and Accept sends that finding', async () => {
      const review = filed([settings('f1', { speedFps: -12, mirror: true, clipVolume: 0.35 }, { speedFps: null, mirror: null, clipVolume: null })]);
      api.getProjectReviews.mockResolvedValue({ reviews: [review] });
      api.decideProjectReviewFinding.mockResolvedValue({ review: filed([{ ...review.findings[0], status: 'applied' }]) });
      renderDrawer({ kind: 'film', targetId: 'wr-work-1' });
      const card = await screen.findByRole('article', { name: /^Suggestions/ });
      expect(card).toHaveTextContent('From an outside session');
      expect(screen.getByText('Settings of shot pier')).toBeInTheDocument();
      expect(linesOf('Idea f1')).toEqual(['Speed 1x to 0.5x', 'Mirror off to on', 'Clip sound off to 35%']);
      fireEvent.click(screen.getByRole('button', { name: 'Accept edit' }));
      await waitFor(() => expect(api.decideProjectReviewFinding).toHaveBeenCalledWith('film', 'wr-work-1', 'prv-20', 'f1', 'accept'));
      expect(await screen.findByText('Applied')).toBeInTheDocument();
    });

    it('says looks, effects, framing and text in words, with what differs', async () => {
      const vhs = filmLookPreset('vhs');
      api.getProjectReviews.mockResolvedValue({ reviews: [filed([
        settings('f1', { filmLook: { ...vhs, grain: 0.5 }, framing: { fit: 'crop', x: 20, y: 50 } }, { filmLook: null, framing: null }),
        settings('f2', { filmLook: null, transitionIn: null, wipeOut: { style: 'iris', lengthSec: 0.5 } }, { filmLook: vhs, transitionIn: 'vhs-tear', wipeOut: null }),
        settings('f3', {
          glitches: [{ atSec: 1.5, style: 'camera-flash', strength: 0.5 }], cutEffect: { style: 'dissolve', enabled: true, overlapSec: 2, rate: 'beat' },
          textEffect: { text: '<b>Now</b>', position: 'center', size: 120, design: { active: 'v1' } },
        }, { glitches: null, cutEffect: null, textEffect: { text: 'Then', font: 'sans', position: 'lower-left' } }),
      ])] });
      renderDrawer({ kind: 'film', targetId: 'wr-work-1' });
      await screen.findByText('Idea f1');
      expect(linesOf('Idea f1')).toEqual(['Shot framing Project to Crop, horizontal 20%, vertical 50%', 'Look same as the film to VHS, Grain 0.5']);
      expect(linesOf('Idea f2')).toEqual(['Look VHS to same as the film', 'Effect in Tracking tear to off', 'Wipe out off to Iris wipe, length 0.5 s']);
      expect(linesOf('Idea f3')).toEqual([
        'In-shot effects off to Camera flash, at 1.5 s, strength 50%',
        'Into next shot off to Dissolve, overlap 2 s',
        'Text “Then” to “<b>Now</b>”, position center, size 120%, designed title',
      ]);
    });

    it('says a zoom and a move of the crop in the words of its controls', () => {
      const framing = { fit: 'crop', x: 50, y: 50, zoom: 1.2, to: { x: 30, y: 40, zoom: 1.5 } };
      const [line] = shotSettingLines({ set: { framing: null }, before: { framing: { ...framing, part: { from: 0, to: 0.5 } } } });
      expect(line.from).toBe('Crop, horizontal 50%, vertical 50%, zoom 120%, moving to horizontal 30%, vertical 40%, zoom 150%, as part of a longer move');
      expect(line.to).toBe('Project');
    });

    it('has words for every setting a review can suggest, and shows one of a newer PortOS by its name', () => {
      const set = Object.fromEntries(SHOT_SETTING_FIELDS.map((field) => [field, null]));
      const lines = shotSettingLines({ set, before: set });
      expect(lines).toHaveLength(SHOT_SETTING_FIELDS.length);
      expect(lines.map(({ label }) => label)).toEqual(['Speed', 'Clip start', 'Reverse', 'Hold last frame', 'Mirror', 'Clip sound', 'Shot framing', 'Look',
        'Effect in', 'Effect in position', 'Wipe in', 'In-shot effects', 'Effect out', 'Effect out position', 'Wipe out', 'Into next shot', 'Text']);
      expect(shotSettingLines({ set: { lensFlare: { amount: 0.5 } } })).toEqual([{ field: 'lensFlare', label: 'Lens flare', from: 'off', to: 'amount 0.5' }]);
    });

    it('shows a new review without a reload, and an edit of a newer PortOS without Accept', async () => {
      api.getProjectReviews.mockResolvedValue({ reviews: [] });
      renderDrawer({ kind: 'film', targetId: 'wr-work-1' });
      await screen.findByText('No reviews yet.');
      const newer = { ...settings('f2', {}, {}), edit: { type: 'shot-grade', shotId: 'pier', grade: { lift: 1 } } };
      api.getProjectReviews.mockResolvedValue({ reviews: [filed([settings('f1', { reverse: true }, { reverse: null }), newer])] });
      act(() => listeners.get('project-review:changed')({ kind: 'film', targetId: 'wr-work-1', reviewId: 'prv-20' }));
      expect(await screen.findByText('Idea f2')).toBeInTheDocument();
      expect(linesOf('Idea f1')).toEqual(['Reverse off to on']);
      expect(screen.getAllByRole('button', { name: 'Accept edit' })).toHaveLength(1);
      expect(screen.getAllByRole('button', { name: /Dismiss/ })).toHaveLength(2);
    });
  });

  describe('of the code behind the shots', () => {
    const one = { type: 'code', sceneId: 's1' }, two = { type: 'code', sceneId: 's2' };
    const subjects = [
      { id: 'video', label: 'The whole video' }, { id: 'code', label: 'The code of all shots', scope: { type: 'code' } },
      { id: 's1', label: 'Code of Shot 1', scope: one }, { id: 's2', label: 'Code of Shot 2', scope: two },
    ];
    const about = (id, scope, more = {}) => ({ ...reported, id, scope, summary: `Summary of ${id}`, findings: [], ...more });

    it('asks for one shot\'s code, shows the reviews of that code and offers the others', async () => {
      api.getProjectReviews.mockResolvedValue({ reviews: [about('prv-9', two), about('prv-8', one), reported] });
      api.requestProjectReview.mockResolvedValue({ review: about('prv-10', one, { status: 'queued', summary: '' }) });
      const onSubject = vi.fn();
      renderDrawer({ subjects, subject: 's1', onSubject });
      expect(await screen.findByText('Summary of prv-8')).toBeInTheDocument();
      expect(screen.queryByText('Summary of prv-9')).toBeNull();
      expect(screen.queryByText('Vague clip prompt')).toBeNull();
      expect(screen.getByLabelText('Look at')).toHaveDisplayValue('Code of Shot 1');
      expect(screen.getByText(/^The agent reads the code, looks at the finished clips .* It never runs the code/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Show 2 other reviews of this project' }));
      expect(onSubject).toHaveBeenLastCalledWith('video');
      fireEvent.change(screen.getByLabelText('Look at'), { target: { value: 'code' } });
      expect(onSubject).toHaveBeenLastCalledWith('code');
      fireEvent.click(screen.getByRole('button', { name: 'Request review' }));
      await waitFor(() => expect(api.requestProjectReview.mock.calls[0][2]).toMatchObject({ mode: 'review', scope: one }));
      expect(await screen.findByText('Waiting for a Chief of Staff slot…')).toBeInTheDocument();
    });

    it('says what each review looked at, and shows the agent that has to finish first', async () => {
      api.getProjectReviews.mockResolvedValue({ reviews: [about('prv-9', two, { mode: 'action', status: 'running' }), about('prv-7', { type: 'code', sceneId: 'gone' })] });
      renderDrawer({ subjects, subject: 's1' });
      expect(await screen.findByText('No reviews of this code yet.')).toBeInTheDocument();
      fireEvent.click(screen.getByLabelText('Act'));
      expect(screen.getByText(/lists the shots to draw again\. It never runs the code/)).toBeInTheDocument();
      expect(screen.getByRole('article', { name: /Agent pass/ })).toHaveTextContent('Code of Shot 2');
      expect(screen.getByRole('button', { name: 'Start agent' })).toBeDisabled();
    });

    it('falls back to the whole video for a shot that is gone, and names code that was removed', async () => {
      api.getProjectReviews.mockResolvedValue({ reviews: [about('prv-7', { type: 'code', sceneId: 'gone' })] });
      renderDrawer({ subjects, subject: 'gone' });
      expect(await screen.findByText('Code this project no longer has')).toBeInTheDocument();
      expect(screen.getByLabelText('Look at')).toHaveDisplayValue('The whole video');
    });

    it('shows a change to a file before and after, and that the clip needs drawing again', async () => {
      const edit = { type: 'code-replace', path: 'scenes/s1/shot.py', find: 'seed = 1', replace: 'seed = 7' };
      const onOpenCodeLocation = vi.fn();
      api.getProjectReviews.mockResolvedValue({ reviews: [about('prv-8', one, { findings: [{ ...reported.findings[0], area: 'code', title: 'Same waves twice', where: 'scenes/s1/shot.py:4', edit }] })] });
      renderDrawer({ subjects, subject: 's1', onOpenCodeLocation });
      const locationButton = await screen.findByRole('button', { name: 'scenes/s1/shot.py:4' });
      fireEvent.click(locationButton);
      expect(onOpenCodeLocation).toHaveBeenCalledWith({ path: 'scenes/s1/shot.py', line: 4 });
      expect(screen.getByText('Change in scenes/s1/shot.py. The clip stays as it is until the shot is drawn again.')).toBeInTheDocument();
      expect(screen.getByText('seed = 1')).toHaveClass('line-through', 'font-mono');
      expect(screen.getByText('seed = 7')).toHaveClass('font-mono');
      expect(screen.getByRole('button', { name: 'Accept edit' })).toBeEnabled();
    });
  });
});
