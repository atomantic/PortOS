import { describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import PlaygroundModelSidebar from './PlaygroundModelSidebar.jsx';
import { localLlmTargetKey } from '../../lib/localLlmTargetKey';

const targets = [
  { backend: 'ollama', modelId: 'example:7b', name: 'Example 7B' },
  { backend: 'ollama', modelId: 'example:14b', name: 'Example 14B' },
];

describe('PlaygroundModelSidebar', () => {
  it('reports which model rows are selected and names each runtime link', () => {
    render(
      <MemoryRouter>
        <PlaygroundModelSidebar
          backends={['ollama']} backendLabel={() => 'Ollama'} installedTargets={targets}
          selectedTargets={[targets[0]]} toggleTarget={vi.fn()} runningKeys={new Set([localLlmTargetKey(targets[1])])}
          getLoadedOllamaModel={() => null} loadingStatus={false} managedListingErrors={[]} onRetry={vi.fn()}
          offlineRuntimes={[{ id: 'mtplx', label: 'MTPLX', offline: true }]}
        />
      </MemoryRouter>,
    );
    expect(screen.getByRole('complementary', { name: 'Models' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Example 7B/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: /^Example 14B/ })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('link', { name: / MTPLX$/ })).toBeInTheDocument();
  });

  it('shows a spinner in the collapsed narrow header while models are running', () => {
    const props = {
      backends: ['ollama'],
      backendLabel: () => 'Ollama',
      installedTargets: targets,
      selectedTargets: [targets[0]],
      toggleTarget: vi.fn(),
      getLoadedOllamaModel: () => null,
      loadingStatus: false,
      managedListingErrors: [],
      onRetry: vi.fn(),
      offlineRuntimes: [],
    };
    const { rerender } = render(
      <MemoryRouter>
        <PlaygroundModelSidebar {...props} runningKeys={new Set()} />
      </MemoryRouter>,
    );
    const toggle = () => screen.getByRole('button', { name: /Change models/ });
    expect(within(toggle()).queryByRole('status')).toBeNull();

    rerender(
      <MemoryRouter>
        <PlaygroundModelSidebar {...props} runningKeys={new Set([localLlmTargetKey(targets[0])])} />
      </MemoryRouter>,
    );
    expect(within(toggle()).getByRole('status')).toBeInTheDocument();
  });
});
