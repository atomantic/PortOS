import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import IdeaReviewPanel from './IdeaReviewPanel';
import { getCatalogIdeaReview, queueCatalogIdeaReview, saveCatalogIdeaRating } from '../../../services/apiCatalog';

vi.mock('../../../services/apiCatalog', () => ({
  getCatalogIdeaReview: vi.fn(), queueCatalogIdeaReview: vi.fn(), saveCatalogIdeaRating: vi.fn(),
}));

it('saves the owner rating and readiness separately from the local model queue', async () => {
  getCatalogIdeaReview.mockResolvedValue({ rating: null, ready: false, status: null });
  saveCatalogIdeaRating.mockResolvedValue({ rating: 4, ready: true, status: null });
  queueCatalogIdeaReview.mockResolvedValue({ rating: 4, ready: true, status: 'queued' });
  render(<IdeaReviewPanel id="idea-example" />);
  fireEvent.change(await screen.findByLabelText('Your rating'), { target: { value: '4' } });
  fireEvent.click(screen.getByLabelText('Ready for development'));
  fireEvent.click(screen.getByRole('button', { name: 'Save rating' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save rating' })).toBeDisabled());
  expect(saveCatalogIdeaRating).toHaveBeenCalledWith('idea-example', { rating: 4, ready: true }, { silent: true });
  expect(queueCatalogIdeaReview).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: 'Queue local assessment' }));
  expect(await screen.findByRole('status')).toHaveTextContent('Queued');
  expect(queueCatalogIdeaReview).toHaveBeenCalledWith('idea-example', { silent: true });
  expect(screen.getByLabelText('Ready for development')).toBeChecked();
});
