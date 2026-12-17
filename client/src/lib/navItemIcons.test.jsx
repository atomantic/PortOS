import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { NAV_PRESENTATION } from './navPresentation.js';

describe('lazy nav item icons', () => {
  it('keeps section icons eager and item icons as same-size placeholders that swap to the real icon', async () => {
    expect(NAV_PRESENTATION['/cos/agents'].icon.displayName).toBe('Cpu');
    expect(NAV_PRESENTATION['/brain/inbox'].icon.displayName).toBe('MessageSquare');
    const Icon = NAV_PRESENTATION['/brain/inbox'].icon;
    const { container } = render(<Icon size={18} data-testid="nav-icon" />);
    const first = container.firstElementChild;
    expect(first.getAttribute('aria-hidden')).toBe('true');
    await screen.findByTestId('nav-icon');
    expect(container.querySelector('svg')).not.toBeNull();
  });
});
