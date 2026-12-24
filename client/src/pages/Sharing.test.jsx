import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, act, fireEvent, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from '../lib/router/index.js';

// Sharing.jsx pulls in socket.io-client at module scope (auto-connects).
// Stub it so the test runner doesn't try to open a network socket.
vi.mock('../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn() } }));
vi.mock('../services/apiSharing.js', () => ({
  listShareBuckets: vi.fn(),
  getShareBucket: vi.fn(),
  retryShareBucketWatch: vi.fn(),
  createShareBucket: vi.fn(),
  updateShareBucket: vi.fn(),
  deleteShareBucket: vi.fn(),
  listShareInbox: vi.fn(),
  promoteShareInboxItem: vi.fn(),
  dismissShareInboxItem: vi.fn(),
  listShareActivity: vi.fn(),
  checkShareBucketLocations: vi.fn(),
  replaceShareBucketLocations: vi.fn(),
}));
vi.mock('../services/apiSystem.js', () => ({
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
  recheckFolderAccessHealth: vi.fn(),
}));
vi.mock('../services/apiSyncReview.js', () => ({
  listUniverseDuplicates: vi.fn(),
  listSeriesDuplicates: vi.fn(),
  listConflicts: vi.fn(),
}));

import Sharing, { SECTIONS, isLiveSubscription, Inboxlist } from './Sharing';
import { expectPageNavTabs } from '../test/pageNavTabAssertions.js';
import { expectNoDanglingAriaRefs } from '../test/ariaRefAssertions.js';
import { checkShareBucketLocations, deleteShareBucket, getShareBucket, listShareBuckets, listShareInbox, listShareActivity, replaceShareBucketLocations, retryShareBucketWatch } from '../services/apiSharing.js';
import socket from '../services/socket';
import { getSettings } from '../services/apiSystem.js';
import { listUniverseDuplicates, listSeriesDuplicates, listConflicts } from '../services/apiSyncReview.js';

const NOW = Date.parse('2026-05-18T12:00:00Z');

describe('isLiveSubscription', () => {
  it('returns true for a subscription row received within the live window', () => {
    const item = {
      subscription: { recordKind: 'universe', recordId: 'u-1' },
      receivedAt: '2026-05-18T11:57:00Z', // 3 min ago
    };
    expect(isLiveSubscription(item, NOW)).toBe(true);
  });

  it('returns false for a subscription row received outside the live window', () => {
    const item = {
      subscription: { recordKind: 'universe', recordId: 'u-1' },
      receivedAt: '2026-05-18T11:50:00Z', // 10 min ago
    };
    expect(isLiveSubscription(item, NOW)).toBe(false);
  });

  it('returns false for a one-shot share (no subscription field) even if recent', () => {
    const item = { subscription: null, receivedAt: '2026-05-18T11:59:30Z' };
    expect(isLiveSubscription(item, NOW)).toBe(false);
  });

  it('returns false when receivedAt is missing or unparseable', () => {
    const subscription = { recordKind: 'universe', recordId: 'u-1' };
    expect(isLiveSubscription({ subscription }, NOW)).toBe(false);
    expect(isLiveSubscription({ subscription, receivedAt: '' }, NOW)).toBe(false);
    expect(isLiveSubscription({ subscription, receivedAt: 'not-a-date' }, NOW)).toBe(false);
  });

  it('returns false for null / non-object inputs without throwing', () => {
    expect(isLiveSubscription(null, NOW)).toBe(false);
    expect(isLiveSubscription(undefined, NOW)).toBe(false);
  });
});

// The per-bucket detail sub-tab (Inbox | Activity | Settings) is derived from the
// `?tab=` URL search param — not component-local state — so it's deep-linkable
// and stays in sync with browser back/forward.
describe('Sharing bucket detail tab (URL-derived)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listShareBuckets.mockResolvedValue({
      buckets: [{ id: 'b1', name: 'Bucket One', path: '/tmp/b1', mode: 'inbox' }],
      localSchemaVersion: 1,
    });
    getSettings.mockResolvedValue({});
    listShareInbox.mockResolvedValue({ items: [] });
    listShareActivity.mockResolvedValue({ manifests: [] });
  });

  // Routes mirror App.jsx so `useParams()` resolves section + bucketId.
  const routes = [
    { path: '/sharing', element: <Sharing /> },
    { path: '/sharing/:section', element: <Sharing /> },
    { path: '/sharing/:section/:bucketId', element: <Sharing /> },
  ];
  const renderAt = (entries, initialIndex = entries.length - 1) => {
    const router = createMemoryRouter(routes, { initialEntries: entries, initialIndex });
    render(<RouterProvider router={router} />);
    return router;
  };

  it('names shared files that still say where they were taken, and replaces them on request', async () => {
    checkShareBucketLocations.mockResolvedValue({ checked: 3, located: ['walk.mov', 'beach.jpg'], kept: [], unchecked: [] });
    replaceShareBucketLocations.mockResolvedValue({ checked: 3, replaced: ['walk.mov'], located: [], kept: ['beach.jpg'], unchecked: [] });
    renderAt(['/sharing/buckets/b1?tab=settings']);
    const check = await screen.findByRole('button', { name: 'Check for filming locations' });
    expect(checkShareBucketLocations).not.toHaveBeenCalled();
    fireEvent.click(check);
    expect(await screen.findByText('2 files can still name the place:')).toBeInTheDocument();
    expect(screen.getByText('walk.mov')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Replace with clean copies' }));
    expect(await screen.findByText(/^Replaced 1 file with a clean copy/)).toBeInTheDocument();
    expect(screen.getByText(/another PortOS computer uses the same file/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Replace with clean copies' })).not.toBeInTheDocument();
    checkShareBucketLocations.mockRejectedValue(new Error('Bucket path does not exist or is unreadable: /tmp/b1'));
    fireEvent.click(check);
    expect(await screen.findByText(/does not exist or is unreadable/)).toBeInTheDocument();
    expect(screen.queryByText(/^Replaced/)).not.toBeInTheDocument();
  });

  const failedWatch = {
    status: 'failed', code: 'UNREADABLE_JSON_FILE',
    failedAt: '2026-12-01T00:00:00.000Z', nextRetryAt: '2026-12-01T00:01:00.000Z',
  };
  const attachedWatch = { status: 'attached', code: null, failedAt: null, nextRetryAt: null };
  const showFailedBucket = (watch = failedWatch) => {
    listShareBuckets.mockResolvedValue({
      buckets: [{ id: 'b1', name: 'Bucket One', path: '/tmp/b1', mode: 'inbox', watch }],
    });
    renderAt(['/sharing/buckets/b1']);
  };

  it('marks a failed bucket, retries it immediately and clears the warning on the watcher event', async () => {
    retryShareBucketWatch.mockResolvedValue({ watch: failedWatch });
    showFailedBucket();

    expect(await screen.findByText(/This bucket is not being watched/)).toHaveTextContent('PortOS could not read the bucket metadata');
    expect(screen.getByText(/Next retry/)).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Watcher failed' })).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry now' })); });
    expect(retryShareBucketWatch).toHaveBeenCalledExactlyOnceWith('b1', { silent: true });

    const [, onWatchChanged] = socket.on.mock.calls.find(([name]) => name === 'sharing:watcher:changed');
    act(() => onWatchChanged({ bucketId: 'b1', watch: attachedWatch }));
    expect(screen.queryByText(/This bucket is not being watched/)).not.toBeInTheDocument();
    expect(screen.queryByRole('img', { name: 'Watcher failed' })).not.toBeInTheDocument();
    expect(listShareBuckets).toHaveBeenCalledTimes(1);
  });

  it('applies a successful manual retry response and presents the macOS remediation steps', async () => {
    getShareBucket.mockResolvedValueOnce({
      fullDiskAccess: { launchedBy: 'launchd', paths: ['/example/node'], settingsUrl: 'x-apple.systempreferences:example' },
    });
    retryShareBucketWatch.mockResolvedValue({ watch: attachedWatch });
    showFailedBucket({ ...failedWatch, code: 'MACOS_ACCESS_DENIED' });

    expect(await screen.findByText(/macOS denied access to the bucket/)).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: 'Open Full Disk Access settings' })).toBeInTheDocument();
    expect(screen.getByText('/example/node')).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry now' })); });
    expect(screen.queryByText(/This bucket is not being watched/)).not.toBeInTheDocument();
  });

  it('opens the exact failed registration from an action link and confirms removal without touching its duplicate', async () => {
    listShareBuckets.mockResolvedValue({
      buckets: [
        { id: 'b1', name: 'Example', path: '/tmp/b1', mode: 'inbox', watch: attachedWatch },
        { id: 'b2', name: 'Example', path: '/tmp/b2', mode: 'inbox', watch: failedWatch },
      ],
    });
    deleteShareBucket.mockResolvedValueOnce({ success: true });
    renderAt(['/sharing/buckets/b2?tab=settings']);

    expect(await screen.findByRole('button', { name: 'Retry now' })).toBeInTheDocument();
    expect(within(screen.getByRole('tabpanel', { name: 'Settings' })).getByText('/tmp/b2')).toBeInTheDocument();
    expect(screen.getByText(/Files inside the folder are not deleted/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove bucket' }));
    expect(deleteShareBucket).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Remove', exact: true })); });
    expect(deleteShareBucket).toHaveBeenCalledExactlyOnceWith('b2', { silent: true });
  });

  it('renders the tab named by the URL param on a direct link', async () => {
    renderAt(['/sharing/buckets/b1?tab=activity']);
    await waitFor(() => expect(screen.getByText('Bucket One')).toBeInTheDocument());
    // Activity tab content — not the Inbox empty-state.
    expect(screen.getByText('No share activity yet.')).toBeInTheDocument();
    expect(screen.queryByText('No pending imports.')).not.toBeInTheDocument();
  });

  it('falls back to the Inbox tab for a stale/invalid param', async () => {
    renderAt(['/sharing/buckets/b1?tab=bogus']);
    await waitFor(() => expect(screen.getByText('Bucket One')).toBeInTheDocument());
    expect(screen.getByText('No pending imports.')).toBeInTheDocument();
    expect(screen.queryByText('No share activity yet.')).not.toBeInTheDocument();
  });

  it('follows browser back/forward between tabs', async () => {
    const router = renderAt([
      '/sharing/buckets/b1?tab=inbox',
      '/sharing/buckets/b1?tab=settings',
    ], 1);
    // Start on Settings (last history entry).
    await waitFor(() => expect(screen.getByText('Import mode')).toBeInTheDocument());

    // Back → Inbox tab.
    await act(async () => { await router.navigate(-1); });
    await waitFor(() => expect(screen.getByText('No pending imports.')).toBeInTheDocument());
    expect(screen.queryByText('Import mode')).not.toBeInTheDocument();

    // Forward → Settings tab again.
    await act(async () => { await router.navigate(1); });
    await waitFor(() => expect(screen.getByText('Import mode')).toBeInTheDocument());
  });
});

describe('Sharing list and settings reads', () => {
  const routes = [
    { path: '/sharing', element: <Sharing /> },
    { path: '/sharing/:section', element: <Sharing /> },
    { path: '/sharing/:section/:bucketId', element: <Sharing /> },
  ];
  const renderAt = (path) => render(<RouterProvider router={createMemoryRouter(routes, { initialEntries: [path] })} />);

  beforeEach(() => {
    vi.clearAllMocks();
    getSettings.mockResolvedValue({ sharingDisplayName: 'Alice', sharingBio: '' });
    listShareInbox.mockResolvedValue({ items: [] });
    listShareActivity.mockResolvedValue({ manifests: [] });
  });

  it('shows an error row with Retry when the bucket read fails, not "No buckets yet"', async () => {
    listShareBuckets.mockRejectedValueOnce(new Error('buckets 500'));
    renderAt('/sharing');

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load buckets — buckets 500');
    expect(screen.queryByText(/No buckets yet/)).not.toBeInTheDocument();

    listShareBuckets.mockResolvedValue({ buckets: [{ id: 'b1', name: 'Bucket One', path: '/tmp/b1', mode: 'inbox' }] });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect((await screen.findAllByText('Bucket One')).length).toBeGreaterThan(0);
  });

  it('shows an error row with Retry when the inbox read fails, not "No pending imports."', async () => {
    listShareBuckets.mockResolvedValue({ buckets: [{ id: 'b1', name: 'Bucket One', path: '/tmp/b1', mode: 'inbox' }] });
    listShareInbox.mockRejectedValueOnce(new Error('inbox 500'));
    renderAt('/sharing/buckets/b1?tab=inbox');

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the inbox — inbox 500');
    expect(screen.queryByText('No pending imports.')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('No pending imports.')).toBeInTheDocument();
  });

  it('shows an error row with Retry when the activity read fails, not "No share activity yet."', async () => {
    listShareBuckets.mockResolvedValue({ buckets: [{ id: 'b1', name: 'Bucket One', path: '/tmp/b1', mode: 'inbox' }] });
    listShareActivity.mockRejectedValueOnce(new Error('activity 500'));
    renderAt('/sharing/buckets/b1?tab=activity');

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load share activity — activity 500');
    expect(screen.queryByText('No share activity yet.')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('No share activity yet.')).toBeInTheDocument();
  });

  it('locks the display-name editor when the settings read fails so a save cannot replace stored values', async () => {
    listShareBuckets.mockResolvedValue({ buckets: [] });
    getSettings.mockRejectedValueOnce(new Error('settings 500'));
    renderAt('/sharing');

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load your display name — settings 500');
    const nameInput = screen.getByLabelText('Display name');
    expect(nameInput).toBeDisabled();
    expect(screen.getByRole('button', { name: /Save/ })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(nameInput).toHaveValue('Alice'));
    expect(nameInput).not.toBeDisabled();
  });
});

// Sharing derives its top section strip from the nav manifest's
// `tabGroup: 'sharing'` (#6383) — this pins the id/label/order the page means to
// render, and that every manifest section has a presentation entry (icon) in
// Sharing.jsx, which would otherwise only surface as a thrown import-time error.
// The page-local "Buckets" label comes from the manifest's `tabLabel`; ⌘K and
// voice still show the page-level "Sharing" for the same `/sharing` route.
describe('Sharing SECTIONS ↔ nav manifest', () => {
  it('renders the sharing tabGroup in page order with a presentation entry each', () => {
    expectPageNavTabs(SECTIONS, [
      'buckets:Buckets', 'duplicates:Duplicates', 'conflicts:Conflicts',
    ]);
  });
});

// #7420: RouteTabsHeader passes no `controlsIdPrefix`, so each section names
// its own panel rather than borrowing an `aria-labelledby` from a tab id that
// doesn't exist. Covers all three sections this page's own tab bar can reach.
describe('Sharing — no dangling aria-controls/aria-labelledby', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listShareBuckets.mockResolvedValue({ buckets: [], localSchemaVersion: 1 });
    getSettings.mockResolvedValue({});
    listShareInbox.mockResolvedValue({ items: [] });
    listShareActivity.mockResolvedValue({ manifests: [] });
    listUniverseDuplicates.mockResolvedValue({ groups: [] });
    listSeriesDuplicates.mockResolvedValue({ groups: [] });
    listConflicts.mockResolvedValue({ conflicts: [] });
  });

  const routes = [{ path: '/sharing/:section', element: <Sharing /> }];
  const renderAt = (entry) => render(
    <RouterProvider router={createMemoryRouter(routes, { initialEntries: [entry] })} />,
  );

  it.each(['buckets', 'duplicates', 'conflicts'])('%s section names every panel it points at', async (section) => {
    const { container } = renderAt(`/sharing/${section}`);
    await waitFor(() => expect(screen.getByRole('tabpanel')).toBeInTheDocument());
    expectNoDanglingAriaRefs(container);
  });
});

describe('Sharing accessibility semantics (#17714)', () => {
  const renderAt = (path) => {
    const routes = [
      { path: '/sharing', element: <Sharing /> },
      { path: '/sharing/:section', element: <Sharing /> },
      { path: '/sharing/:section/:bucketId', element: <Sharing /> },
    ];
    return render(<RouterProvider router={createMemoryRouter(routes, { initialEntries: [path] })} />);
  };

  beforeEach(() => {
    vi.clearAllMocks();
    getSettings.mockResolvedValue({});
    listShareInbox.mockResolvedValue({ items: [] });
    listShareActivity.mockResolvedValue({ manifests: [] });
    listShareBuckets.mockResolvedValue({
      buckets: [
        { id: 'b1', name: 'Bucket One', path: '/tmp/b1', mode: 'inbox', bucketSchemaVersion: 1, localSchemaVersion: 1 },
        { id: 'b2', name: 'Bucket Two', path: '/tmp/b2', mode: 'inbox', bucketSchemaVersion: 9, localSchemaVersion: 1, schemaCompatible: false },
      ],
      localSchemaVersion: 1,
    });
  });

  it('exposes Add bucket disclosure state, a labelled bucket list, and the selected bucket', async () => {
    renderAt('/sharing/buckets/b1?tab=inbox');
    const add = await screen.findByRole('button', { name: 'Add bucket' });
    expect(add).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(add);
    expect(add).toHaveAttribute('aria-expanded', 'true');

    const list = screen.getByRole('complementary', { name: 'Share buckets' });
    const one = within(list).getByRole('button', { name: /Bucket One/ });
    const two = within(list).getByRole('button', { name: /Bucket Two/ });
    expect(one).toHaveAttribute('aria-current', 'true');
    expect(two).not.toHaveAttribute('aria-current');
    expect(two).toHaveTextContent(/incompatible/);
    expect(one).not.toHaveTextContent(/incompatible/);
  });

  it('links the active bucket tab to a real tabpanel with no dangling refs', async () => {
    const { container } = renderAt('/sharing/buckets/b1?tab=activity');
    const panel = await screen.findByRole('tabpanel', { name: 'Activity' });
    expect(panel).toHaveAttribute('id', 'bucket-panel-activity');
    expect(screen.getByRole('tab', { name: /Activity/, selected: true })).toHaveAttribute('aria-controls', 'bucket-panel-activity');
    expectNoDanglingAriaRefs(container);
  });

  it('announces inbox loading as a status', async () => {
    listShareInbox.mockReturnValue(new Promise(() => {}));
    renderAt('/sharing/buckets/b1?tab=inbox');
    expect(await screen.findByRole('status', { name: 'Loading inbox' })).toHaveAttribute('aria-busy', 'true');
  });
});

describe('Inboxlist in auto-merge mode', () => {
  const bucket = { id: 'b1', mode: 'auto-merge' };
  const item = { manifestId: 'm1', source: 'Peer', kind: 'series', receivedAt: '2026-05-18T11:00:00Z' };
  const renderList = (items) => render(
    <Inboxlist bucket={bucket} items={items} state="ready" error={null} onRetry={vi.fn()} onPromote={vi.fn()} onDismiss={vi.fn()} />,
  );

  it('shows only the notice when nothing is queued', () => {
    renderList([]);
    expect(screen.getByText(/applied immediately/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Import/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Dismiss/ })).toBeNull();
  });

  it('keeps the notice and offers Import and Dismiss for stranded rows', () => {
    renderList([item]);
    expect(screen.getByText(/applied immediately/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Import/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Dismiss/ })).toBeTruthy();
  });
});
