import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import AppProviderPin from './AppProviderPin';

const PROVIDERS = [
  { id: 'claude-code', name: 'Claude Code', type: 'cli', command: 'claude', enabled: true, models: ['example-model'] },
  { id: 'my-combination', name: 'My combination', type: 'cli', command: 'claude', enabled: true, models: ['other-model'] },
];

describe('AppProviderPin', () => {
  it('offers saved presets only, because an app pin cannot store a custom combination', () => {
    const onChange = vi.fn();
    render(<AppProviderPin providers={PROVIDERS} providerId="" model="" onChange={onChange} label="Task provider" />);

    expect(screen.queryByRole('option', { name: /Custom combination/ })).toBeNull();
    fireEvent.change(screen.getByRole('combobox', { name: 'Task provider' }), { target: { value: 'my-combination' } });
    expect(onChange).toHaveBeenCalledWith({ providerId: 'my-combination', model: null });
  });
});
