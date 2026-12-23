import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';

vi.mock('../../threads/AddToThreadButton', () => ({ default: () => null }));
vi.mock('../../threads/DevelopAsMenu', () => ({ default: () => null }));
vi.mock('../../threads/DevelopedAsLinks', () => ({
  default: ({ kind, id }) => <div data-testid="developed-as">{kind}:{id}</div>,
}));

import IngredientHeader from './IngredientHeader';

const renderHeader = (type) => render(
  <MemoryRouter>
    <IngredientHeader heading={<h1>Name</h1>} record={{ id: 'ing-1', type }} name="Name" backPath="/catalog"
      backLabel="Catalog" onSave={vi.fn()} onDelete={vi.fn()} />
  </MemoryRouter>,
);

describe('IngredientHeader', () => {
  it('links the screenplays and Music Videos developed from an idea', () => {
    renderHeader('idea');
    expect(screen.getByTestId('developed-as').textContent).toBe('catalog.ingredient:ing-1');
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
});
