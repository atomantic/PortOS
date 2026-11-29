import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from '../lib/router/index.js';
const fixture = vi.hoisted(() => ({ status: null, options: null }));
vi.mock('../hooks/useMaintenance.js', () => ({ useMaintenance: options => { fixture.options = options; return { status: fixture.status }; } }));
import MaintenanceBanner from './MaintenanceBanner.jsx';

const show = status => { fixture.status = status; return render(<MemoryRouter><MaintenanceBanner /></MemoryRouter>); };

describe('MaintenanceBanner', () => {
  it('uses the coarse banner mode and renders the draining blocker count', () => {
    show({ state: 'draining', blockerCount: 3 });
    expect(fixture.options).toEqual({ mode: 'banner' });
    expect(screen.getByRole('status')).toHaveTextContent('3 recorded operation(s) awaiting completion verification');
  });
  it('warns about paused agent starts before the journal enters maintenance', () => {
    show({ state: 'normal', blockerCount: 0, agentDiskPressure: 'low' });
    expect(screen.getByRole('status')).toHaveTextContent('Low disk space. New agents are paused');
  });
  it('renders nothing for normal operation and a warning for unavailable state', () => {
    const { container, unmount } = show({ state: 'normal', blockerCount: 0 });
    expect(container).toBeEmptyDOMElement();
    unmount();
    show({ state: 'unavailable', blockerCount: 0 });
    expect(screen.getByRole('status')).toHaveTextContent('recovery needed');
    expect(screen.getByRole('link', { name: 'View maintenance' })).toHaveAttribute('href', '/settings/general');
  });
});
