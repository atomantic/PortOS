import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from '../lib/router/index.js';
import { otherPostSections, TOPIC_SURFACE_SECTIONS } from '../components/meatspace/post/practiceCatalog';
import Post from './Post';

vi.mock('../components/meatspace/tabs/PostTab', () => ({ default: () => null }));

function renderPost(path) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/post/:tab/:subtab?" element={<Post />} />
      </Routes>
    </MemoryRouter>
  );
}

describe('POST header', () => {
  it('shows one correctly expanded title and keeps the launcher section links alongside it', () => {
    renderPost('/post/launcher');

    const [title] = screen.getAllByRole('heading');
    expect(screen.getAllByRole('heading')).toHaveLength(1);
    expect(title).toHaveTextContent('Brain Training');
    expect(title.tagName).toBe('H1');
    const nav = screen.getByRole('navigation', { name: 'Brain Training sections' });
    expect(title.closest('header')).toContainElement(nav);
    const links = within(nav).getAllByRole('link').map(link => link.getAttribute('href'));
    const expected = [...otherPostSections('launcher'), ...TOPIC_SURFACE_SECTIONS].map(section => section.to);
    expect(links.toSorted()).toEqual(expected.toSorted());
    expect(links[0]).toBe('/post/explore');
  });

  it('does not add launcher navigation to an in-progress session', () => {
    renderPost('/post/session/run');

    expect(screen.getByRole('heading', { name: 'Brain Training' })).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Brain Training sections' })).not.toBeInTheDocument();
  });
});
