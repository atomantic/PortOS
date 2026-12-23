import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PROJECT_NO_CLIP, MV_ROUTES, installMusicVideoPageHooks, openProjectMenu } from '../test/musicVideoPageMocks.jsx';
import { MemoryRouter } from '../lib/router/index.js';
import { checkMusicVideoBundle, getMusicVideoProject, listMusicVideoProjects } from '../services/apiMusicVideo.js';

installMusicVideoPageHooks();

const open = async (project = PROJECT_NO_CLIP) => {
  listMusicVideoProjects.mockResolvedValue([project]);
  getMusicVideoProject.mockResolvedValue(project);
  render(<MemoryRouter initialEntries={[`/music-video/${project.id}`]}>{MV_ROUTES}</MemoryRouter>);
  await screen.findByRole('heading', { level: 2, name: project.name });
};
// Export is in the header's overflow menu; the menu closes on each choice.
const exportButton = () => openProjectMenu().getByRole('menuitem', { name: 'Export project bundle (preview)' });

describe('Music Video bundle export', () => {
  const downloads = [];
  const record = event => { const link = event.target.closest?.('a[download]'); if (link) { downloads.push(link.getAttribute('href')); event.preventDefault(); } };
  document.addEventListener('click', record);
  afterEach(() => { downloads.length = 0; localStorage.clear(); });

  it('disables the menu item while the project is being checked', async () => {
    vi.mocked(checkMusicVideoBundle).mockReturnValue(new Promise(() => {}));
    await open();
    fireEvent.click(exportButton());
    expect(exportButton()).toBeDisabled();
  });

  it('shows the refusal and starts no download', async () => {
    vi.mocked(checkMusicVideoBundle).mockRejectedValue(new Error('This Music Video is a Blender film, which a project bundle cannot carry yet'));
    await open();
    fireEvent.click(exportButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('Blender film');
    expect(screen.queryByRole('link', { name: 'Download bundle' })).not.toBeInTheDocument();
    expect(downloads).toEqual([]);
  });

  it('lists what is left out before the download starts', async () => {
    vi.mocked(checkMusicVideoBundle).mockResolvedValue({ ok: true, omitted: ['Excerpt renders', 'Vocal stem'], sizeBytes: 3 * 1024 ** 3 });
    await open();
    fireEvent.click(exportButton());
    const link = await screen.findByRole('link', { name: 'Download bundle' });
    expect(screen.getByText('Excerpt renders')).toBeInTheDocument();
    expect(screen.getByText(/The bundle holds about 3 GB of media\./)).toBeInTheDocument();
    expect(downloads).toEqual([]);
    expect(link).toHaveAttribute('href', `/api/music-video/${PROJECT_NO_CLIP.id}/bundle-stream`);
    fireEvent.click(link);
    expect(downloads).toEqual([link.getAttribute('href')]);
  });

  it('downloads at once when nothing is left out, and says that phone clips keep their place', async () => {
    vi.mocked(checkMusicVideoBundle).mockResolvedValue({ ok: true, omitted: [], sizeBytes: 1 });
    await open();
    fireEvent.click(exportButton());
    await waitFor(() => expect(downloads).toEqual([`/api/music-video/${PROJECT_NO_CLIP.id}/bundle-stream`]));
    expect(screen.getByText(/Phone clips in it keep the place where they were filmed/)).toBeInTheDocument();
  });

  it('shows the left-out list on an imported project until it is acknowledged', async () => {
    await open({ ...PROJECT_NO_CLIP, bundleImport: { notes: [], omitted: ['MIDI transcription'] } });
    expect(await screen.findByText('MIDI transcription')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Got it' }));
    expect(screen.queryByText('MIDI transcription')).not.toBeInTheDocument();
  });
});
