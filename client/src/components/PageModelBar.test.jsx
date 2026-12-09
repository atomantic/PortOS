import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import PageModelBar from './PageModelBar';

vi.mock('./ProviderModelSelector', () => ({
  default: ({ compact, label, onProviderChange }) => (
    <button type="button" data-compact={String(!!compact)} onClick={() => onProviderChange('example')}>{label}</button>
  ),
}));

describe('PageModelBar', () => {
  it('renders one labelled compact picker strip and forwards selection changes', () => {
    const onProviderChange = vi.fn();
    render(<PageModelBar onProviderChange={onProviderChange} />);
    const bar = screen.getByRole('region', { name: 'Model' });
    const picker = bar.querySelector('button');
    expect(picker).toHaveAttribute('data-compact', 'true');
    fireEvent.click(picker);
    expect(onProviderChange).toHaveBeenCalledWith('example');
  });
});
