import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useNavigate } from '../lib/router/index.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getNavPageForPath } from '../../../server/lib/navManifest.js';

vi.mock('../services/apiAppShell.js', () => ({ getSelfInstance: vi.fn() }));
vi.mock('../services/shellBootstrap.js', () => ({ readShellBootstrap: (_key, fetcher) => fetcher() }));

import { getSelfInstance } from '../services/apiAppShell.js';
import useRecordTitle from './useRecordTitle.js';
import { getRecordTitles } from '../lib/recordTitles.js';
import useDocumentTitle, { setDocumentTitleInstanceName } from './useDocumentTitle.js';

function TitleFixture() {
  const navigate = useNavigate();
  useDocumentTitle();
  return <div>
    <button onClick={() => navigate('/brain/inbox')}>Brain</button>
    <button onClick={() => navigate('/not-a-route')}>Unknown</button>
    <button onClick={() => navigate('/settings/general')}>Settings</button>
  </div>;
}

describe('useDocumentTitle', () => {
  beforeEach(() => {
    vi.mocked(getSelfInstance).mockResolvedValue({ name: 'Studio' });
  });

  it('tracks route labels, falls back for unknown paths, and preserves the page on rename', async () => {
    render(<MemoryRouter initialEntries={['/cos/tasks']}><TitleFixture /></MemoryRouter>);
    await waitFor(() => expect(document.title).toBe(`${getNavPageForPath('/cos/tasks').breadcrumb} · PortOS: Studio`));

    fireEvent.click(screen.getByRole('button', { name: 'Brain' }));
    await waitFor(() => expect(document.title).toBe(`${getNavPageForPath('/brain/inbox').breadcrumb} · PortOS: Studio`));

    fireEvent.click(screen.getByRole('button', { name: 'Unknown' }));
    await waitFor(() => expect(document.title).toBe('PortOS: Studio'));

    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    await waitFor(() => expect(document.title).toBe(`${getNavPageForPath('/settings/general').breadcrumb} · PortOS: Studio`));
    act(() => setDocumentTitleInstanceName('New name'));
    await waitFor(() => expect(document.title).toBe(`${getNavPageForPath('/settings/general').breadcrumb} · PortOS: New name`));
  });

  it('puts the record name ahead of the page name once a detail page publishes it', async () => {
    localStorage.clear();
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
