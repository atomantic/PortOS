import { beforeEach, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../lib/router/index.js';
import SegmentsTab from './SegmentsTab.jsx';

const answer = vi.hoisted(() => vi.fn());
const getMediaJob = vi.hoisted(() => vi.fn());
vi.mock('../../services/apiMediaJobs.js', () => ({ getMediaJob }));
vi.mock('../../services/apiCreativeDirector.js', () => ({ answerCreativeDirectorScene: answer }));

const project = (hold) => ({ id: 'cd-1', status: 'paused', treatment: { scenes: [
  { sceneId: 's1', order: 0, intent: 'Opening', status: 'failed', renderHold: hold, evaluation: { accepted: false, notes: hold.reason } },
  { sceneId: 's2', order: 1, intent: 'Closing', status: 'accepted' },
] } });
const show = (hold, onProject = vi.fn()) => {
  render(<MemoryRouter><SegmentsTab project={project(hold)} onProject={onProject} /></MemoryRouter>);
  return onProject;
};

beforeEach(() => { answer.mockReset(); getMediaJob.mockReset().mockResolvedValue({ status: 'failed' }); });

it('shows a rejected paid clip as needing the user, with the price of another render', async () => {
  const next = { id: 'cd-1', status: 'rendering' };
  answer.mockResolvedValue(next);
  const onProject = show({ kind: 'review', reason: 'Scene 1 needs your eye.', priceUsd: 0.27, nextPrompt: 'a ginger cat' });
  expect(screen.getByText('needs your eye')).toBeInTheDocument();
  expect(screen.getAllByText('Scene 1 needs your eye.')).toHaveLength(1);
  expect(screen.getByText('a ginger cat')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Use this clip for scene 1' })).toBeInTheDocument();
  expect(answer).not.toHaveBeenCalled();

  await userEvent.click(screen.getByRole('button', { name: 'Render scene 1 again (about $0.27)' }));
  expect(answer).toHaveBeenCalledExactlyOnceWith('cd-1', 's1', 'render-again', { silent: true });
  await waitFor(() => expect(onProject).toHaveBeenCalledWith(next));
});

it('offers no clip for a render whose result is unknown, and skips it on request', async () => {
  answer.mockResolvedValue({ id: 'cd-1' });
  show({ kind: 'uncertain', reason: 'Scene 1 may already be billed.' });
  expect(screen.queryByRole('button', { name: /Use this clip/ })).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Skip scene 1' }));
  expect(answer).toHaveBeenCalledWith('cd-1', 's1', 'skip', { silent: true });
});

it('offers first to check a clip again that can still be fetched, before the render that pays (#26730)', async () => {
  getMediaJob.mockResolvedValue({ status: 'failed', canCheckAgain: true });
  answer.mockResolvedValue({ id: 'cd-1', status: 'rendering' });
  show({ kind: 'uncertain', reason: 'Scene 1 may already be billed.', jobId: 'job-1', priceUsd: 0.27 });
  const check = await screen.findByRole('button', { name: 'Check again (no new charge) for scene 1' });
  expect(getMediaJob).toHaveBeenCalledWith('job-1');
  expect(screen.getAllByRole('button').indexOf(check)).toBeLessThan(screen.getAllByRole('button').indexOf(screen.getByRole('button', { name: 'Render scene 1 again (about $0.27)' })));
  check.focus();
  await userEvent.keyboard('{Enter}');
  expect(answer).toHaveBeenCalledExactlyOnceWith('cd-1', 's1', 'check-again', { silent: true });
});
