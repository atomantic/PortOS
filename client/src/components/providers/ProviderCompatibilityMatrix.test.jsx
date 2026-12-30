import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import ProviderCompatibilityMatrix from './ProviderCompatibilityMatrix';

describe('ProviderCompatibilityMatrix', () => {
  it('shows why a pair is blocked on keyboard focus and on tap', async () => {
    const onCompose = vi.fn();
    render(
      <ProviderCompatibilityMatrix
        harnesses={[{ id: 'h', label: 'Example Harness', enabled: true }]}
        services={[{ slug: 's', label: 'Example Service', enabled: false }]}
        compatibility={{ h: ['s'] }}
        onCompose={onCompose}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Compatibility matrix/ }));
    expect(screen.getByText(/select or focus for why/)).toBeInTheDocument();

    const cell = screen.getByRole('button', { name: 'Example Harness on Example Service: Example Service is switched off' });
    const user = userEvent.setup();
    await user.tab();
    await user.tab();
    expect(cell).toHaveFocus();
    expect(screen.getByRole('tooltip')).toHaveTextContent('Example Service is switched off');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

    await user.pointer({ keys: '[TouchA]', target: cell });
    expect(screen.getByRole('tooltip')).toHaveTextContent('Example Service is switched off');
    expect(onCompose).not.toHaveBeenCalled();
  });
});
