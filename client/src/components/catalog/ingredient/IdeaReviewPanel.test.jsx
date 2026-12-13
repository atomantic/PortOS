import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from '../../../lib/router/index.js';
import socket from '../../../services/socket';
import IdeaReviewPanel from './IdeaReviewPanel';
import { getCatalogIdeaReview, queueCatalogIdeaReview, saveCatalogIdeaRating } from '../../../services/apiCatalog';

vi.mock('../../../services/apiCatalog', () => ({
  getCatalogIdeaReview: vi.fn(), queueCatalogIdeaReview: vi.fn(), saveCatalogIdeaRating: vi.fn(),
}));
vi.mock('../../../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});

const ASSESSMENT = { score: 4, ready: true, rationale: 'Clear hook.', nextStep: 'Outline one scene.' };
// The editor owns the draft in the app; this harness stands in for it.
function Harness(props) {
  const [draft, setDraft] = useState({});
  return <MemoryRouter><IdeaReviewPanel id="idea-example" draft={draft} onDraftChange={setDraft} {...props} /></MemoryRouter>;
}
const renderPanel = (props) => render(<Harness {...props} />);

beforeEach(() => {
  vi.clearAllMocks();
  socket.removeAllListeners();
});

it('saves the owner rating and readiness separately from the local model queue', async () => {
  getCatalogIdeaReview.mockResolvedValue({ rating: null, ready: false, status: null });
  saveCatalogIdeaRating.mockResolvedValue({ rating: 4, ready: true, status: null });
  queueCatalogIdeaReview.mockResolvedValue({ rating: 4, ready: true, status: 'queued', waitingFor: 'runtime' });
  renderPanel();
  fireEvent.change(await screen.findByLabelText('Your rating'), { target: { value: '4' } });
  fireEvent.click(screen.getByLabelText('Ready for development'));
  getCatalogIdeaReview.mockResolvedValue({ rating: 4, ready: true, status: null });
  fireEvent.click(screen.getByRole('button', { name: 'Save rating' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save rating' })).toBeDisabled());
  expect(saveCatalogIdeaRating).toHaveBeenCalledWith('idea-example', { rating: 4, ready: true }, { silent: true });
  expect(queueCatalogIdeaReview).not.toHaveBeenCalled();

  getCatalogIdeaReview.mockResolvedValue({ rating: 4, ready: true, status: 'queued', waitingFor: 'runtime' });
  fireEvent.click(screen.getByRole('button', { name: 'Queue local assessment' }));
  expect(await screen.findByRole('status')).toHaveTextContent('Queued');
  expect(queueCatalogIdeaReview).toHaveBeenCalledWith('idea-example', { silent: true });
  expect(screen.getByRole('status')).toHaveTextContent('Waiting for Splash to serve Inkling 2 Mini');
  expect(screen.getByRole('link', { name: /Runtimes/ })).toHaveAttribute('href', '/models/llms-runtimes');
  expect(screen.getByLabelText('Ready for development')).toBeChecked();
});

it('keeps a completion that lands while a queue request is in flight and keeps unsaved edits', async () => {
  getCatalogIdeaReview.mockResolvedValue({ rating: null, ready: false, status: null });
  let finishQueue;
  queueCatalogIdeaReview.mockImplementation(() => new Promise(resolve => { finishQueue = resolve; }));
  renderPanel();
  fireEvent.change(await screen.findByLabelText('Your rating'), { target: { value: '2' } });
  fireEvent.click(screen.getByRole('button', { name: 'Queue local assessment' }));

  // The worker finishes and announces it before the queue response arrives.
  getCatalogIdeaReview.mockResolvedValue({ rating: null, ready: false, status: 'reviewed', assessment: ASSESSMENT });
  await act(async () => { socket.emit('catalog:idea-review-changed', { id: 'idea-example' }); });
  await act(async () => { finishQueue({ rating: null, ready: false, status: 'queued' }); });

  expect(await screen.findByText('Clear hook.')).toBeTruthy();
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.getByLabelText('Your rating')).toHaveValue('2');
});

it('revalidates the assessment when the saved idea text changes', async () => {
  getCatalogIdeaReview.mockResolvedValue({ rating: null, ready: false, status: 'reviewed', assessment: ASSESSMENT });
  const { rerender } = renderPanel({ revision: 'r1' });
  expect(await screen.findByText('Clear hook.')).toBeTruthy();

  getCatalogIdeaReview.mockResolvedValue({ rating: null, ready: false, status: 'stale', assessment: ASSESSMENT });
  rerender(<Harness revision="r2" />);
  expect(await screen.findByText('The idea changed. Request a new assessment.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Queue local assessment' })).toBeEnabled();
});

it('saves only the field this editor changed, so a stale rating is not written back', async () => {
  getCatalogIdeaReview.mockResolvedValue({ rating: 3, ready: false, status: null });
  saveCatalogIdeaRating.mockResolvedValue({ rating: 5, ready: true, status: null });
  renderPanel();
  fireEvent.click(await screen.findByLabelText('Ready for development'));
  getCatalogIdeaReview.mockResolvedValue({ rating: 5, ready: true, status: null });
  fireEvent.click(screen.getByRole('button', { name: 'Save rating' }));
  await waitFor(() => expect(saveCatalogIdeaRating).toHaveBeenCalledWith('idea-example', { ready: true }, { silent: true }));
  // Another editor's saved rating arrives with the response and is shown, not overwritten.
  await waitFor(() => expect(screen.getByLabelText('Your rating')).toHaveValue('5'));
});

it('links a missing provider preset and reconciles a queued idea when providers change', async () => {
  getCatalogIdeaReview.mockResolvedValue({ rating: null, ready: false, status: null });
  queueCatalogIdeaReview.mockRejectedValue(Object.assign(new Error('Enable the local Splash / Inkling 2 Mini API preset first.'),
    { code: 'INKLING_PROVIDER_UNAVAILABLE' }));
  renderPanel();
  fireEvent.click(await screen.findByRole('button', { name: 'Queue local assessment' }));
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('Enable the local Splash');
  expect(screen.getByRole('link', { name: /Providers/ })).toHaveAttribute('href', '/ai/presets');

  getCatalogIdeaReview.mockResolvedValue({ rating: null, ready: false, status: 'queued', waitingFor: 'runtime' });
  await act(async () => { socket.emit('catalog:idea-review-changed', { id: 'idea-example' }); });
  expect(await screen.findByRole('status')).toHaveTextContent('Waiting for Splash');

  getCatalogIdeaReview.mockResolvedValue({ rating: null, ready: false, status: 'reviewed', assessment: ASSESSMENT });
  await act(async () => { socket.emit('providers:changed'); });
  expect(await screen.findByText('Clear hook.')).toBeTruthy();
});
