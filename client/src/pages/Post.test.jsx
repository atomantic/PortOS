import { describe, expect, it, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from '../lib/router/index.js';
import Post from './Post';

vi.mock('../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: vi.fn().mockResolvedValue({ features: [] }),
}));
vi.mock('../components/meatspace/tabs/PostTab', () => ({ default: () => null }));

async function renderPost(path) {
  const result = render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/post/:tab/:subtab?" element={<Post />} />
      </Routes>
    </MemoryRouter>,
  );
  await act(async () => {});
  return result;
}

describe('POST header', () => {
  it('shows one correctly expanded title and grouped section links with mobile select', async () => {
    await renderPost('/post/launcher');

    const [title] = screen.getAllByRole('heading');
    expect(screen.getAllByRole('heading')).toHaveLength(1);
    expect(title).toHaveTextContent('Brain Training');
    expect(title.tagName).toBe('H1');
    const nav = screen.getByRole('navigation', { name: 'Brain Training sections' });
    const navQueries = within(nav);
    expect(navQueries.queryByRole('tablist')).toBeNull();
    const groups = [...nav.querySelectorAll('[role="group"]')];
    expect(groups.map((group) => group.getAttribute('aria-labelledby'))).toHaveLength(3);
    expect(groups[0]).toHaveAccessibleName('Practice');
    expect(groups[1]).toHaveAccessibleName('Tracking');
    expect(groups[2]).toHaveAccessibleName('Trainers');
    const launcher = navQueries.getByRole('link', { name: 'Launcher', current: 'page' });
    expect(launcher).toHaveAttribute('href', '/post/launcher');
    expect(navQueries.getAllByRole('link', { current: 'page' })).toEqual([launcher]);
    const select = screen.getByRole('combobox', { name: 'Brain Training sections' });
    expect([...select.querySelectorAll('optgroup')].map((group) => group.label)).toEqual([
      'Practice', 'Tracking', 'Trainers',
    ]);
    expect(select).toHaveValue('launcher');
  });

  it('does not add section navigation to an in-progress session', async () => {
    await renderPost('/post/session/run');

    expect(screen.getByRole('heading', { name: 'Brain Training' })).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Brain Training sections' })).not.toBeInTheDocument();
  });
});
