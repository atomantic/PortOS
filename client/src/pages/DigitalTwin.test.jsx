import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from '../lib/router/index.js';
import { openGroupedTab, readGroupedTabs } from '../test/groupedTabs.js';

const api = vi.hoisted(() => ({
  getDigitalTwinStatus: vi.fn(),
  getDigitalTwinSettings: vi.fn(),
}));
vi.mock('../services/apiDigitalTwin.js', () => ({
  getDigitalTwinStatus: api.getDigitalTwinStatus,
  getDigitalTwinSettings: api.getDigitalTwinSettings,
}));
// useInstanceFeatures reads apiAppShell.js directly (#16562); the barrel mock above
// never provided getInstanceFeatures, so keep the hook on its fail-open path.
vi.mock('../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: vi.fn(() => Promise.reject(new Error('features unavailable'))),
}));
vi.mock('../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});
vi.mock('../components/digital-twin/tabs/OverviewTab', () => ({
  default: ({ settings, onRefresh, onSettingsChange }) => <div>
    <span>Context: {settings?.maxContextTokens}</span>
    <button onClick={onRefresh}>Refresh snapshot</button>
    <button onClick={() => onSettingsChange({ maxContextTokens: 9000 })}>Apply saved settings</button>
  </div>,
}));
import socket from '../services/socket';
import DigitalTwin from './DigitalTwin';

beforeEach(() => {
  vi.clearAllMocks();
  api.getDigitalTwinStatus.mockResolvedValue({ healthScore: 10, documentCount: 2, enabledDocuments: 1 });
  api.getDigitalTwinSettings.mockResolvedValue({ maxContextTokens: 4000 });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
const mount = async () => {
  const result = render(<MemoryRouter><DigitalTwin /></MemoryRouter>);
  await screen.findByText('Context: 4000');
  return result;
};
const reads = count => {
  expect(api.getDigitalTwinStatus).toHaveBeenCalledTimes(count);
  expect(api.getDigitalTwinSettings).toHaveBeenCalledTimes(count);
};

describe('Digital Twin snapshot lifecycle', () => {
  it('reads on events, reconnect and reshow without recurring reads; removes listeners on unmount', async () => {
    const view = await mount();
    vi.useFakeTimers();
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    reads(1);
    api.getDigitalTwinStatus.mockResolvedValue({ healthScore: 70, documentCount: 4, enabledDocuments: 3 });
    api.getDigitalTwinSettings.mockResolvedValue({ maxContextTokens: 8000 });
    await act(async () => { socket.emit('digital-twin:changed', {}); });
    expect(screen.getByText('3/4 docs')).toBeInTheDocument();
    expect(screen.getByText('Context: 8000')).toBeInTheDocument();
    reads(2);
    await act(async () => { socket.emit('connect'); });
    reads(3);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      socket.emit('digital-twin:changed', {});
    });
    reads(3);
    visibility.mockReturnValue('visible');
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    reads(4);
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    reads(4);
    view.unmount();
    await act(async () => { socket.emit('digital-twin:changed', {}); socket.emit('connect'); });
    reads(4);
  });

  it('retains last good data on errors and protects immediate mutation updates from an older read', async () => {
    await mount();
    api.getDigitalTwinSettings.mockRejectedValueOnce(new Error('offline'));
    await act(async () => { socket.emit('digital-twin:changed', {}); });
    expect(screen.getByText('Context: 4000')).toBeInTheDocument();
    expect(screen.getByText('1/2 docs')).toBeInTheDocument();
    let finish;
    api.getDigitalTwinSettings.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await act(async () => { fireEvent.click(screen.getByText('Refresh snapshot')); });
    fireEvent.click(screen.getByText('Apply saved settings'));
    expect(screen.getByText('Context: 9000')).toBeInTheDocument();
    await act(async () => { finish({ maxContextTokens: 4000 }); });
    expect(screen.getByText('Context: 9000')).toBeInTheDocument();
  });

  it('hides health score and doc ratio on a fresh install with only behavioral documents, then restores them once a non-behavioral document exists', async () => {
    api.getDigitalTwinStatus.mockResolvedValue({
      healthScore: 7,
      documentCount: 1,
      enabledDocuments: 1,
      documentsByCategory: { behavioral: 1 },
    });
    await mount();

    expect(screen.queryByText(/Health:/)).not.toBeInTheDocument();
    expect(screen.queryByText(/7% \(Needs Work\)/)).not.toBeInTheDocument();
    expect(screen.queryByText('1/1 docs')).not.toBeInTheDocument();

    api.getDigitalTwinStatus.mockResolvedValue({
      healthScore: 45,
      documentCount: 2,
      enabledDocuments: 2,
      documentsByCategory: { behavioral: 1, core: 1 },
    });
    await act(async () => { socket.emit('digital-twin:changed', {}); });

    expect(screen.getByText('Health:')).toBeInTheDocument();
    expect(screen.getByText('45% (Fair)')).toBeInTheDocument();
    expect(screen.getByText('2/2 docs')).toBeInTheDocument();
  });
});

describe('Digital Twin section tabs', () => {
  it('renders grouped section links with aria-current="page" and a grouped mobile select', async () => {
    await mount();
    const nav = screen.getByRole('navigation', { name: 'Digital Twin sections' });
    const navQueries = within(nav);
    expect(navQueries.queryByRole('tablist')).toBeNull();
    const grouped = Object.fromEntries(readGroupedTabs(nav));
    expect(Object.keys(grouped)).toEqual(['Profile', 'Sources', 'Assessment', 'Presence', 'Legacy']);
    const overview = navQueries.getByRole('link', { name: 'Overview', current: 'page' });
    expect(overview).toHaveAttribute('href', '/digital-twin/overview');
    expect(navQueries.getAllByRole('link', { current: 'page' })).toEqual([overview]);
    expect(overview.closest('[role="group"]')).toHaveAccessibleName('Profile');
    const select = screen.getByRole('combobox', { name: 'Digital Twin sections' });
    expect(select).toHaveClass('min-h-[44px]');
    expect([...select.querySelectorAll('optgroup')].map((group) => group.label)).toEqual([
      'Profile', 'Sources', 'Assessment', 'Presence', 'Legacy',
    ]);
    expect(select).toHaveValue('overview');
    // Consolidated tabs: Communication Style replaces Voice, Export & Archive merges Legacy/Time Capsule, Goals moved to /goals/longevity.
    expect(grouped.Profile).not.toContain('Goals');
    expect(grouped.Presence).toContain('Communication Style');
    expect(grouped.Presence).not.toContain('Voice');
    expect(grouped.Legacy).toEqual(['Export & Archive']);
    expect(openGroupedTab(nav, 'Communication Style')).toHaveAttribute('href', '/digital-twin/voice');
    expect(openGroupedTab(nav, 'Export & Archive')).toHaveAttribute('href', '/digital-twin/export');
  });
});
