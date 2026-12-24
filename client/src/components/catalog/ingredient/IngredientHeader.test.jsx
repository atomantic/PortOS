import { describe, it, expect, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';

const resolveReviewQueueItem = vi.hoisted(() => vi.fn());
vi.mock('../../../services/apiReview.js', () => ({ resolveReviewQueueItem }));
vi.mock('../../threads/AddToThreadButton', () => ({ default: () => null }));
vi.mock('../../threads/DevelopAsMenu', () => ({ default: () => null }));
vi.mock('../../threads/DevelopedAsLinks', () => ({
  default: ({ kind, id }) => <div data-testid="developed-as">{kind}:{id}</div>,
}));

import IngredientHeader from './IngredientHeader';

const renderHeader = (type, payload, onReopened) => render(
  <MemoryRouter>
    <IngredientHeader heading={<h1>Name</h1>} record={{ id: 'ing-1', type, payload }} name="Name" backPath="/catalog"
      backLabel="Catalog" onSave={vi.fn()} onDelete={vi.fn()} onReopened={onReopened} />
  </MemoryRouter>,
);

describe('IngredientHeader', () => {
  it('links the screenplays and Music Videos developed from an idea', () => {
    renderHeader('idea');
    expect(screen.getByTestId('developed-as').textContent).toBe('catalog.ingredient:ing-1');
    expect(screen.queryByRole('button', { name: 'Reopen' })).toBeNull();
  });

  it('says that an idea was dropped and opens it again', async () => {
    const onReopened = vi.fn();
    resolveReviewQueueItem.mockResolvedValue({ resolved: true });
    renderHeader('idea', { status: 'done' }, onReopened);
    expect(screen.getByText(/You dropped this idea/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reopen' }));
    await waitFor(() => expect(onReopened).toHaveBeenCalledOnce());
    expect(resolveReviewQueueItem).toHaveBeenCalledExactlyOnceWith('brain-question:idea:catalog.ingredient:ing-1', { operation: 'undo-drop' });
  });

  it('omits developed-as links for other ingredient types', () => {
    renderHeader('character');
    expect(screen.queryByTestId('developed-as')).toBeNull();
  });

  it('keeps the record id out of the header text, as the title tooltip', () => {
    renderHeader('character');
    expect(screen.queryByText('ing-1')).toBeNull();
    expect(screen.getByRole('heading', { level: 1 })).toHaveAttribute('title', 'Name\ning-1');
  });

  it('uses ConfirmButtonPair for delete, restores focus on Escape, and disables buttons while deleting', async () => {
    let finishDelete;
    const onDelete = vi.fn(() => new Promise((resolve) => { finishDelete = resolve; }));
    render(
      <MemoryRouter>
        <IngredientHeader heading={<h1>Name</h1>} record={{ id: 'ing-1', type: 'character' }} name="Name" backPath="/catalog"
          backLabel="Catalog" onSave={vi.fn()} onDelete={onDelete} />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Delete ingredient' }));
    const group = screen.getByRole('group', { name: 'Confirm delete ingredient' });
    expect(group).toBeInTheDocument();
    group.focus();
    fireEvent.keyDown(group, { key: 'Escape' });
    expect(screen.queryByRole('group', { name: 'Confirm delete ingredient' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Delete ingredient' })).toHaveFocus();

    fireEvent.click(screen.getByRole('button', { name: 'Delete ingredient' }));
    fireEvent.click(screen.getByRole('button', { name: 'Yes, delete' }));
    expect(screen.getByRole('button', { name: 'Yes, delete' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();

    await act(async () => { finishDelete(); });
    expect(screen.queryByRole('group', { name: 'Confirm delete ingredient' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Delete ingredient' })).toBeInTheDocument();
    expect(onDelete).toHaveBeenCalledOnce();
  });
});
