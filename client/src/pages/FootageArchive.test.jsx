import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from '../lib/router/index.js';
import FootageArchive from './FootageArchive.jsx';

const api = vi.hoisted(() => ({
  searchFootageArchive: vi.fn(),
  replaceFootageArchive: vi.fn(),
  copyFootageToGallery: vi.fn(),
  getFootageSync: vi.fn(),
  startFootageSync: vi.fn(),
  stopFootageSync: vi.fn(),
}));
vi.mock('../services/apiMedia.js', () => api);

const shot = {
  id: 'press-123', title: 'Stamping press', description: 'Workers near a press',
  tags: ['factory'], durationSeconds: 7, rights: 'public-domain', collection: 'Industrial',
  credit: 'National Archives', sourceUrl: 'https://archive.org/details/press',
  downloadUrl: 'https://publicfootagearchive.com/download/press-123',
};
const inventory = ({ local = false, starter = false } = {}) => ({
  collections: ['Industrial'], catalogCount: 1, total: 1, starter,
  items: [{ ...shot, ...(local ? { localVideoUrl: '/api/media/archive/press-123/video' } : {}) }],
});
const renderPage = (path = '/media/archive') => render(
  <MemoryRouter initialEntries={[path]}><FootageArchive /></MemoryRouter>,
);

vi.mock('../hooks/useSocketEvent.js', () => ({ useSocketEvent: vi.fn() }));

beforeEach(() => {
  vi.resetAllMocks();
  api.getFootageSync.mockResolvedValue({ sync: null });
});

it('searches locally with filters and gives metadata-only results no remote preview', async () => {
  api.searchFootageArchive.mockResolvedValue(inventory({ starter: true }));
  const user = userEvent.setup();
  const { container } = renderPage();
  expect(await screen.findByRole('heading', { name: shot.title })).toBeVisible();
  expect(screen.getByText(/Showing one starter clip/)).toBeVisible();
  expect(container.querySelector('video')).toBeNull();
  expect(screen.getByRole('button', { name: 'Save to archive' })).toBeVisible();
  expect(screen.queryByRole('link', { name: 'Download from source' })).not.toBeInTheDocument();
  await user.type(screen.getByRole('searchbox'), 'factory');
  await user.click(screen.getByRole('button', { name: 'Search' }));
  await user.click(screen.getByRole('checkbox', { name: 'Stored on this instance' }));
  expect(api.searchFootageArchive).toHaveBeenLastCalledWith(
    expect.objectContaining({ q: 'factory', local: '1', offset: 0 }), expect.any(Object),
  );
});

it('opens an offline preview on demand and copies through the gallery workflow', async () => {
  api.searchFootageArchive.mockResolvedValue(inventory({ local: true }));
  api.copyFootageToGallery.mockResolvedValue({ id: 'upload-copy' });
  const user = userEvent.setup();
  const { container } = renderPage('/media/archive?q=factory');
  await user.click(await screen.findByRole('button', { name: 'Preview locally' }));
  expect(container.querySelector('video')).toHaveAttribute('src', '/api/media/archive/press-123/video');
  await user.click(screen.getByRole('button', { name: 'Copy to gallery' }));
  expect(api.copyFootageToGallery).toHaveBeenCalledWith(shot.id);
  expect(await screen.findByRole('link', { name: 'Open gallery copy' })).toHaveAttribute('href', '/media/history?preview=video%3Aupload-copy');
});

it('links to another page without changing the active search', async () => {
  api.searchFootageArchive.mockResolvedValue({ ...inventory(), total: 51 });
  const user = userEvent.setup();
  renderPage('/media/archive?q=factory&collection=Industrial');
  await user.click(await screen.findByRole('button', { name: 'Next' }));
  await waitFor(() => expect(api.searchFootageArchive).toHaveBeenLastCalledWith(
    expect.objectContaining({ q: 'factory', collection: 'Industrial', offset: 24 }), expect.any(Object),
  ));
});

it('starts a server-side catalog sync and distinguishes partial coverage', async () => {
  api.searchFootageArchive.mockResolvedValue({ ...inventory(), reportedCount: 3782 });
  api.startFootageSync.mockResolvedValue({ sync: { status: 'running', phase: 'catalog' } });
  const user = userEvent.setup();
  renderPage();
  expect(await screen.findByText(/The source reports 3,782 clips/)).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Sync from Public Footage' }));
  expect(api.startFootageSync).toHaveBeenCalledWith('catalog', undefined, { silent: true });
  expect(await screen.findByText('Fetching the film index…')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Save to archive' })).toBeDisabled();
});

it('queues a single clip for local storage instead of starting a browser download', async () => {
  api.searchFootageArchive.mockResolvedValue(inventory({ starter: true }));
  api.startFootageSync.mockResolvedValue({ sync: { status: 'running', phase: 'videos', done: 0, total: 1 } });
  const user = userEvent.setup();
  renderPage();
  await user.click(await screen.findByRole('button', { name: 'Save to archive' }));
  expect(api.startFootageSync).toHaveBeenCalledWith('video', shot.id, { silent: true });
  expect(await screen.findByText('0 / 1 checked')).toBeVisible();
  expect(screen.getByText('Saving videos…').closest('[role="status"]')).toHaveTextContent(/^Saving videos…$/);
});
