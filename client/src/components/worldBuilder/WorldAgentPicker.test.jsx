import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import WorldAgentPicker from './WorldAgentPicker';

vi.mock('../../hooks/useProviderCatalog', () => ({ default: () => ({ loading: false, presets: [
  { id: 'api', type: 'api', enabled: true, imageReview: true, authoringOneShot: true, models: ['m'] },
  { id: 'claude-tui', type: 'tui', enabled: true, imageReview: false, authoringOneShot: false, models: ['m'] },
  { id: 'opencode', type: 'cli', enabled: true, imageReview: false, authoringOneShot: false, models: ['m'] },
  { id: 'off', type: 'api', enabled: false, imageReview: true, authoringOneShot: true, models: ['m'] },
] }) }));
vi.mock('../ProviderModelSelector', () => ({ default: ({ label, providers }) => <p>{label}: {providers.map((p) => p.id).join(',')}</p> }));

describe('WorldAgentPicker', () => {
  it('offers only enabled providers with the capability a role needs', () => {
    render(<>
      <WorldAgentPicker label="Reviewer" capability="imageReview" value={null} onChange={() => {}} />
      <WorldAgentPicker label="Modeler" value={null} onChange={() => {}} />
    </>);
    expect(screen.getByText('Reviewer: api')).toBeInTheDocument();
    expect(screen.getByText('Modeler: api,claude-tui,opencode')).toBeInTheDocument();
  });
});
