import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from '../../../lib/router/index.js';

vi.mock('../../../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});
const api = vi.hoisted(() => ({ getBrainQuestion: vi.fn(), resolveReviewQueueItem: vi.fn(), triageReviewQueueItem: vi.fn(), developIdea: vi.fn() }));
vi.mock('../../../services/apiBrain.js', () => ({ getBrainQuestion: api.getBrainQuestion }));
vi.mock('../../../services/apiReview.js', () => ({ resolveReviewQueueItem: api.resolveReviewQueueItem, triageReviewQueueItem: api.triageReviewQueueItem }));
vi.mock('../../../services/apiBrainThreads.js', () => ({ developIdea: api.developIdea }));

import socket from '../../../services/socket';
import QuestionTab from './QuestionTab';

const project = (id, name) => ({ id, name, nextAction: '', daysUntouched: 90 });
const question = {
  id: 'project:p1', title: 'Still working on “Harbor”?', summary: 'Untouched for 90 days.',
  link: { to: '/brain/memory/projects/p1', label: 'Open it' }, answers: [{ id: 'keep', label: 'Keep' }],
};
const show = () => render(<MemoryRouter><QuestionTab /></MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks();
  api.resolveReviewQueueItem.mockResolvedValue({ resolved: true });
});

describe('QuestionTab', () => {
  it('asks one question and lists the other quiet projects, each settled with one click', async () => {
    api.getBrainQuestion.mockResolvedValue({ question, staleProjects: [project('p1', 'Harbor'), project('p2', 'Garden')] });
    show();
    const list = await screen.findByRole('list');
    expect(within(list).queryByText('Harbor')).not.toBeInTheDocument();
    fireEvent.click(within(list).getByRole('button', { name: 'Someday: Garden' }));
    await waitFor(() => expect(screen.queryByText('Garden')).not.toBeInTheDocument());
    expect(api.resolveReviewQueueItem).toHaveBeenCalledExactlyOnceWith('brain-question:project:p2', { operation: 'someday' });

    fireEvent.click(screen.getByRole('button', { name: 'Keep' }));
    expect(await screen.findByText('Nothing to ask today.')).toBeInTheDocument();
  });

  it('develops an idea from its question, and offers Drop beside it', async () => {
    api.getBrainQuestion.mockResolvedValue({ staleProjects: [], question: {
      id: 'idea:catalog.ingredient:c1', title: 'Make something from “Paper boats”?', summary: '', link: { to: '/catalog/idea/c1', label: 'Open it' }, answers: [{ id: 'drop', label: 'Drop' }],
    } });
    api.developIdea.mockResolvedValue({ target: { openPath: '/music-video/mv-1' } });
    show();
    expect(await screen.findByRole('button', { name: 'Drop' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Develop as…' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Music Video' }));
    await waitFor(() => expect(api.developIdea).toHaveBeenCalledExactlyOnceWith({ kind: 'catalog.ingredient', id: 'c1' }, 'music-video'));
  });

  it('keeps the question when an answer could not be saved', async () => {
    api.getBrainQuestion.mockResolvedValue({ question, staleProjects: [] });
    api.resolveReviewQueueItem.mockRejectedValue(new Error('offline'));
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Keep' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Keep' })).toBeEnabled());
    expect(screen.getByRole('group', { name: question.title })).toBeInTheDocument();
  });

  it('drops a question that was settled elsewhere, and ignores settings changes', async () => {
    api.getBrainQuestion.mockResolvedValueOnce({ question, staleProjects: [] }).mockResolvedValue({ question: null, staleProjects: [] });
    show();
    await screen.findByRole('group', { name: question.title });
    await act(async () => { socket.emit('brain:changed', { type: 'meta' }); });
    expect(api.getBrainQuestion).toHaveBeenCalledTimes(1);
    await act(async () => { socket.emit('brain:changed', { type: 'projects', id: 'p1' }); });
    expect(await screen.findByText('Nothing to ask today.')).toBeInTheDocument();
  });
});
