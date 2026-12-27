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

  it('links Config → Session Composition directly to /post/config when LLM drills are excluded from sessions', () => {
    render(
      <MemoryRouter>
        <PostDrillsSidebar
          drillCatalog={{
            enabledMathDrills: [],
            enabledLlmDrills: [['wit', { enabled: true, count: 5, timeLimitSec: 90 }]],
            enabledCognitiveDrills: [],
            llmProviderId: 'provider-1',
            moduleAllowed: () => false,
            hasAnyDrills: true,
            showLearnSetup: false,
            showExecutiveControlOptIn: false,
          }}
          providers={[]}
          recentSessions={[]}
          setHowItWorksType={vi.fn()}
          onEnableExecutiveControlPack={vi.fn()}
        />
      </MemoryRouter>,
    );

    const configLink = screen.getByRole('link', { name: 'Config → Session Composition' });
    expect(configLink).toHaveAttribute('href', '/post/config');
  });

  it('links the Executive-control pack Configure action to /post/config?tab=cognitive', () => {
    render(
      <MemoryRouter>
        <PostDrillsSidebar
          drillCatalog={{
            enabledMathDrills: [],
            enabledLlmDrills: [],
            enabledCognitiveDrills: [['n-back', { enabled: true, n: 2 }]],
            llmProviderId: null,
            moduleAllowed: () => true,
            hasAnyDrills: true,
            showLearnSetup: false,
            showExecutiveControlOptIn: true,
          }}
          providers={[]}
          recentSessions={[]}
          setHowItWorksType={vi.fn()}
          onEnableExecutiveControlPack={vi.fn()}
        />
      </MemoryRouter>,
    );

    const configureLink = screen.getByRole('link', { name: /Configure/ });
    expect(configureLink).toHaveAttribute('href', '/post/config?tab=cognitive');
  });
});
