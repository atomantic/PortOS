import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import WorldAgentPicker from './WorldAgentPicker';

vi.mock('../../hooks/useProviderCatalog', () => ({ default: () => ({ loading: false, presets: [
  { id: 'codex', name: 'Codex', type: 'cli', command: 'codex', enabled: true, imageReview: true, authoringOneShot: true, models: ['example-large', 'example-small'], defaultModel: 'example-large' },
  { id: 'pi', name: 'Pi', type: 'cli', command: 'pi', enabled: true, imageReview: false, authoringOneShot: true, models: ['m'] },
  { id: 'claude-tui', name: 'Claude Code TUI', type: 'tui', command: 'claude', enabled: true, imageReview: false, authoringOneShot: false, models: ['m'] },
  { id: 'off', name: 'Old API', type: 'api', enabled: false, imageReview: true, authoringOneShot: true, models: ['m'] },
] }) }));

const options = (select) => within(screen.getByRole('combobox', { name: select })).getAllByRole('option').map((option) => option.textContent);

describe('WorldAgentPicker', () => {
  it('offers only the AIs that are switched on and can do the job, and says who does it when none is picked', () => {
    render(<>
      <WorldAgentPicker label="Checking" capability="imageReview" value={null} emptyLabel="Automatic: Codex" onChange={() => {}} />
      <WorldAgentPicker label="Ideas" capability="authoringOneShot" value={null} emptyLabel="Automatic: Codex" onChange={() => {}} />
    </>);
    expect(options('Checking')).toEqual(['Automatic: Codex', 'Codex']);
    expect(options('Ideas')).toEqual(['Automatic: Codex', 'Codex', 'Pi']);
  });

  it('names the model that runs when none is picked', () => {
    render(<WorldAgentPicker label="Checking" capability="imageReview" value={{ providerId: 'codex', model: null, effort: null }} emptyLabel="Automatic" onChange={() => {}} />);
    expect(options('Model')).toEqual(['Default model — example-large', 'example-large', 'example-small']);
  });
});
