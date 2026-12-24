import { render, screen, fireEvent } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { pressControl } from '../../test/pressControl.js';
import { MemoryRouter } from '../../lib/router/index.js';
import CatalogCard from './CatalogCard';

vi.mock('./CatalogImageAction', () => ({ default: ({ ingredient }) => <button type="button">Generate image for {ingredient.name}</button> }));

const getType = () => null;
const renderCard = (ingredient, props = {}) => render(<MemoryRouter initialEntries={['/catalog?type=idea&q=rain']}><ul>
  <CatalogCard ingredient={{ id: 'example-1', name: 'Example Hero', type: 'character', payload: {}, ...ingredient }}
    getType={getType} selected={false} armed={false} onToggleSelect={() => {}} onArm={() => {}} onCancelArm={() => {}} onConfirmDelete={() => {}} {...props} />
</ul></MemoryRouter>);

describe('CatalogCard', () => {
  it('offers no image generation once a record has a picture', () => {
    renderCard({ thumbnailKey: 'hero.png' });
    expect(screen.getByRole('img', { name: 'Example Hero' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Generate image/ })).toBeNull();
  });

  it.each([['character'], ['idea']])('offers image generation on a %s with no picture', (type) => {
    renderCard({ type });
    expect(screen.getByRole('button', { name: 'Generate image for Example Hero' })).toBeInTheDocument();
  });

  it('takes the list and its filters along, so Back on the record returns to them', () => {
    renderCard({ type: 'idea' });
    const { search } = new URL(screen.getByRole('link').href);
    expect(new URLSearchParams(search).get('returnTo')).toBe('/catalog?type=idea&q=rain&at=example-1');
  });

  it('says nothing about ownership for a record in no universe', () => {
    renderCard({ ownershipStatus: 'needs-review', owningUniverse: null });
    expect(screen.queryByText(/ownership|owners|Universe:/i)).toBeNull();
  });

  it('warns about competing owners', () => {
    renderCard({ ownershipStatus: 'conflict', owningUniverse: null });
    expect(screen.getByText('Conflicting owners — review required')).toHaveClass('text-port-warning');
  });

  it('selects and deletes a picture card', () => {
    const onToggleSelect = vi.fn();
    const onArm = vi.fn();
    renderCard({ thumbnailKey: 'hero.png' }, { onToggleSelect, onArm });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Example Hero' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete Example Hero' }));
    expect(onToggleSelect).toHaveBeenCalledTimes(1);
    expect(onArm).toHaveBeenCalledWith('example-1');
  });

  it('moves the keyboard to the delete question, and back to Delete on Cancel', async () => {
    const user = userEvent.setup();
    function Card() {
      const [armed, setArmed] = useState(false);
      return <CatalogCard ingredient={{ id: 'example-1', name: 'Example Hero', type: 'idea', payload: {} }} getType={getType}
        selected={false} armed={armed} onArm={() => setArmed(true)} onCancelArm={() => setArmed(false)} />;
    }
    render(<MemoryRouter><ul><Card /></ul></MemoryRouter>);
    await pressControl(user, screen.getByRole('button', { name: 'Delete Example Hero' }));
    expect(screen.getByRole('group', { name: 'Delete "Example Hero"?' })).toHaveFocus();
    await user.tab();
    await user.tab();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: 'Delete Example Hero' })).toHaveFocus();
  });
});
