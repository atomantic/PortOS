import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

vi.mock('../../services/apiProviders.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getProviders: vi.fn(async () => ({ providers: [{ id: 'example-api', name: 'Example API', type: 'api', enabled: true, models: ['m'] }] })),
  getProviderCatalog: vi.fn(async () => ({
    harnesses: [{ id: 'claude', label: 'Claude Code', modes: ['cli'], enabled: true }],
    services: [{ slug: 'example', label: 'Example', enabled: true, catalog: { models: ['example-model'] } }],
    presets: [],
  })),
}));

import MusicVideoLlmPicker from './MusicVideoLlmPicker.jsx';

const renderPicker = (providerId) => {
  const onChange = vi.fn();
  render(<MusicVideoLlmPicker idPrefix="mv" value={{ providerId, model: '', effort: '' }} onChange={onChange} />);
  return onChange;
};

describe('MusicVideoLlmPicker', () => {
  beforeEach(() => vi.clearAllMocks());

  it('restores a saved custom combination instead of clearing it', async () => {
    const onChange = renderPicker('claude.cli@example');
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Direction & planning LLM' })).toHaveValue('claude.cli@example'));
    expect(await screen.findByRole('option', { name: 'example-model' })).toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('clears a saved provider that is gone, and says so', async () => {
    const onChange = renderPicker('gone');
    expect(await screen.findByText(/“gone” is no longer available/)).toBeInTheDocument();
    expect(onChange).toHaveBeenCalledWith({ providerId: '', model: '', effort: '' });
  });
});
