import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';

const api = vi.hoisted(() => ({ resolveReviewQueueItem: vi.fn(), triageReviewQueueItem: vi.fn() }));
vi.mock('../../services/apiReview.js', () => api);
vi.mock('../../services/apiBrainThreads.js', () => ({ developIdea: vi.fn() }));

import { Toaster } from '../ui/Toast';
import QuestionActions from './QuestionActions';

const show = (props) => render(<MemoryRouter><div data-testid="buttons"><QuestionActions link={{ to: '/record', label: 'Open it' }} {...props} /></div><Toaster /></MemoryRouter>);
const buttons = () => [...screen.getByTestId('buttons').querySelectorAll('a, button')];
const labels = () => buttons().map((button) => button.textContent);
const highlighted = () => buttons().filter((button) => button.className.includes('port-btn-tint')).map((button) => button.textContent);

beforeEach(() => {
  vi.clearAllMocks();
  api.resolveReviewQueueItem.mockResolvedValue({ resolved: true });
  api.triageReviewQueueItem.mockResolvedValue({});
});

describe('QuestionActions', () => {
  it.each([
    ['match:i1:music-video:mv', ['Link', 'Not now', 'Open it', 'Not this']],
    ['project:p1', ['Keep', 'Not now', 'Open it', 'Someday', 'Done']],
    ['idea:brain.idea:i1', ['Develop as…', 'Not now', 'Open it', 'Drop']],
    ['goal:g1', ['Open it', 'Not now']],
    ['autobiography:childhood-0', ['Open it', 'Not now']],
  ])('highlights only the first button of %s', (questionId, order) => {
    show({ questionId });
    expect(labels()).toEqual(order);
    expect(highlighted()).toEqual([order[0]]);
  });

  it('keeps the order in a popover, and highlights nothing in a list', () => {
    const { unmount } = show({ questionId: 'idea:brain.idea:i1', onLeave: vi.fn() });
    expect(labels()).toEqual(['Develop as…', 'Not now', 'Open it', 'Drop']);
    expect(screen.getByRole('link', { name: 'Develop as…' })).toHaveAttribute('href', '/brain/question');
    unmount();
    show({ questionId: 'project:p1', answersOnly: true, plain: true, about: 'Harbor' });
    expect(labels()).toEqual(['Keep', 'Someday', 'Done']);
    expect(highlighted()).toEqual([]);
    expect(screen.getByRole('button', { name: 'Done: Harbor' })).toBeInTheDocument();
  });

  it.each([
    ['match:i1:music-video:mv', 'Link', 'undo-link'],
    ['match:i1:music-video:mv', 'Not this', 'undo-not-this'],
    ['project:p1', 'Done', 'undo-done'],
    ['idea:catalog.ingredient:c1', 'Drop', 'undo-drop'],
  ])('takes the answer to %s back after "%s"', async (questionId, label, operation) => {
    const onUndone = vi.fn();
    const onSettled = vi.fn();
    show({ questionId, onSettled, onUndone });
    fireEvent.click(screen.getByRole('button', { name: label }));
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    expect(onSettled).toHaveBeenCalledExactlyOnceWith(questionId);
    await waitFor(() => expect(onUndone).toHaveBeenCalledExactlyOnceWith(questionId));
    expect(api.resolveReviewQueueItem).toHaveBeenLastCalledWith(`brain-question:${questionId}`, { operation });
  });

  it('settles nothing when the answer could not be saved, and puts "Not now" off for four weeks', async () => {
    const onSettled = vi.fn();
    show({ questionId: 'idea:brain.idea:i1', onSettled });
    api.resolveReviewQueueItem.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(screen.getByRole('button', { name: 'Drop' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Drop' })).toBeEnabled());
    expect(onSettled).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    await waitFor(() => expect(onSettled).toHaveBeenCalledOnce());
    const [id, { operation, snoozedUntil }] = api.triageReviewQueueItem.mock.calls[0];
    expect([id, operation, Math.round((Date.parse(snoozedUntil) - Date.now()) / 86_400_000)]).toEqual(['brain-question:idea:brain.idea:i1', 'snooze', 28]);
  });
});
