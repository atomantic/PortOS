import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from '../../lib/router/index.js';
import FilmDevelopmentPanel from './FilmDevelopmentPanel.jsx';
import { getFilmDevelopment } from '../../services/apiFilmDevelopment.js';

vi.mock('../../services/apiFilmDevelopment.js', async importOriginal => ({ ...(await importOriginal()), getFilmDevelopment: vi.fn() }));

const FILES = {
  '/api/writers-room/works/wr-work-1/development/fdv-plan/file?version=1': '# Continuity\n\n<script>window.__ran = 1</script> Ana keeps the **red scarf**.\n\n![beacon](https://example.com/b.png)',
};

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    if (String(url).includes('/missing')) return { ok: false, text: async () => '' };
    return { ok: true, text: async () => FILES[url] ?? '' };
  }));
});
afterEach(() => { vi.unstubAllGlobals(); delete window.__ran; });

const version = (n, extra = {}) => ({ version: n, status: 'pending', source: 'upload', createdAt: '2026-01-02T00:00:00Z', ...extra });
// Version entries carry their own media type, as the server stores them.
const typed = (artifact) => ({ ...artifact, versions: artifact.versions.map((v) => ({ mimeType: artifact.mimeType, ...v })) });
const map = typed({
  id: 'fdv-map', kind: 'map', title: 'Seating', version: 2, status: 'pending', mimeType: 'image/png', updatedAt: '2026-01-03T00:00:00Z',
  versions: [version(1, { status: 'approved' }), version(2)], notes: [{ id: 'n1', text: 'Swap the chairs', version: 1, createdAt: '2026-01-02T00:00:00Z', resolvedAt: null }],
  links: { draftId: 'wr-draft-a', shotIds: ['door', 'gone'] },
});
const plan = typed({ id: 'fdv-plan', kind: 'plan', title: 'Continuity', version: 1, status: 'pending', mimeType: 'text/markdown', updatedAt: '2026-01-02T00:00:00Z', versions: [version(1)], notes: [], links: { draftId: null, shotIds: [] } });
const svg = typed({ id: 'fdv-svg', kind: 'diagram', title: 'Floor', version: 1, status: 'pending', mimeType: 'image/svg+xml', updatedAt: '2026-01-01T00:00:00Z', versions: [version(1)], notes: [], links: { draftId: null, shotIds: [] } });
const viewer = typed({ id: 'fdv-viewer', kind: 'viewer', title: 'Blocking viewer', version: 1, status: 'pending', mimeType: 'text/html', updatedAt: '2026-01-01T00:00:00Z', versions: [version(1)], notes: [], links: { draftId: null, shotIds: [] } });
const scenes = [{ sceneId: 'table', estimated: false }, { sceneId: 'door', estimated: false, direction: 'Insert' }, { sceneId: 'auto-3', estimated: true }];
const drafts = [{ id: 'wr-draft-a', label: 'Draft 1' }, { id: 'wr-draft-b', label: 'Draft 2' }];

function Search() {
  const { search } = useLocation();
  return <output data-testid="search">{search}</output>;
}

function renderPanel(path, artifacts = [map, plan, svg, viewer]) {
  getFilmDevelopment.mockResolvedValue({ items: artifacts, total: artifacts.length, nextCursor: null });
  const ops = {
    library: { workId: 'wr-work-1', stats: { total: artifacts.length, versions: 5, bytes: 100, removed: 0 }, shotCounts: {} },
    busy: false, error: null,
    review: vi.fn(async () => ({})), addNote: vi.fn(async () => ({})), restore: vi.fn(async () => ({})),
    update: vi.fn(async () => ({})), resolveNote: vi.fn(), remove: vi.fn(), upload: vi.fn(),
  };
  function Panel() {
    const id = new URLSearchParams(useLocation().search).get('dev');
    const detail = { data: { artifact: artifacts.find(a => a.id === id) } };
    return <FilmDevelopmentPanel workId="wr-work-1" title="Example Reel" development={{ ...ops, detail }} plan={{ scenes }} shotId="door" drafts={drafts} activeDraftId="wr-draft-b" />;
  }
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/film/:workId" element={(
          <>
            <Panel />
            <Search />
          </>
        )} />
      </Routes>
    </MemoryRouter>,
  );
  return ops;
}

describe('FilmDevelopmentPanel', () => {
  it('reviews and notes the version on screen, restores it and offers its original', async () => {
    const ops = renderPanel('/film/wr-work-1?dev=fdv-map&v=1');
    const drawer = within(await screen.findByRole('dialog'));
    // v1 shows its own verdict, not the current version's.
    expect(drawer.getByText('Approved')).toBeInTheDocument();
    expect(drawer.getByRole('button', { name: 'Approve v1' })).toBeDisabled();
    expect(drawer.getByRole('link', { name: 'Download original' })).toHaveAttribute('href', '/api/writers-room/works/wr-work-1/development/fdv-map/file?version=1&download=1');
    expect(await drawer.findByRole('group', { name: 'Image zoom' })).toBeInTheDocument();

    fireEvent.change(drawer.getByLabelText('Note on v1'), { target: { value: 'Keep this framing' } });
    fireEvent.click(drawer.getByRole('button', { name: 'Request changes' }));
    await waitFor(() => expect(ops.review).toHaveBeenCalledWith('fdv-map', { status: 'changes-requested', version: 1, note: 'Keep this framing' }));

    fireEvent.click(drawer.getByRole('button', { name: 'Make v1 current' }));
    await waitFor(() => expect(ops.restore).toHaveBeenCalledWith('fdv-map', 1));
    await waitFor(() => expect(screen.getByTestId('search').textContent).toBe('?dev=fdv-map'));
    // The current version's file check must finish before the fetch stub is removed.
    expect(await drawer.findByRole('img', { name: 'Seating v2' })).toBeInTheDocument();
  });

  it('offers ZIP imports and downloads the selected archive without embedding or diffing its bytes', async () => {
    const source = { ...plan, version: 2, mimeType: 'application/zip', versions: [...plan.versions, version(2, { mimeType: 'application/zip' })] };
    renderPanel('/film/wr-work-1?dev=fdv-plan', [source]);
    const drawer = within(await screen.findByRole('dialog'));
    const url = '/api/writers-room/works/wr-work-1/development/fdv-plan/file?version=2';
    expect(await drawer.findByRole('link', { name: 'Download ZIP v2' })).toHaveAttribute('href', url + '&download=1');
    expect(drawer.getByLabelText('Add version')).toHaveAttribute('accept', expect.stringContaining('.zip'));
    expect(drawer.queryByRole('link', { name: 'Open in a tab' })).toBeNull();
    expect(document.querySelector('iframe')).toBeNull();
    fireEvent.change(drawer.getByLabelText('Compare with'), { target: { value: '1' } });
    expect(await drawer.findByText('red scarf')).toBeInTheDocument();
    const download = drawer.getByRole('link', { name: 'Download ZIP v2' });
    expect(download).toHaveAttribute('download');
    expect(download).toHaveAttribute('data-native-download');
    expect(fetch).toHaveBeenCalledWith(url, { method: 'HEAD' });
    for (const [src, options] of fetch.mock.calls) {
      if (src === url) expect(options?.method).toBe('HEAD');
    }
  });

  it('edits links, keeping a shot that left the script listed until it is unchecked', async () => {
    const ops = renderPanel('/film/wr-work-1?dev=fdv-map');
    const links = within(await screen.findByRole('group', { name: 'Links' }));
    expect(links.getByLabelText('Draft revision')).toHaveValue('wr-draft-a');
    expect(links.getByLabelText('gone · not in script')).toBeChecked();
    expect(links.queryByLabelText(/auto-3/)).not.toBeInTheDocument();
    fireEvent.click(links.getByLabelText('gone · not in script'));
    fireEvent.click(links.getByLabelText('table'));
    fireEvent.change(links.getByLabelText('Draft revision'), { target: { value: 'wr-draft-b' } });
    fireEvent.click(links.getByRole('button', { name: 'Save links' }));
    expect(ops.update).toHaveBeenCalledWith('fdv-map', { draftId: 'wr-draft-b', shotIds: ['door', 'table'] });
  });

  it('renders Markdown without its HTML or images, shows SVG only as an image and runs HTML in an opaque sandbox', async () => {
    renderPanel('/film/wr-work-1?dev=fdv-plan');
    const article = await screen.findByRole('article', { name: 'Continuity v1' });
    expect(article.textContent).toContain('<script>window.__ran = 1</script>');
    expect(article.querySelector('script, img')).toBeNull();
    expect(within(article).getByText('red scarf').tagName).toBe('STRONG');
    expect(window.__ran).toBeUndefined();
    fireEvent.click(screen.getByRole('button', { name: /Close development file/ }));

    fireEvent.click(screen.getByRole('button', { name: /Open Floor/ }));
    const image = await screen.findByRole('img', { name: 'Floor v1' });
    expect(image.tagName).toBe('IMG');
    expect(image).toHaveAttribute('src', '/api/writers-room/works/wr-work-1/development/fdv-svg/file?version=1');
    fireEvent.click(screen.getByRole('button', { name: /Close development file/ }));

    fireEvent.click(screen.getByRole('button', { name: /Open Blocking viewer/ }));
    const frame = await screen.findByTitle('Blocking viewer v1');
    expect(frame.tagName).toBe('IFRAME');
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
  });

  it('renames and adds a version to the open artifact without changing links', async () => {
    const ops = renderPanel('/film/wr-work-1?dev=fdv-map&v=1');
    const drawer = within(await screen.findByRole('dialog'));
    fireEvent.change(drawer.getByLabelText('Artifact title'), { target: { value: 'Entry plan' } });
    fireEvent.click(drawer.getByRole('button', { name: 'Rename' }));
    expect(ops.update).toHaveBeenCalledWith('fdv-map', { title: 'Entry plan' });
    const upload = new File(['next'], 'next.png', { type: 'image/png' });
    ops.upload.mockResolvedValueOnce({ artifact: { id: 'fdv-map', version: 3 } });
    fireEvent.change(drawer.getByLabelText('Add version'), { target: { files: [upload] } });
    expect(ops.upload).toHaveBeenCalledWith(upload, { artifactId: 'fdv-map' });
    await waitFor(() => expect(screen.getByTestId('search').textContent).toBe('?dev=fdv-map'));
    // The current version's file check must finish before the fetch stub is removed.
    expect(await drawer.findByRole('img', { name: 'Seating v2' })).toBeInTheDocument();
  });

  it('says a file is missing instead of showing it blank', async () => {
    renderPanel('/film/wr-work-1', [{ ...map, missing: true, versions: [version(1), version(2, { missing: true })] }]);
    expect(await screen.findByText('File missing on this machine')).toBeInTheDocument();
  });
});
