import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render as renderView, screen, waitFor, fireEvent, act, within } from '@testing-library/react';
import { MemoryRouter } from '../lib/router/index.js';
import DataManager from './DataManager';
import { formatBytes } from '../lib/formatters';
vi.mock('../components/dataManager/CosStoragePanel', () => ({ default: ({ onMaintenanceComplete }) => <button onClick={onMaintenanceComplete}>Complete recording cleanup</button> }));
import socket from '../services/socket';
import { getDataBackups, getRetiredFeatureData } from '../services/apiSystem.js';
import { getTombstoneSweepStatus, sweepTombstonesNow } from '../services/apiPeerSync.js';

const render = (ui) => renderView(ui, { wrapper: MemoryRouter });

// A directory with no server-side CATEGORIES entry comes back `classified: false`
// with both permission flags off. The row must explain *why* Archive/Purge are
// missing instead of leaving a dead end on the cleanup page (#3285).
const getDataOverview = vi.fn();
const getDataCategory = vi.fn();
const purgeDataCategory = vi.fn();

vi.mock('../services/apiSystem.js', () => ({
  getDataOverview: (...a) => getDataOverview(...a),
  getDataBackups: vi.fn(() => Promise.resolve([])),
  getDataCategory: (...a) => getDataCategory(...a),
  archiveDataCategory: vi.fn(),
  purgeDataCategory: (...a) => purgeDataCategory(...a),
  deleteDataBackup: vi.fn(),
  getRetiredFeatureData: vi.fn(() => Promise.resolve({ features: [] })),
  removeRetiredFeatureData: vi.fn(),
}));
vi.mock('../services/apiPeerSync.js', () => ({
  getTombstoneSweepStatus: vi.fn(() => Promise.resolve({ refused: [] })),
  sweepTombstonesNow: vi.fn(),
}));

const toastMock = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), warning: vi.fn(), error: vi.fn() }));
vi.mock('../components/ui/Toast', () => ({ default: toastMock }));
vi.mock('../hooks/useMediaUsages', () => ({ useMediaUsages: () => ({}), refreshMediaUsages: async () => {} }));
vi.mock('../services/apiProviders', async (original) => ({
  ...await original(),
  getProviders: async () => [],
}));
vi.mock('../services/socket', () => ({ default: { connected: true, on: vi.fn(), off: vi.fn(), emit: vi.fn() } }));

const UNKNOWN_DESCRIPTION = "Not classified — PortOS doesn't know if this is safe to remove";

const expandRow = (label) => {
  const toggle = screen.getAllByText(label).map((el) => el.closest('button')).find(Boolean);
  fireEvent.click(toggle);
};

const overview = {
  totalSize: 3000,
  dataDir: 'data',
  categories: [
    { key: 'mystery-dir', path: 'data/mystery-dir', label: 'mystery-dir', description: UNKNOWN_DESCRIPTION, archivable: false, deletable: false, classified: false, size: 2000, fileCount: 12 },
    { key: 'prompts', path: 'data/prompts', label: 'Prompts', description: 'AI prompt templates', archivable: false, deletable: false, classified: true, size: 1000, fileCount: 4 },
  ],
};

// #8110: TombstoneGcSection listened for `instances:peers:updated` without
// ever emitting `instances:subscribe` — the server sends that event only to
// its `instances` subscriber Set, so the handler could never fire unless some
// OTHER page (Instances.jsx) happened to hold the subscription. It must now
// hold its own subscription and re-subscribe + refetch after a reconnect.
describe('DataManager tombstone GC peer-refusal subscription (#8110)', () => {
  beforeEach(() => {
    getDataOverview.mockReset().mockResolvedValue(overview);
    getDataCategory.mockReset().mockResolvedValue({ key: 'mystery-dir', items: [] });
    getTombstoneSweepStatus.mockReset().mockResolvedValue({ refused: [] });
    socket.emit.mockClear();
  });

  it('names deleted-record cleanup in plain language (#10280)', async () => {
    render(<DataManager />);
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Deleted-record cleanup' })).toBeInTheDocument());
    const button = screen.getByRole('button', { name: 'Clean up deleted records now' });
    expect(button).toHaveAttribute('title', expect.stringMatching(/24 hours/));
    expect(screen.queryByText(/tombstone|GC|orchestrator|acked|snapshot-mode/i)).not.toBeInTheDocument();
  });

  it('names a paused peer and says to resume or remove it, not to turn it off', async () => {
    getTombstoneSweepStatus.mockResolvedValue({
      refused: ['universe', 'series', 'issue', 'mediaCollection'],
      heldByPausedPeers: [{ instanceId: 'peer-paused', kinds: ['universe', 'series', 'issue'] }],
    });
    render(<DataManager />);
    const note = await screen.findByText(/Paused peer peer-paused is holding universes, series, issues/);
    expect(note).toHaveTextContent('Resume or remove the peer to release them.');
    expect(note).toHaveTextContent('Pausing does not release the hold.');
    expect(note).not.toHaveTextContent('turn the peer off');
    const button = screen.getByRole('button', { name: 'Clean up deleted records now' });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', expect.stringMatching(/Resume or remove the peer to release them/));
    expect(button).not.toHaveAttribute('title', expect.stringMatching(/turn the peer off/));
  });

  it('subscribes to the instances room on mount', async () => {
    render(<DataManager />);
    await waitFor(() => expect(screen.getByText(UNKNOWN_DESCRIPTION)).toBeInTheDocument());
    await waitFor(() => expect(socket.emit).toHaveBeenCalledWith('instances:subscribe'));
  });

  it('re-subscribes and refetches refusal status after a socket reconnect', async () => {
    render(<DataManager />);
    await waitFor(() => expect(screen.getByText(UNKNOWN_DESCRIPTION)).toBeInTheDocument());
    const initialCalls = getTombstoneSweepStatus.mock.calls.length;

    // The page data can render before the child subscription's passive effect
    // runs, especially while the full client suite is under load.
    await waitFor(() => expect(socket.on).toHaveBeenCalledWith('connect', expect.any(Function)));
    const connectHandler = socket.on.mock.calls.find(([event]) => event === 'connect')?.[1];
    expect(connectHandler).toBeTypeOf('function');
    socket.emit.mockClear();
    await act(async () => connectHandler());

    await waitFor(() => expect(socket.emit).toHaveBeenCalledWith('instances:subscribe'));
    await waitFor(() => expect(getTombstoneSweepStatus.mock.calls.length).toBeGreaterThan(initialCalls));
  });
});

describe('DataManager tombstone GC status resource', () => {
  beforeEach(() => {
    getDataOverview.mockReset().mockResolvedValue(overview);
    getTombstoneSweepStatus.mockReset().mockResolvedValue({ refused: [] });
    socket.on.mockClear();
  });

  it('re-reads refusal status when a peer update event arrives', async () => {
    render(<DataManager />);
    const button = await screen.findByRole('button', { name: 'Clean up deleted records now' });
    await waitFor(() => expect(button).toBeEnabled());

    getTombstoneSweepStatus.mockResolvedValue({ refused: ['universe', 'series', 'mediaCollection'] });
    await waitFor(() => expect(socket.on).toHaveBeenCalledWith('instances:peers:updated', expect.any(Function)));
    const onPeers = socket.on.mock.calls.find(([event]) => event === 'instances:peers:updated')[1];
    await act(async () => onPeers({}));

    await waitFor(() => expect(button).toBeDisabled());
  });

  it('reports prunes of newer federated kinds instead of "Nothing is ready" (#17722)', async () => {
    toastMock.success.mockClear();
    toastMock.mockClear();
    sweepTombstonesNow.mockResolvedValue({
      universes: 0, series: 0, issues: 0, collections: 0, decks: 3, authors: 1,
      prunedByKind: { universe: 0, deck: 3, author: 1 },
      refused: [],
    });
    render(<DataManager />);
    const button = await screen.findByRole('button', { name: 'Clean up deleted records now' });
    // Cleanup stays disabled until the status read lands; a click before that is a no-op.
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith('Pruned 3 decks / 1 author'));
    expect(toastMock).not.toHaveBeenCalledWith('Nothing is ready to clean up.');
  });

  it('shows an error and keeps cleanup off when the status read fails instead of assuming no peer holds a deletion', async () => {
    getTombstoneSweepStatus.mockRejectedValue(new Error('503'));
    render(<DataManager />);

    expect(await screen.findByText(/Could not read peer sync status/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Clean up deleted records now' })).toBeDisabled();
  });
});

describe('DataManager unclassified rows (#3285)', () => {
  beforeEach(() => {
    getDataOverview.mockReset().mockResolvedValue(overview);
    getDataCategory.mockReset().mockResolvedValue({ key: 'mystery-dir', items: [] });
  });

  it('renders the outcome-phrased description for an unclassified directory', async () => {
    render(<DataManager />);
    await waitFor(() => expect(screen.getByText(UNKNOWN_DESCRIPTION)).toBeInTheDocument());
  });

  it('explains the withheld actions on expand, and keeps the protected wording for known categories', async () => {
    render(<DataManager />);
    await waitFor(() => expect(screen.getByText(UNKNOWN_DESCRIPTION)).toBeInTheDocument());

    // The label also appears in the "Largest" stat tile — expand via the row's
    // own toggle button, not the first text match.
    expandRow('mystery-dir');
    await waitFor(() => expect(screen.getByText(/withholds Archive and Purge/)).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /Archive|Purge/ })).not.toBeInTheDocument();

    expandRow('Prompts');
    await waitFor(() => expect(screen.getByText(/This category is protected/)).toBeInTheDocument());
  });
});

// `purgeScope: 'items'` categories hold the only copy of each file, so the row
// trades the whole-category Purge button for a per-entry delete (#3327).
const scopedOverview = {
  totalSize: 3000,
  dataDir: 'data',
  categories: [
    { key: 'images', path: 'data/images', label: 'Images', description: 'Uploaded and generated images', archivable: true, deletable: true, purgeScope: 'items', classified: true, size: 2000, fileCount: 2 },
    { key: 'screenshots', path: 'data/screenshots', label: 'Screenshots', description: 'Task screenshots and images dropped into shell sessions', archivable: true, deletable: true, purgeScope: 'category', classified: true, size: 1000, fileCount: 5 },
    { key: 'legacy', path: 'data/legacy', label: 'Legacy', description: 'From a server that predates purgeScope', archivable: false, deletable: true, classified: true, size: 500, fileCount: 1 },
  ],
};

describe('DataManager per-item purge (#3327)', () => {
  beforeEach(() => {
    getDataOverview.mockReset().mockResolvedValue(scopedOverview);
    getDataCategory.mockReset().mockResolvedValue({
      key: 'images',
      items: [{ name: 'render-0001.png', type: 'file', size: 1200 }],
    });
    purgeDataCategory.mockReset().mockResolvedValue({ category: 'images', subPath: 'render-0001.png' });
  });

  it('hides the whole-category Purge button and explains why', async () => {
    render(<DataManager />);
    await waitFor(() => expect(screen.getAllByText('Images').length).toBeGreaterThan(0));

    expandRow('Images');
    await waitFor(() => expect(screen.getByText(/no whole-category purge/)).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Purge' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Export backup (keeps originals)' })).toBeInTheDocument();
  });

  it('deletes a single entry through the subPath purge', async () => {
    render(<DataManager />);
    await waitFor(() => expect(screen.getAllByText('Images').length).toBeGreaterThan(0));

    expandRow('Images');
    const trash = await screen.findByRole('button', { name: 'Delete render-0001.png from Images' });
    fireEvent.click(trash);

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(purgeDataCategory).toHaveBeenCalledWith('images', { subPath: 'render-0001.png' }));
    // Reactive removal — the row leaves the table without a detail refetch.
    await waitFor(() => expect(screen.queryByText('render-0001.png')).not.toBeInTheDocument());
  });

  it('offers no delete for a directory entry — the server refuses those too', async () => {
    getDataCategory.mockResolvedValue({
      key: 'images',
      items: [
        { name: 'render-0001.png', type: 'file', size: 1200 },
        { name: '.scratch', type: 'directory', size: 800, fileCount: 3 },
      ],
    });
    render(<DataManager />);
    await waitFor(() => expect(screen.getAllByText('Images').length).toBeGreaterThan(0));

    expandRow('Images');
    await screen.findByRole('button', { name: 'Delete render-0001.png from Images' });
    expect(screen.queryByRole('button', { name: 'Delete .scratch from Images' })).not.toBeInTheDocument();
  });

  it('keeps the category-wide Purge button for category-scoped and legacy rows', async () => {
    render(<DataManager />);
    await waitFor(() => expect(screen.getAllByText('Screenshots').length).toBeGreaterThan(0));

    expandRow('Screenshots');
    await waitFor(() => expect(screen.getByRole('button', { name: /Purge/ })).toBeInTheDocument());

    // A server that predates purgeScope omits the field — the button must not
    // vanish for every deletable category on an older peer.
    expandRow('Legacy');
    await waitFor(() => expect(screen.getByRole('button', { name: /Purge/ })).toBeInTheDocument());
  });

  it('explains preserved entries in a category purge confirmation', async () => {
    getDataOverview.mockResolvedValue({ ...scopedOverview, categories: [
      { ...scopedOverview.categories[1], purgeConfirmNote: 'Persistent Mind attachments are preserved.' },
    ] });
    render(<DataManager />);
    await screen.findAllByText('Screenshots');

    expandRow('Screenshots');
    fireEvent.click(await screen.findByRole('button', { name: 'Purge' }));
    expect(screen.getByText('Purge removable entries in Screenshots? Persistent Mind attachments are preserved. Deleted files cannot be recovered.')).toBeInTheDocument();
  });
});

describe('DataManager runtime storage and rebuildable caches', () => {
  it('keeps runtime files and unknown entries out of bulk and per-entry cleanup', async () => {
    const label = 'Local Runtimes and Caches';
    getDataOverview.mockResolvedValue({ ...scopedOverview, categories: [
      { key: 'cache', label, path: 'data/cache', archivable: false, deletable: true, purgeScope: 'items', mixed: true, size: 2000, fileCount: 2 },
    ] });
    getDataCategory.mockResolvedValue({ key: 'cache', items: [
      { name: 'runtimes', label: 'Local model runtimes and weights', sourceHref: '/models/llms-runtimes', description: 'Splash: running.', canPurge: false, type: 'directory', size: 1700 },
      { name: 'codex-usage-inventory', label: 'Codex usage scan cache', description: 'Rebuilt from Codex session logs.', canPurge: true, type: 'directory', size: 300 },
    ] });
    purgeDataCategory.mockClear().mockResolvedValue({ category: 'cache', subPath: 'codex-usage-inventory' });
    render(<DataManager />);
    await screen.findAllByText(label);
    expandRow(label);
    const table = await screen.findByRole('table', { name: `${label} contents` });
    expect(within(table).getByRole('link', { name: 'Local model runtimes and weights' })).toHaveAttribute('href', '/models/llms-runtimes');
    expect(within(table).getByText('Splash: running.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Purge' })).not.toBeInTheDocument();
    expect(within(table).queryByRole('button', { name: /Delete runtimes from/ })).not.toBeInTheDocument();
    fireEvent.click(within(table).getByRole('button', { name: /Delete codex-usage-inventory from/ }));
    fireEvent.click(within(table).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(purgeDataCategory).toHaveBeenCalledExactlyOnceWith('cache', { subPath: 'codex-usage-inventory' }));
  });
});

describe('DataManager video file previews', () => {
  it('opens the standard media viewer without navigating away or requiring a history record', async () => {
    // Resolve the lazy module before exercising the interaction.
    await import('../components/media/MediaLightbox.jsx');
    const name = 'music-video-excerpt-example.mp4';
    const path = `/data/videos/${name}`;
    getDataOverview.mockResolvedValue({ ...scopedOverview, categories: [
      { key: 'videos', label: 'Videos', path: 'data/videos', archivable: true, deletable: true, purgeScope: 'items', size: 2000, fileCount: 1 },
    ] });
    getDataCategory.mockResolvedValue({ key: 'videos', items: [
      { name, type: 'file', sourceHref: path, size: 2000 },
    ] });
    render(<DataManager />);
    await screen.findAllByText('Videos');
    const heading = screen.getByRole('heading', { name: 'Data Manager' });
    expandRow('Videos');
    const table = await screen.findByRole('table', { name: 'Videos contents' });
    fireEvent.click(within(table).getByRole('button', { name }));
    const modal = await screen.findByRole('dialog', { name });
    const video = modal.querySelector('video');
    expect(video).toHaveAttribute('src', path);
    expect(video).toHaveAttribute('controls');
    expect(heading).toBeInTheDocument();
    expect(heading.closest('[inert]')).toHaveAttribute('aria-hidden', 'true');
    fireEvent.click(within(modal).getAllByRole('button', { name: 'Close', exact: true })[0]);
    expect(screen.queryByRole('dialog', { name })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Data Manager' })).toBe(heading);
    expect(within(table).getByRole('button', { name })).toBeInTheDocument();
  });
});

// A reproducible-scratch category whose files a running job still needs: the
// server refuses the whole-directory purge, and the row says why instead of
// offering a button that fails on click (#3342).
const BUSY_REASON = '1 LoRA training run(s) queued or running — purging now would delete checkpoints out from under a live trainer.';

const busyOverview = {
  totalSize: 3000,
  dataDir: 'data',
  categories: [
    { key: 'training-runs', path: 'data/training-runs', label: 'LoRA Training Runs', description: 'Training checkpoints', archivable: false, deletable: true, purgeScope: 'category', classified: true, busy: true, busyReason: BUSY_REASON, size: 2000, fileCount: 9 },
    { key: 'screenshots', path: 'data/screenshots', label: 'Screenshots', description: 'Task screenshots and images dropped into shell sessions', archivable: true, deletable: true, purgeScope: 'category', classified: true, busy: false, busyReason: null, size: 1000, fileCount: 5 },
  ],
};

describe('DataManager busy categories (#3342)', () => {
  beforeEach(() => {
    getDataOverview.mockReset().mockResolvedValue(busyOverview);
    getDataCategory.mockReset().mockResolvedValue({ key: 'training-runs', items: [] });
    purgeDataCategory.mockReset();
  });

  it('replaces the Purge button with the server reason while the category is busy', async () => {
    render(<DataManager />);
    await waitFor(() => expect(screen.getAllByText('LoRA Training Runs').length).toBeGreaterThan(0));

    expandRow('LoRA Training Runs');
    await waitFor(() => expect(screen.getByText(BUSY_REASON)).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /Purge/ })).not.toBeInTheDocument();
    expect(purgeDataCategory).not.toHaveBeenCalled();
  });

  it('keeps the Purge button for an idle category in the same list', async () => {
    render(<DataManager />);
    await waitFor(() => expect(screen.getAllByText('Screenshots').length).toBeGreaterThan(0));

    expandRow('Screenshots');
    await waitFor(() => expect(screen.getByRole('button', { name: /Purge/ })).toBeInTheDocument());
  });

  // The detail fetch re-runs the probe on expand, so a job that started after
  // the overview loaded must still take the button away before the click.
  it('prefers the fresher busy state from the category detail', async () => {
    getDataOverview.mockResolvedValue({
      ...busyOverview,
      categories: [{ ...busyOverview.categories[0], busy: false, busyReason: null }],
    });
    getDataCategory.mockResolvedValue({ key: 'training-runs', items: [], busy: true, busyReason: BUSY_REASON });

    render(<DataManager />);
    await waitFor(() => expect(screen.getAllByText('LoRA Training Runs').length).toBeGreaterThan(0));

    expandRow('LoRA Training Runs');
    await waitFor(() => expect(screen.getByText(BUSY_REASON)).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /Purge/ })).not.toBeInTheDocument();
  });

  // Detail fetches land out of order: a slow response for a row the user has
  // already collapsed past must not paint its busy state onto the row now open.
  it('ignores a detail response that a newer expand has superseded', async () => {
    let resolveSlow;
    getDataCategory.mockImplementation((key) => (key === 'training-runs'
      ? new Promise((res) => { resolveSlow = res; })
      : Promise.resolve({ key, items: [], busy: false, busyReason: null })));

    render(<DataManager />);
    await waitFor(() => expect(screen.getAllByText('LoRA Training Runs').length).toBeGreaterThan(0));

    expandRow('LoRA Training Runs');
    expandRow('Screenshots');
    await waitFor(() => expect(screen.getByRole('button', { name: /Purge/ })).toBeInTheDocument());

    // The stale training-runs detail arrives last and must be dropped.
    resolveSlow({ key: 'training-runs', items: [], busy: true, busyReason: BUSY_REASON });
    await waitFor(() => expect(screen.getByRole('button', { name: /Purge/ })).toBeInTheDocument());
    expect(screen.queryByText(BUSY_REASON)).not.toBeInTheDocument();
  });

  // A purge started on one row finishes after the user has moved to another. Its
  // post-action refresh holds a stale `expandedCat` closure and must not repaint
  // the row that is open now.
  it('drops the post-action detail refresh for a row the user has since left', async () => {
    getDataOverview.mockResolvedValue({
      ...busyOverview,
      categories: [{ ...busyOverview.categories[0], busy: false, busyReason: null }, busyOverview.categories[1]],
    });
    getDataCategory.mockImplementation((key) => Promise.resolve(key === 'training-runs'
      ? { key, items: [], busy: true, busyReason: BUSY_REASON }
      : { key, items: [], busy: false, busyReason: null }));
    let resolvePurge;
    purgeDataCategory.mockImplementation(() => new Promise((res) => { resolvePurge = res; }));

    render(<DataManager />);
    await waitFor(() => expect(screen.getAllByText('Screenshots').length).toBeGreaterThan(0));

    expandRow('Screenshots');
    await waitFor(() => expect(screen.getByRole('button', { name: /Purge/ })).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: /Purge/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Purge' }));

    expandRow('LoRA Training Runs');
    await waitFor(() => expect(screen.getByText(BUSY_REASON)).toBeInTheDocument());

    resolvePurge({ category: 'screenshots', subPath: null });
    await waitFor(() => expect(getDataOverview).toHaveBeenCalledTimes(2));
    expect(screen.getByText(BUSY_REASON)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Purge/ })).not.toBeInTheDocument();
  });

  // Older servers omit `busy` entirely — treating anything but an explicit true
  // as busy would strip the button from every category on an older peer.
  it('treats a missing busy flag as idle', async () => {
    getDataOverview.mockResolvedValue({
      ...busyOverview,
      categories: [{ ...busyOverview.categories[0], busy: undefined, busyReason: undefined }],
    });
    render(<DataManager />);
    await waitFor(() => expect(screen.getAllByText('LoRA Training Runs').length).toBeGreaterThan(0));

    expandRow('LoRA Training Runs');
    await waitFor(() => expect(screen.getByRole('button', { name: /Purge/ })).toBeInTheDocument());
  });
});

// `/data` renders in FullWidthMain (App.jsx), so its `<main>` is a bare
// `relative overflow-clip-safe`: this page must supply exactly ONE scroll region
// and all of its own padding. Before #4145 the route was NOT full-width, so the
// page's shell nested inside a padded, scrolling `<main>` — two scrollbars and
// doubled padding. Assert the shape so a revert on either side fails here.
describe('DataManager full-width shell (#4145)', () => {
  beforeEach(() => {
    getDataOverview.mockReset().mockResolvedValue(overview);
    getDataCategory.mockReset().mockResolvedValue({ key: 'mystery-dir', items: [] });
  });

  it('renders a single h-full column whose only scroll container is the body', async () => {
    const { container } = render(<DataManager />);
    await waitFor(() => expect(screen.getByText(UNKNOWN_DESCRIPTION)).toBeInTheDocument());

    const root = container.firstElementChild;
    expect(root.className).toContain('h-full');
    expect(root.className).toContain('flex-col');
    // The root itself never scrolls — it fills `<main>` exactly.
    expect(root.className).not.toMatch(/overflow-(auto|y-auto|scroll)/);

    // Exactly one scrolling region in the page shell (the category list's own
    // inner `max-h-64 overflow-auto` only exists on an expanded row).
    const scrollers = [...root.children].filter((el) => /overflow-auto/.test(el.className));
    expect(scrollers).toHaveLength(1);
    expect(scrollers[0].className).toContain('flex-1');
    expect(scrollers[0].className).toContain('min-h-0');
    // The page owns its padding — Layout's full-width main supplies none.
    expect(scrollers[0].className).toContain('p-4');
  });

  it('keeps the header bar out of the scroll region', async () => {
    const { container } = render(<DataManager />);
    await waitFor(() => expect(screen.getByText(UNKNOWN_DESCRIPTION)).toBeInTheDocument());

    const bar = container.firstElementChild.firstElementChild;
    expect(bar).toContainElement(screen.getByRole('heading', { name: 'Data Manager' }));
    expect(bar.className).toContain('shrink-0');
    expect(bar.className).not.toMatch(/overflow-(auto|y-auto|scroll)/);
  });

  it('renders the full-width shell while the storage measurement is pending', async () => {
    getDataOverview.mockReset().mockReturnValue(new Promise(() => {}));
    const { container } = render(<DataManager />);
    await act(async () => {});

    const root = container.firstElementChild;
    const measuring = screen.getByRole('status', { name: 'Measuring storage' });
    expect(root.className).toContain('h-full');
    const scrollers = [...root.children].filter((el) => /overflow-auto/.test(el.className));
    expect(scrollers).toHaveLength(1);
    expect(scrollers[0].className).toContain('p-4');
    expect(scrollers[0]).toContainElement(measuring);
  });
});

// The category detail panel refetches after the page has already rendered, so
// it used to drop a bare BrailleSpinner into a panel the row had just expanded
// to full height (#4147).
describe('DataManager category detail loading state (#4147)', () => {
  beforeEach(() => {
    getDataOverview.mockReset().mockResolvedValue(overview);
    // Never resolves — hold the expanded category on its detail-loading branch.
    getDataCategory.mockReset().mockReturnValue(new Promise(() => {}));
  });

  it('reserves the item table instead of centering a spinner', async () => {
    render(<DataManager />);
    await waitFor(() => expect(screen.getAllByText('Prompts').length).toBeGreaterThan(0));

    expandRow('Prompts');

    const panel = await screen.findByRole('status', { name: 'Loading Prompts contents' });
    expect(panel).toHaveAttribute('aria-busy', 'true');
    // Five rows × three columns (Name / Size / Files) of reserved blocks.
    expect(panel.querySelectorAll('.animate-pulse')).toHaveLength(15);
    // Matches the loaded scroller's cap so filling in doesn't resize the panel.
    expect(panel.className).toContain('max-h-64');
  });
});

// The disk-usage map and its side panel (disktree-style redesign): a tile
// selects its category, nests that category's entries, and the "worth a look"
// shortlist offers only whole-category reclaim — never an item-scoped category
// whose files are the only copy.
describe('DataManager treemap + selection panel', () => {
  beforeEach(() => {
    getDataOverview.mockReset().mockResolvedValue({
      ...scopedOverview,
      disk: { total: 10 * 1024 ** 3, used: 6 * 1024 ** 3, free: 4 * 1024 ** 3 },
    });
    getDataCategory.mockReset().mockImplementation((key) => Promise.resolve({
      key,
      items: key === 'screenshots' ? [{ name: 'inbox-archive', type: 'directory', size: 900, fileCount: 4 }] : [],
    }));
  });

  it('selects a category from its tile and nests its entries in the map', async () => {
    render(<DataManager />);
    const tile = await screen.findByRole('button', { name: /^Screenshots/, pressed: false });
    fireEvent.click(tile);

    await waitFor(() => expect(screen.getByRole('button', { name: /^Screenshots/, pressed: true })).toBeInTheDocument());
    // Entry name shows in the nested tile and in the expanded row's table.
    await waitFor(() => expect(screen.getAllByText('inbox-archive').length).toBe(2));
    const panel = screen.getByRole('complementary', { name: 'Selection details' });
    expect(panel).toHaveTextContent('data/screenshots');
    expect(panel).toHaveTextContent('Reclaimable');
  });

  // data/ holds settings/state JSON at its root — counted in totalSize but in no
  // category. The map must give those bytes a tile rather than stretch the
  // directories over the whole area.
  it('gives files directly in data/ their own non-selectable tile', async () => {
    getDataOverview.mockResolvedValue({ ...overview, totalSize: 4000, totalFileCount: 20 });
    render(<DataManager />);
    const loose = await screen.findByRole('button', { name: /^Loose files/ });
    expect(loose).toBeDisabled();
    expect(loose).toHaveAttribute('title', expect.stringContaining('Files directly in data/'));
    expect(screen.getByText(/20 files · 2 categories/)).toBeInTheDocument();
  });

  it('shortlists only whole-category reclaim and shows disk headroom', async () => {
    render(<DataManager />);
    const panel = await screen.findByRole('complementary', { name: 'Selection details' });
    await waitFor(() => expect(panel).toHaveTextContent('Worth a look'));

    const shortlist = panel.querySelector('ul');
    expect(shortlist).toHaveTextContent('Screenshots');
    expect(shortlist).toHaveTextContent('Legacy');
    expect(shortlist).not.toHaveTextContent('Images');
    expect(panel).toHaveTextContent('4 GB');
    expect(panel).toHaveTextContent('6 GB used');
    expect(panel).toHaveTextContent('10 GB total');
  });
});

it('shows backup and retired-data actions while the first storage measurement is pending', async () => {
  const cold = Promise.withResolvers();
  getDataOverview.mockReset().mockReturnValue(cold.promise);
  getDataBackups.mockResolvedValueOnce([{ name: 'fixture.tar.gz', size: 10, created: '2026-12-01T00:00:00Z' }]);
  getRetiredFeatureData.mockResolvedValueOnce({ features: [
    { id: 'fixture', label: 'Retired Example', present: true, dirs: [], tables: [] },
  ] });
  render(<DataManager />);

  expect(screen.getByRole('heading', { name: 'Data Manager' })).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Backup Archives' })).toBeInTheDocument();
  expect(screen.getByText('Measuring storage…')).toBeInTheDocument();
  expect(await screen.findByRole('button', { name: /^Delete backup / })).toBeEnabled();
  expect(await screen.findByRole('heading', { name: 'Retired feature data' })).toBeInTheDocument();
  expect(screen.queryByText(UNKNOWN_DESCRIPTION)).not.toBeInTheDocument();

  await act(async () => cold.resolve(overview));
  expect(screen.getByText(UNKNOWN_DESCRIPTION)).toBeInTheDocument();
  expect(screen.queryByText('Measuring storage…')).not.toBeInTheDocument();
});

it('keeps a partial snapshot visible and replaces it on the refresh completion event', async () => {
  const unknown = { ...overview.categories[1], fileCount: null };
  const measuredAt = new Date(Date.now() - 11 * 60_000).toISOString();
  getDataOverview.mockReset().mockResolvedValue({
    ...overview, measuredAt, refreshing: true, totalFileCount: 12, totalFileCountPartial: true,
    categories: [overview.categories[0], unknown],
  });
  render(<DataManager />);
  expect(await screen.findByText(/12 files \(partial\)/)).toBeInTheDocument();
  expect(screen.getByText('Measured 11m ago')).toBeInTheDocument();
  expect(screen.getByText('Measuring storage…')).toBeInTheDocument();
  expect(screen.getByText('File count unknown')).toBeInTheDocument();

  getDataOverview.mockResolvedValue({
    ...overview, measuredAt: new Date().toISOString(), refreshing: false, totalFileCount: 16, totalFileCountPartial: false,
  });
  const handler = socket.on.mock.calls.findLast(([event]) => event === 'data:overview:changed')[1];
  await act(async () => handler({}));
  expect(screen.getByText(/16 files ·/)).toBeInTheDocument();
  expect(screen.queryByText('Measuring storage…')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled();
  expect(getDataOverview).toHaveBeenCalledTimes(2);
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Refresh' })));
  expect(getDataOverview).toHaveBeenLastCalledWith(expect.objectContaining({ refresh: true }));
});

it('shows an unknown count when the storage root could not be enumerated', async () => {
  getDataOverview.mockResolvedValue({ ...overview, totalFileCount: null, categories: [] });
  render(<DataManager />);
  await screen.findByText(/File count unknown/);
  expect(screen.queryByText('0 files')).not.toBeInTheDocument();
});

it('does not let an older cleanup measurement overwrite a newer full refresh', async () => {
  const category = { key: 'cos', path: 'data/cos', label: 'Chief of Staff', description: 'Run history', archivable: true, deletable: false, classified: true, size: 4000, fileCount: 20 };
  getDataOverview.mockResolvedValue({ totalSize: 4000, totalFileCount: 20, categories: [category] });
  let resolveMeasurement;
  getDataCategory.mockImplementation((_key, options) => options?.measure
    ? new Promise(resolve => { resolveMeasurement = resolve; })
    : Promise.resolve({ key: 'cos', items: [] }));
  render(<DataManager />);
  await screen.findAllByText('Chief of Staff');
  expandRow('Chief of Staff');
  fireEvent.click(await screen.findByRole('button', { name: 'Complete recording cleanup' }));
  getDataOverview.mockResolvedValue({ totalSize: 8000, totalFileCount: 25, categories: [{ ...category, size: 8000, fileCount: 25 }] });
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await waitFor(() => expect(screen.getAllByText(formatBytes(8000)).length).toBeGreaterThan(0));
  await act(async () => resolveMeasurement({ key: 'cos', items: [], measurement: { size: 1000, fileCount: 10, disk: null } }));
  expect(screen.getAllByText(formatBytes(8000)).length).toBeGreaterThan(0);
  expect(screen.queryByText('10 files')).not.toBeInTheDocument();
});
it('prevents an older expanded-detail read from replacing measured cleanup contents', async () => {
  const category = { key: 'cos', path: 'data/cos', label: 'Chief of Staff', description: 'Run history', archivable: true, deletable: false, classified: true, size: 4000, fileCount: 20 };
  getDataOverview.mockResolvedValue({ totalSize: 4000, totalFileCount: 20, categories: [category] });
  let resolveDetail;
  getDataCategory.mockImplementation((_key, options) => options?.measure
    ? Promise.resolve({ key: 'cos', items: [{ name: 'fresh-example.txt', type: 'file', size: 1000 }], measurement: { size: 1000, fileCount: 1, disk: null } })
    : new Promise(resolve => { resolveDetail = resolve; }));
  render(<DataManager />);
  await screen.findAllByText('Chief of Staff');
  expandRow('Chief of Staff');
  fireEvent.click(await screen.findByRole('button', { name: 'Complete recording cleanup' }));
  await screen.findAllByText('fresh-example.txt');
  await act(async () => resolveDetail({ key: 'cos', items: [{ name: 'stale-example.txt', type: 'file', size: 4000 }] }));
  expect(screen.queryByText('stale-example.txt')).not.toBeInTheDocument();
  expect(screen.getAllByText('fresh-example.txt')).toHaveLength(2);
});

describe('DataManager backup deletion (#8922)', () => {
  const mockBackups = [
    { name: 'backup-2025-01-01.tar.gz', size: 5000, created: '2025-01-01T10:00:00Z' },
    { name: 'backup-2025-01-02.tar.gz', size: 6000, created: '2025-01-02T10:00:00Z' },
  ];

  let getDataBackups;
  let deleteDataBackup;

  beforeEach(async () => {
    const api = await import('../services/apiSystem.js');
    getDataBackups = api.getDataBackups;
    deleteDataBackup = api.deleteDataBackup;
    getDataOverview.mockReset().mockResolvedValue(overview);
    getDataCategory.mockReset().mockResolvedValue({ key: 'mystery-dir', items: [] });
    getDataBackups.mockReset();
    deleteDataBackup.mockReset();
  });

  it('keeps a backup row visible when deleteDataBackup is rejected, then allows a retry', async () => {
    deleteDataBackup.mockRejectedValueOnce(new Error('Network error')).mockResolvedValueOnce({ deleted: 'backup-2025-01-01.tar.gz' });
    getDataBackups.mockResolvedValue(mockBackups);

    render(<DataManager />);
    await waitFor(() => expect(screen.getByText('backup-2025-01-01.tar.gz')).toBeInTheDocument());

    const deleteButton = screen.getByRole('button', { name: 'Delete backup backup-2025-01-01.tar.gz' });
    expect(screen.getByRole('button', { name: 'Delete backup backup-2025-01-02.tar.gz' })).toBeInTheDocument();
    fireEvent.click(deleteButton);

    const confirmButton = await screen.findByRole('button', { name: 'Delete' });
    await act(async () => {
      fireEvent.click(confirmButton);
    });

    // The row should still be visible after the failed deletion
    await waitFor(() => expect(screen.getByText('backup-2025-01-01.tar.gz')).toBeInTheDocument());
    // The second backup should also remain
    expect(screen.getByText('backup-2025-01-02.tar.gz')).toBeInTheDocument();

    // Retrying the same row succeeds and removes it.
    fireEvent.click(screen.getAllByRole('button', { name: /^Delete backup / })[0]);
    const retryConfirm = await screen.findByRole('button', { name: 'Delete' });
    await act(async () => {
      fireEvent.click(retryConfirm);
    });
    await waitFor(() => expect(screen.queryByText('backup-2025-01-01.tar.gz')).not.toBeInTheDocument());
    expect(deleteDataBackup).toHaveBeenCalledTimes(2);
  });

  it('removes a backup row only after deleteDataBackup succeeds', async () => {
    deleteDataBackup.mockResolvedValue({ success: true });
    getDataBackups.mockResolvedValue(mockBackups);

    render(<DataManager />);
    await waitFor(() => expect(screen.getByText('backup-2025-01-01.tar.gz')).toBeInTheDocument());
    expect(screen.getByText('backup-2025-01-02.tar.gz')).toBeInTheDocument();

    const deleteButtons = screen.getAllByRole('button', { name: /^Delete backup / });
    fireEvent.click(deleteButtons[0]);

    const confirmButton = await screen.findByRole('button', { name: 'Delete' });
    await act(async () => {
      fireEvent.click(confirmButton);
    });

    // The deleted backup should be gone
    await waitFor(() => expect(screen.queryByText('backup-2025-01-01.tar.gz')).not.toBeInTheDocument());
    // The other backup should still be visible
    expect(screen.getByText('backup-2025-01-02.tar.gz')).toBeInTheDocument();
  });
});

describe('DataManager training-run sources and individual cleanup', () => {
  const runItem = { name: 'example-run', label: 'Example portrait study', sourceHref: '/models/training/example-dataset', description: 'example-model · completed', type: 'directory', size: 1200, fileCount: 3 };
  beforeEach(() => {
    getDataOverview.mockReset().mockResolvedValue({ ...busyOverview, categories: [{ ...busyOverview.categories[0], busy: false }] });
    getDataCategory.mockReset().mockResolvedValue({ key: 'training-runs', busy: false, items: [runItem, { name: 'another-run', type: 'directory', size: 800, fileCount: 2 }] });
    purgeDataCategory.mockReset().mockResolvedValue({ category: 'training-runs', subPath: 'example-run' });
  });

  it('links the named source and deletes only the selected run after confirmation', async () => {
    render(<DataManager />);
    await screen.findAllByText('LoRA Training Runs');
    expandRow('LoRA Training Runs');
    expect(await screen.findByRole('link', { name: 'Example portrait study' })).toHaveAttribute('href', '/models/training/example-dataset');
    expect(screen.getByRole('link', { name: 'Open source: Example portrait study' })).toHaveAttribute('href', '/models/training/example-dataset');
    fireEvent.click(screen.getByRole('button', { name: 'Delete example-run from LoRA Training Runs' }));
    expect(purgeDataCategory).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.queryByRole('link', { name: 'Example portrait study' })).not.toBeInTheDocument());
    expect(purgeDataCategory).toHaveBeenCalledWith('training-runs', { subPath: 'example-run' });
    expect(screen.getByRole('button', { name: 'Delete another-run from LoRA Training Runs' })).toBeInTheDocument();
    expect(getDataCategory).toHaveBeenCalledTimes(1);
  });

  it('retains the row on failure and disables individual deletion while busy', async () => {
    purgeDataCategory.mockRejectedValue(new Error('busy'));
    render(<DataManager />);
    await screen.findAllByText('LoRA Training Runs');
    expandRow('LoRA Training Runs');
    fireEvent.click(await screen.findByRole('button', { name: 'Delete example-run from LoRA Training Runs' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Delete example-run from LoRA Training Runs' })).toBeEnabled());
    expect(screen.getByRole('link', { name: 'Example portrait study' })).toBeInTheDocument();
    getDataCategory.mockResolvedValue({ key: 'training-runs', busy: true, items: [runItem] });
    expandRow('LoRA Training Runs');
    expandRow('LoRA Training Runs');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Delete example-run from LoRA Training Runs' })).toBeDisabled());
  });
});


it('prevents overlapping item cleanup and an already-open bucket purge', async () => {
  getDataOverview.mockResolvedValue({ ...busyOverview, categories: [{ ...busyOverview.categories[1] }] });
  getDataCategory.mockResolvedValue({ key: 'screenshots', items: [{ name: 'example-account', type: 'directory', size: 100 }] });
  purgeDataCategory.mockReset();
  render(<DataManager />);
  await screen.findAllByText('Screenshots');
  expandRow('Screenshots');
  const remove = await screen.findByRole('button', { name: 'Delete example-account from Screenshots' });
  fireEvent.click(screen.getByRole('button', { name: 'Purge' }));
  expect(remove).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  let finish;
  purgeDataCategory.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  fireEvent.click(remove);
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  expect(screen.getByRole('button', { name: 'Purge' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Export backup (keeps originals)' })).toBeDisabled();
  await act(async () => finish({ category: 'screenshots', subPath: 'example-account' }));
});


describe('DataManager independent read failures (#9446)', () => {
  let getDataBackups;
  const archive = { name: 'example-backup.tar.gz', size: 5000, created: '2025-01-01T10:00:00Z' };
  beforeEach(async () => {
    getDataBackups = (await import('../services/apiSystem.js')).getDataBackups;
    getDataBackups.mockReset().mockResolvedValue([archive]);
    getDataOverview.mockReset().mockResolvedValue(overview);
    // An earlier suite leaves this rejecting; its role="alert" would shadow the banner under test.
    getTombstoneSweepStatus.mockReset().mockResolvedValue({ refused: [] });
  });

  it('shows unavailable measurements on initial failure and recovers measured empty snapshots', async () => {
    getDataOverview.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ totalSize: 0, totalFileCount: 0, categories: [] });
    getDataBackups.mockRejectedValueOnce(new Error('offline')).mockResolvedValue([]);
    render(<DataManager />);
    await screen.findByRole('button', { name: 'Retry storage overview' });
    expect(screen.getByRole('button', { name: 'Retry backups' })).toBeInTheDocument();
    expect(screen.getByText(/Backups unavailable/)).toBeInTheDocument();
    expect(screen.queryByText(/0 files|0 categories|0 backups|0 B/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry storage overview' }));
    await screen.findByText(/0 files · 0 categories/);
    expect(screen.getByRole('button', { name: 'Retry backups' })).toBeInTheDocument();
    expect(getDataBackups).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Retry backups' }));
    await screen.findByText(/0 backups/);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(getDataOverview).toHaveBeenCalledWith({ silent: true, signal: expect.any(AbortSignal) });
    expect(getDataBackups).toHaveBeenCalledWith({ silent: true });
  });

  it.each(['overview', 'backups'])('keeps the healthy resource usable when initial %s fails', async resource => {
    (resource === 'overview' ? getDataOverview : getDataBackups).mockRejectedValue(new Error('offline'));
    render(<DataManager />);
    await screen.findByRole('alert');
    if (resource === 'overview') {
      expect(screen.getByText(archive.name)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /^Delete backup / })).toBeEnabled();
      expect(screen.queryByText(UNKNOWN_DESCRIPTION)).not.toBeInTheDocument();
    } else {
      expect(screen.getByText(UNKNOWN_DESCRIPTION)).toBeInTheDocument();
      expect(screen.queryByText(archive.name)).not.toBeInTheDocument();
      expect(screen.getByText(/Backup count unavailable/)).toBeInTheDocument();
    }
  });

  it.each(['overview', 'backups'])('preserves the last successful %s snapshot on failed refresh and retries only it', async resource => {
    render(<DataManager />);
    await screen.findByText(archive.name);
    const failed = resource === 'overview' ? getDataOverview : getDataBackups;
    const healthy = resource === 'overview' ? getDataBackups : getDataOverview;
    failed.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    const banner = await screen.findByRole('alert');
    expect(banner).toHaveTextContent('Showing last successful snapshot; values may be stale.');
    expect(screen.getByText(archive.name)).toBeInTheDocument();
    expect(screen.getByText(UNKNOWN_DESCRIPTION)).toBeInTheDocument();
    expect(screen.getAllByText(formatBytes(3000)).length).toBeGreaterThan(0);
    const healthyCalls = healthy.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: resource === 'overview' ? 'Retry storage overview' : 'Retry backups' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(healthy).toHaveBeenCalledTimes(healthyCalls);
  });
});

describe('DataManager archive action disclosure (#10728)', () => {
  const cats = [
    { key: 'health', path: 'data/health', label: 'Apple Health', description: 'Health days', archivable: true, deletable: false, classified: true, size: 100, fileCount: 2 },
    { key: 'reports', path: 'data/reports', label: 'Reports', description: 'Reports', archivable: true, deletable: false, classified: true, size: 100, fileCount: 2 },
  ];

  beforeEach(() => {
    getDataOverview.mockReset().mockResolvedValue({ totalSize: 200, dataDir: 'data', categories: cats });
    getDataCategory.mockReset().mockResolvedValue({ key: 'health', items: [] });
  });

  it('tells Apple Health users older days leave active history, but generic backups keep originals', async () => {
    render(<DataManager />);
    await waitFor(() => expect(screen.getAllByText('Apple Health').length).toBeGreaterThan(0));

    expandRow('Apple Health');
    expect(await screen.findByRole('button', { name: 'Archive days older than 365 days' })).toBeInTheDocument();
    expect(screen.getByText(/removes them from active health history/)).toBeInTheDocument();

    expandRow('Reports');
    expect(await screen.findByRole('button', { name: 'Export backup (keeps originals)' })).toBeInTheDocument();
  });
});

describe('DataManager accessibility semantics (#17715)', () => {
  let getDataBackups;
  const backups = [{ name: 'backup-2025-01-01.tar.gz', size: 5000, created: '2025-01-01T10:00:00Z' }];

  beforeEach(async () => {
    getDataBackups = (await import('../services/apiSystem.js')).getDataBackups;
    getDataOverview.mockReset().mockResolvedValue(overview);
    getDataBackups.mockReset().mockResolvedValue(backups);
    getTombstoneSweepStatus.mockReset().mockResolvedValue({ refused: [] });
  });

  it('keeps rowgroup -> row -> cell ownership and exposes disclosure state', async () => {
    getDataCategory.mockReset().mockResolvedValue({ key: 'mystery-dir', items: [{ name: 'a.txt', type: 'file', size: 10 }] });
    render(<DataManager />);
    await waitFor(() => expect(screen.getAllByText('mystery-dir').length).toBeGreaterThan(0));
    const toggle = document.querySelector('button[aria-controls="data-category-panel-mystery-dir"]');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(document.getElementById(toggle.getAttribute('aria-controls'))).toBeInTheDocument();

    const cell = await screen.findByRole('cell', { name: /a\.txt/ });
    const row = cell.parentElement.closest('[role="row"]');
    expect(cell.parentElement.getAttribute('role')).toBe('none');
    const wrappers = [];
    for (let el = row.parentElement; el && el.getAttribute('role') !== 'rowgroup'; el = el.parentElement) wrappers.push(el);
    expect(wrappers).toEqual([]);
    expect(row.parentElement.getAttribute('role')).toBe('rowgroup');
  });

  it('scopes backup headers and labels the actions column', async () => {
    render(<DataManager />);
    await waitFor(() => expect(screen.getByText('backup-2025-01-01.tar.gz')).toBeInTheDocument());
    const headers = screen.getAllByRole('columnheader');
    expect(headers).toHaveLength(4);
    headers.forEach(th => expect(th).toHaveAttribute('scope', 'col'));
    expect(headers[3]).toHaveTextContent('Actions');
  });

  it('announces a peer sync status failure', async () => {
    getDataCategory.mockReset().mockResolvedValue({ key: 'x', items: [] });
    getTombstoneSweepStatus.mockRejectedValue(new Error('503'));
    render(<DataManager />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not read peer sync status/);
  });

  it.each([[true, 'instant'], [false, 'smooth']])('scrolls with reduced motion=%s using %s', async (reduced, behavior) => {
    getDataCategory.mockReset().mockResolvedValue({ key: 'prompts', items: [] });
    const original = window.matchMedia;
    window.matchMedia = vi.fn().mockReturnValue({ matches: reduced, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    const originalScroll = Element.prototype.scrollIntoView;
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    try {
      render(<DataManager />);
      const tile = await screen.findByRole('button', { name: /^Prompts/, pressed: false });
      fireEvent.click(tile);
      fireEvent.click(await screen.findByRole('button', { name: 'Show actions and contents' }));
      expect(scroll).toHaveBeenCalledWith({ behavior, block: 'start' });
    } finally {
      window.matchMedia = original;
      Element.prototype.scrollIntoView = originalScroll;
    }
  });
});
