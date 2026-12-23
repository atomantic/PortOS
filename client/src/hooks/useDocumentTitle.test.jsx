import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate } from '../lib/router/index.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getNavPageForPath } from '../../../server/lib/navManifest.js';
import { isPublicGuestRoute } from '../lib/publicGuestRoutes.js';

vi.mock('../services/apiAppShell.js', () => ({ getSelfInstance: vi.fn() }));
vi.mock('../services/shellBootstrap.js', () => ({ readShellBootstrap: (_key, fetcher) => fetcher() }));

import { getSelfInstance } from '../services/apiAppShell.js';
import useRecordTitle from './useRecordTitle.js';
import { getRecordTitles } from '../lib/recordTitles.js';
import useDocumentTitle, { setDocumentTitleInstanceName } from './useDocumentTitle.js';

function TitleFixture() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  useDocumentTitle({ includeInstanceName: !isPublicGuestRoute(pathname) });
  return <div>
    <button onClick={() => navigate('/')}>Dashboard</button>
    <button onClick={() => navigate('/brain/inbox')}>Brain</button>
    <button onClick={() => navigate('/not-a-route')}>Unknown</button>
    <button onClick={() => navigate('/settings/general')}>Settings</button>
    <button onClick={() => navigate('/login')}>Login</button>
    <button onClick={() => navigate('/fableloom/join')}>FableLoom Join</button>
    <button onClick={() => navigate('/eidoverse/guest')}>Eidoverse Guest</button>
    <button onClick={() => navigate('/html-pages/gallery/run-1/2/launch')}>HTML Launch</button>
  </div>;
}

describe('useDocumentTitle', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.mocked(getSelfInstance).mockReset();
    vi.mocked(getSelfInstance).mockResolvedValue({ name: 'Studio' });
  });

  it('tracks route labels, falls back for unknown paths, and preserves the page on rename', async () => {
    render(<MemoryRouter initialEntries={['/cos/tasks']}><TitleFixture /></MemoryRouter>);
    await waitFor(() => expect(document.title).toBe(`${getNavPageForPath('/cos/tasks').breadcrumb} · PortOS: Studio`));

    fireEvent.click(screen.getByRole('button', { name: 'Brain' }));
    await waitFor(() => expect(document.title).toBe(`${getNavPageForPath('/brain/inbox').breadcrumb} · PortOS: Studio`));

    fireEvent.click(screen.getByRole('button', { name: 'Unknown' }));
    await waitFor(() => expect(document.title).toBe('Page not found · PortOS: Studio'));

    fireEvent.click(screen.getByRole('button', { name: 'Dashboard' }));
    await waitFor(() => expect(document.title).toBe('PortOS: Studio'));

    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    await waitFor(() => expect(document.title).toBe(`${getNavPageForPath('/settings/general').breadcrumb} · PortOS: Studio`));
    act(() => setDocumentTitleInstanceName('New name'));
    await waitFor(() => expect(document.title).toBe(`${getNavPageForPath('/settings/general').breadcrumb} · PortOS: New name`));
  });

  it('sets descriptive titles for standalone routes and launched HTML pages', async () => {
    function Detail({ name }) {
      const { pathname } = useLocation();
      useRecordTitle(pathname.endsWith('/launch') ? name : undefined);
      return null;
    }
    const { rerender } = render(<MemoryRouter initialEntries={['/login']}><TitleFixture /><Detail name={undefined} /></MemoryRouter>);
    await waitFor(() => expect(document.title).toBe('Sign in · PortOS: Studio'));

    fireEvent.click(screen.getByRole('button', { name: 'HTML Launch' }));
    await waitFor(() => expect(document.title).toBe('HTML Page · PortOS: Studio'));

    rerender(<MemoryRouter initialEntries={['/login']}><TitleFixture /><Detail name="Example garden" /></MemoryRouter>);
    await waitFor(() => expect(document.title).toBe('Example garden · HTML Page · PortOS: Studio'));

    // Navigating from an owner route to a hosted guest route hides the owner instance name.
    fireEvent.click(screen.getByRole('button', { name: 'FableLoom Join' }));
    await waitFor(() => expect(document.title).toBe('FableLoom Join · PortOS'));
  });

  it('updates document.title on hosted guest routes without calling getSelfInstance', async () => {
    render(<MemoryRouter initialEntries={['/fableloom/join']}><TitleFixture /></MemoryRouter>);
    await waitFor(() => expect(document.title).toBe('FableLoom Join · PortOS'));
    expect(getSelfInstance).not.toHaveBeenCalled();

    act(() => setDocumentTitleInstanceName('Private Studio'));
    expect(document.title).toBe('FableLoom Join · PortOS');

    fireEvent.click(screen.getByRole('button', { name: 'Eidoverse Guest' }));
    await waitFor(() => expect(document.title).toBe('Eidoverse Guest Visit · PortOS'));
    expect(getSelfInstance).not.toHaveBeenCalled();
  });

  it('puts the record name ahead of the page name once a detail page publishes it', async () => {
    function Detail({ name }) {
      useRecordTitle(name);
      return null;
    }
    const { rerender } = render(<MemoryRouter initialEntries={['/mood-boards/b-1']}><TitleFixture /><Detail name={undefined} /></MemoryRouter>);
    await waitFor(() => expect(document.title).toBe(`${getNavPageForPath('/mood-boards/b-1').breadcrumb} · PortOS: Studio`));
    expect(getRecordTitles()).toEqual({});

    rerender(<MemoryRouter initialEntries={['/mood-boards/b-1']}><TitleFixture /><Detail name="  Autumn palette " /></MemoryRouter>);
    await waitFor(() => expect(document.title).toBe(`Autumn palette · ${getNavPageForPath('/mood-boards/b-1').breadcrumb} · PortOS: Studio`));
    expect(getRecordTitles()).toEqual({ '/mood-boards/b-1': 'Autumn palette' });
  });
});
