import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

import PerAppOverrideList from './PerAppOverrideList';

describe('PerAppOverrideList heading level', () => {
  it('labels the per-app list with an h3 so it nests under the drawer h2', () => {
    render(
      <PerAppOverrideList
        taskType="feature-ideas"
        config={{}}
        apps={[{ id: 'app-1', name: 'Acme' }]}
        providers={[]}
        onUpdateOverride={vi.fn()}
        onBulkToggleOverride={vi.fn()}
      />,
    );
    expect(screen.getByRole('heading', { level: 3, name: 'Per-App Options' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 4, name: 'Per-App Options' })).not.toBeInTheDocument();
  });
});
