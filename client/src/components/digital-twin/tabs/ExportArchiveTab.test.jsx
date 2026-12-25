import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from '../../../lib/router/index.js';

vi.mock('./ExportTab', () => ({ default: () => <div data-testid="prompt-export-view">Prompt Export View</div> }));
vi.mock('./LegacyExportTab', () => ({ default: () => <div data-testid="legacy-bundle-view">Legacy Bundle View</div> }));
vi.mock('./TimeCapsuleTab', () => ({ default: () => <div data-testid="time-capsule-view">Time Capsule View</div> }));

import ExportArchiveTab from './ExportArchiveTab.jsx';

function LocationProbe() {
  const { pathname, search } = useLocation();
  return <span data-testid="location">{pathname + search}</span>;
}

const renderArchive = (initialPath = '/digital-twin/export') => render(
  <MemoryRouter initialEntries={[initialPath]}>
    <Routes>
      <Route path="/digital-twin/export" element={<ExportArchiveTab />} />
    </Routes>
    <LocationProbe />
  </MemoryRouter>,
);

describe('ExportArchiveTab', () => {
  it('defaults to Prompt Export and switches modes via the inline switcher', async () => {
    const user = userEvent.setup();
    renderArchive();

    expect(await screen.findByTestId('prompt-export-view')).toBeInTheDocument();
    expect(screen.queryByTestId('legacy-bundle-view')).toBeNull();
    expect(screen.queryByTestId('time-capsule-view')).toBeNull();

    await user.click(screen.getByRole('tab', { name: 'Legacy Bundle' }));
    expect(await screen.findByTestId('legacy-bundle-view')).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('/digital-twin/export?mode=legacy');

    await user.click(screen.getByRole('tab', { name: 'Time Capsule' }));
    expect(await screen.findByTestId('time-capsule-view')).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('/digital-twin/export?mode=time-capsule');

    await user.click(screen.getByRole('tab', { name: 'Prompt Export' }));
    expect(await screen.findByTestId('prompt-export-view')).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('/digital-twin/export');
  });

  it('opens directly to Legacy Bundle when ?mode=legacy is set', async () => {
    renderArchive('/digital-twin/export?mode=legacy');
    expect(await screen.findByTestId('legacy-bundle-view')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Legacy Bundle' })).toHaveAttribute('aria-selected', 'true');
  });

  it('opens directly to Time Capsule when ?mode=time-capsule is set', async () => {
    renderArchive('/digital-twin/export?mode=time-capsule');
    expect(await screen.findByTestId('time-capsule-view')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Time Capsule' })).toHaveAttribute('aria-selected', 'true');
  });
});
