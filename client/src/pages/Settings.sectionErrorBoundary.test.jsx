import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from '../lib/router/index.js';
import { openGroupedTab } from '../test/groupedTabs.js';

vi.mock('../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: vi.fn().mockResolvedValue({ features: [] }),
}));

let crashGeneral = true;
vi.mock('../components/settings/GeneralTab', () => ({
  GeneralTab: () => {
    if (crashGeneral) throw new Error('General tab exploded');
    return <div data-testid="general-tab">General tab healthy</div>;
  },
}));
vi.mock('../components/settings/CredentialsTab', () => ({
  default: () => <div data-testid="credentials-tab">Credentials tab healthy</div>,
}));

const Settings = (await import('./Settings')).default;

describe('Settings tab error isolation', () => {
  let consoleErrorSpy;

  beforeEach(() => {
    vi.clearAllMocks();
    crashGeneral = true;
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  it('keeps header and tab navigation usable when a tab crashes and resets automatically on tab switch', async () => {
    render(
      <MemoryRouter initialEntries={['/settings/general']}>
        <Routes>
          <Route path="/settings/:tab" element={<Settings />} />
        </Routes>
      </MemoryRouter>,
    );
    await act(async () => {});

    const alert = screen.getByRole('alert');
    expect(alert).toHaveAttribute('data-error-variant', 'panel');
    expect(alert).toHaveTextContent('General tab exploded');
    expect(screen.getByRole('heading', { name: 'Settings' })).toBeInTheDocument();

    // Switching to another tab clears the error automatically via resetKey={activeTab}.
    fireEvent.click(openGroupedTab(screen.getByRole('navigation', { name: 'Settings sections' }), 'Credentials'));
    expect(await screen.findByTestId('credentials-tab')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
