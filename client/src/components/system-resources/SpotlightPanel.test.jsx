import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

const api = vi.hoisted(() => ({ checkSpotlightIndexing: vi.fn() }));
vi.mock('../../services/apiSystem.js', () => api);
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const SpotlightPanel = (await import('./SpotlightPanel.jsx')).default;

describe('SpotlightPanel', () => {
  it('runs nothing until asked, then names the exact indexed folders, offers the parent only as an option and links the settings pane', async () => {
    api.checkSpotlightIndexing.mockResolvedValue({
      supported: true,
      settingsUrl: 'x-apple.systempreferences:example',
      coverPath: '/Users/example/code',
      dirs: [
        { path: '/Users/example/code/portos', label: 'PortOS', indexedCount: 1500 },
        { path: '/Users/example/code/app', label: 'Example App', indexedCount: 0 },
        { path: '/Users/example/code/site', label: 'Site', indexedCount: 500 },
        { path: '/Users/example/.agent-tool', label: 'Example Agent', kind: 'tool', indexedCount: 250 },
        { path: '/Users/example/code/other', label: 'Other', indexedCount: null },
      ],
    });
    render(<SpotlightPanel />);
    expect(api.checkSpotlightIndexing).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Check' }));
    expect(await screen.findByText(/indexed 2,250 items/)).toBeTruthy();
    expect(screen.getByText('Agent tools')).toBeTruthy();
    expect(screen.getByText('/Users/example/.agent-tool', { selector: 'code' })).toBeTruthy();
    expect(screen.getByText('/Users/example/code/portos', { selector: 'code' })).toBeTruthy();
    expect(screen.getByText('/Users/example/code/site', { selector: 'code' })).toBeTruthy();
    expect(screen.getByText(/also hides everything else inside it/)).toBeTruthy();
    expect(screen.getByText('/Users/example/code', { selector: 'code' })).toBeTruthy();
    expect(screen.getByText(/only helps when that is the Mac running PortOS/)).toBeTruthy();
    expect(screen.getByRole('link', { name: /Open Spotlight settings/ }).getAttribute('href')).toBe('x-apple.systempreferences:example');
    expect(screen.getByText('excluded')).toBeTruthy();
    expect(screen.getByText("couldn't check")).toBeTruthy();
  });

  it('confirms exclusion, and says so plainly off macOS', async () => {
    api.checkSpotlightIndexing.mockResolvedValueOnce({
      supported: true, settingsUrl: 'x', coverPath: null,
      dirs: [{ path: '/Users/example/code/portos', label: 'PortOS', indexedCount: 0 }],
    });
    render(<SpotlightPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'Check' }));
    expect(await screen.findByText(/isn't indexing your code or agent folders/)).toBeTruthy();
    api.checkSpotlightIndexing.mockResolvedValueOnce({ supported: false });
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(await screen.findByText(/macOS only/)).toBeTruthy();
  });
});
