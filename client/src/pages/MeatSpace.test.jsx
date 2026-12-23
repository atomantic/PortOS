import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from '../lib/router/index.js';

vi.mock('../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: vi.fn().mockResolvedValue({ features: [] }),
}));
vi.mock('../components/MortalLoomBanner', () => ({ default: () => null }));
vi.mock('../components/meatspace/tabs/OverviewTab', () => ({ default: () => <p>Overview content</p> }));
vi.mock('../components/meatspace/tabs/HealthTab', () => ({ default: () => <p>Health content</p> }));

import MeatSpace from './MeatSpace';

afterEach(cleanup);

it('marks the active section link when falling back to Overview and when switching sections', async () => {
  await act(async () => {
    render(
      <MemoryRouter initialEntries={['/meatspace/unknown']}>
        <Routes>
          <Route path="/meatspace/:tab" element={<MeatSpace />} />
        </Routes>
      </MemoryRouter>,
    );
  });

  const nav = screen.getByRole('navigation', { name: 'MeatSpace sections' });
  const overview = within(nav).getByRole('link', { name: 'Overview', current: 'page' });
  expect(overview).toHaveAttribute('href', '/meatspace/overview');
  expect(await screen.findByText('Overview content')).toBeVisible();

  await act(async () => {
    fireEvent.click(within(nav).getByRole('link', { name: 'Health' }));
  });

  const health = await within(nav).findByRole('link', { name: 'Health', current: 'page' });
  expect(health).toHaveAttribute('href', '/meatspace/health');
  expect(overview).not.toHaveAttribute('aria-current');
  expect(await screen.findByText('Health content')).toBeVisible();
});

it('renders grouped desktop links, a grouped phone select, and keeps print classes', async () => {
  let container;
  await act(async () => {
    ({ container } = render(
      <MemoryRouter initialEntries={['/meatspace/overview']}>
        <Routes>
          <Route path="/meatspace/:tab" element={<MeatSpace />} />
        </Routes>
      </MemoryRouter>,
    ));
  });

  const nav = screen.getByRole('navigation', { name: 'MeatSpace sections' });
  expect(nav).toHaveClass('print:hidden');
  expect(within(nav).queryByRole('tablist')).toBeNull();
  const groups = [...nav.querySelectorAll('[role="group"]')];
  expect(groups).toHaveLength(4);
  expect(groups[0]).toHaveAccessibleName('Vitals');
  expect(groups[1]).toHaveAccessibleName('Habits');
  expect(groups[2]).toHaveAccessibleName('Biomarkers');
  expect(groups[3]).toHaveAccessibleName('Data');
  const select = screen.getByRole('combobox', { name: 'MeatSpace sections' });
  expect(select).toHaveClass('min-h-[44px]');
  expect([...select.querySelectorAll('optgroup')].map((group) => group.label)).toEqual([
    'Vitals', 'Habits', 'Biomarkers', 'Data',
  ]);
  expect(container.querySelector('.print\\:overflow-visible')).toHaveClass('p-3', 'sm:p-6', 'print:overflow-visible');
});
