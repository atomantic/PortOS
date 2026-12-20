import { beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, cleanup } from '@testing-library/react';

const shotRenders = vi.hoisted(() => ({ status: null, retry: vi.fn() }));
vi.mock('../../hooks/useMusicVideoShotRenders.js', () => ({ default: () => ({ status: shotRenders.status, retry: shotRenders.retry }) }));
import { PlanActions, RenderFinalButton } from './ProjectActionGroups.jsx';
import { MemoryRouter } from '../../lib/router/index.js';

const scenes = [{ id: 'a', videoFilename: 'a.mp4' }];
const project = { id: 'example', scenes, renderHistoryId: 'r1', composition: { mode: 'composed' } };
const renderJob = { start: vi.fn(), active: false };
const view = (overrides = {}) => render(<RenderFinalButton project={{ ...project, ...overrides }} renderJob={renderJob} readiness={{ readyForProduction: true }} />);

beforeEach(() => {
  cleanup();
  shotRenders.status = { available: true, ready: 3, total: 116, outro: { state: 'stale' }, shots: [] };
});

it('does not claim shots still need rendering once the final render is current', () => {
  view({ renderDependencyState: { status: 'current' } });
  expect(screen.getByTestId('final-render-current').textContent).toBe('Final render is current.');
  expect(screen.queryByTestId('shot-renders-ready')).toBeNull();
});

it('keeps the per-shot hint for a stale or unrendered project and labels the outro card in the total', () => {
  view({ renderDependencyState: { status: 'stale' } });
  expect(screen.queryByTestId('final-render-current')).toBeNull();
  expect(screen.getByTestId('shot-renders-ready').textContent).toContain('3 of 116 shots and the outro card ready');
  cleanup();
  view({ renderHistoryId: null });
  expect(screen.getByTestId('shot-renders-ready')).toBeTruthy();
});

it('exposes a failed refresh with an error notice and offers retry rather than claiming ready', () => {
  shotRenders.status = { available: true, error: { message: 'Shot render status unavailable' }, shots: [], outro: null, ready: 0, total: 0 };
  view({ renderHistoryId: null });
  expect(screen.queryByTestId('shot-renders-ready')).toBeNull();
  expect(screen.getByTestId('shot-renders-error').textContent).toContain('Shot render status unavailable');
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(shotRenders.retry).toHaveBeenCalledTimes(1);
});

it('enables Render final for a technically sound storyboard whose approvals went stale, with the approvals shown as advice', () => {
  render(<RenderFinalButton project={{ ...project, composition: { mode: 'code' }, audioAnalysis: { durationSec: 8 }, trackId: 't1' }} renderJob={renderJob} readiness={{ readyForProduction: false, renderable: true, storyboard: { technicalProblems: [] } }} />);
  expect(screen.getByRole('button', { name: /Render final/ })).not.toBeDisabled();
  expect(screen.getByTestId('approval-advice').textContent).toContain('You can still render');
});

it('keeps Render final disabled on a technical problem, naming it', () => {
  render(<RenderFinalButton project={project} renderJob={renderJob} readiness={{ readyForProduction: false, renderable: false, storyboard: { technicalProblems: ['Storyboard shots must cover the master without unintended gaps or overlaps.'] } }} />);
  expect(screen.getByRole('button', { name: /Render final/ })).toBeDisabled();
  expect(screen.getByText(/must cover the master/)).toBeTruthy();
  expect(screen.queryByTestId('approval-advice')).toBeNull();
});

const planBusy = { planning: false, arranging: false };
const renderPlan = (overrides = {}) => render(
  <MemoryRouter>
    <PlanActions project={{ id: 'mv-1', audioAnalysis: { sections: [] }, scenes: [], ...overrides }} busy={planBusy} onPlan={vi.fn()} onAutoArrange={vi.fn()} />
  </MemoryRouter>,
);

it('disables AI Plan and Auto-arrange with the storyboard reason when the shots follow the storyboard', () => {
  renderPlan({ storyboardId: 'sb-1', storyboardSync: true, scenes: [{ id: 'a' }] });
  expect(screen.getByRole('button', { name: /AI Plan/ }).disabled).toBe(true);
  expect(screen.getByRole('button', { name: /Auto-arrange/ }).disabled).toBe(true);
  expect(screen.getByRole('note').textContent).toContain("This video's shots follow its storyboard");
  expect(screen.getByRole('link', { name: 'storyboard' }).getAttribute('href')).toBe('/music-video/mv-1/board');
});

it('enables AI Plan when the shots are not kept in sync with the storyboard', () => {
  renderPlan({ storyboardId: 'sb-1', storyboardSync: false });
  expect(screen.getByRole('button', { name: /AI Plan/ }).disabled).toBe(false);
  expect(screen.queryByRole('note')).toBeNull();
});
