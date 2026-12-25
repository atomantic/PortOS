import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import PostDrillsSidebar from './PostDrillsSidebar.jsx';

describe('PostDrillsSidebar', () => {
  it('does not render the Learn Cards setup card even when showLearnSetup is true', () => {
    render(
      <MemoryRouter>
        <PostDrillsSidebar
          drillCatalog={{
            enabledMathDrills: [['multiplication', { enabled: true, count: 10, timeLimitSec: 120 }]],
            enabledLlmDrills: [],
            enabledCognitiveDrills: [],
            llmProviderId: null,
            moduleAllowed: () => true,
            hasAnyDrills: true,
            showLearnSetup: true,
            showExecutiveControlOptIn: false,
          }}
          providers={[]}
          recentSessions={[]}
          setHowItWorksType={vi.fn()}
          onEnableExecutiveControlPack={vi.fn()}
        />
      </MemoryRouter>,
    );

    expect(screen.getByRole('heading', { name: 'Mental Math' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Set up Learn Cards/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Learn Cards' })).not.toBeInTheDocument();
  });
});
