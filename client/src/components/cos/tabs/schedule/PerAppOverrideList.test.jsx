import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

import PerAppOverrideList from './PerAppOverrideList';

const renderList = (apps, appOverrides) => render(
  <PerAppOverrideList
    taskType="feature-ideas"
    config={{ appOverrides }}
    apps={apps}
    providers={[]}
    onUpdateOverride={vi.fn()}
    onBulkToggleOverride={vi.fn()}
  />,
);

describe('PerAppOverrideList', () => {
  it('counts the apps the task is on for in an h3 so it nests under the drawer h2', () => {
    renderList([{ id: 'app-1', name: 'Acme' }, { id: 'app-2', name: 'Birch' }, { id: 'app-3', name: 'Old', archived: true }], {
      'app-2': { enabled: true },
      'app-3': { enabled: true },
    });
    expect(screen.getByRole('heading', { level: 3, name: 'On for 1 of 2 apps' })).toBeInTheDocument();
  });

  it('lists the apps by name whatever their case or stored order', () => {
    renderList([{ id: 'c', name: 'Cedar' }, { id: 'b', name: 'birch' }, { id: 'a', name: 'Acme' }], {});
    expect(screen.getAllByRole('button', { expanded: false }).map((row) => row.textContent)).toEqual(['Acme', 'birch', 'Cedar']);
  });
});
