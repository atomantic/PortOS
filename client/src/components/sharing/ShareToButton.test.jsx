import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render as renderView, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import userEvent from '@testing-library/user-event';

const render = (ui) => renderView(ui, { wrapper: MemoryRouter });

vi.mock('../../services/apiSharing.js', () => ({
  listShareBuckets: vi.fn(),
  exportToShareBucket: vi.fn(),
  listShareSubscriptions: vi.fn(),
  subscribeToShareBucket: vi.fn(),
  unsubscribeFromShareBucket: vi.fn(),
}));
vi.mock('../ui/Toast');

import {
  listShareBuckets,
  listShareSubscriptions,
  subscribeToShareBucket,
  exportToShareBucket,
} from '../../services/apiSharing.js';
import Drawer from '../Drawer';
import ShareToButton from './ShareToButton';

const BUCKET_A = { id: 'bkt-a', name: 'Bucket A', mode: 'auto-merge', path: '/exports/a' };
const BUCKET_B = { id: 'bkt-b', name: 'Bucket B', mode: 'inbox', path: '/exports/b' };

beforeEach(() => {
  vi.clearAllMocks();
  listShareBuckets.mockResolvedValue({ buckets: [BUCKET_A, BUCKET_B] });
  listShareSubscriptions.mockResolvedValue({ subscriptions: [] });
});

describe('ShareToButton', () => {
  it('is disabled when nothing is selected to share (no ids)', () => {
    render(<ShareToButton kind="series" />);
    expect(screen.getByRole('button', { name: /Share/i })).toBeDisabled();
  });

  it('opens the bucket list when clicked', async () => {
    const user = userEvent.setup();
    render(<ShareToButton kind="series" ids={['s1']} />);
    await user.click(screen.getByRole('button', { name: /Share/i }));
    await waitFor(() => expect(listShareBuckets).toHaveBeenCalled());
    expect(await screen.findByText('Bucket A')).toBeTruthy();
    expect(screen.getByText('Bucket B')).toBeTruthy();
  });

  it('exposes aria-expanded=false when closed and aria-expanded=true when open', async () => {
    const user = userEvent.setup();
    render(<ShareToButton kind="series" ids={['s1']} />);
    const trigger = screen.getByRole('button', { name: /Share/i });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveAttribute('aria-haspopup', 'dialog');
    await user.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await user.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  it('closes the popover and returns focus to the trigger when Escape is pressed', async () => {
    const user = userEvent.setup();
    render(<ShareToButton kind="series" ids={['s1']} />);
    const trigger = screen.getByRole('button', { name: /Share/i });
    await user.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await user.keyboard('{Escape}');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    // Focus returns to the trigger after Escape.
    expect(document.activeElement).toBe(trigger);
  });

  it('traps Tab in the sharing dialog and closes it before the drawer on Escape', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<Drawer open title="Series settings" onClose={onClose}>
      <ShareToButton kind="series" ids={['s1']} />
    </Drawer>);
    const trigger = screen.getByRole('button', { name: /Share/i });
    await user.click(trigger);
    const dialog = await screen.findByRole('dialog', { name: 'Subscribe to bucket' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).not.toHaveAttribute('inert');
    const rowA = await screen.findByRole('button', { name: /Bucket A/i });
    const rowB = screen.getByRole('button', { name: /Bucket B/i });
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    rowB.focus();
    await user.tab();
    expect(document.activeElement).toBe(rowA);
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(rowB);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Subscribe to bucket' })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('labels the dialog "Share to bucket" for one-shot media and restores focus after sharing', async () => {
    exportToShareBucket.mockResolvedValue({ exports: [{ recordCount: 1, assetCount: 1 }] });
    const user = userEvent.setup();
    render(<ShareToButton kind="media" items={[{ kind: 'image', ref: 'a.png' }]} compact label="Share" />);
    const trigger = screen.getByRole('button', { name: 'Share' });
    await user.click(trigger);
    await screen.findByRole('dialog', { name: 'Share to bucket' });
    const row = await screen.findByRole('button', { name: /Bucket A/i });
    expect(row).not.toHaveAttribute('aria-pressed');
    await user.click(row);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });

  it('exposes subscribed state through aria-pressed on bucket rows', async () => {
    listShareSubscriptions.mockResolvedValue({ subscriptions: [{ id: 'sub-1', bucketId: 'bkt-a' }] });
    subscribeToShareBucket.mockResolvedValue({ subscription: { id: 'sub-2', bucketId: 'bkt-b' } });
    const user = userEvent.setup();
    render(<ShareToButton kind="series" ids={['s1']} />);
    await user.click(screen.getByRole('button', { name: /Share/i }));
    const rowA = await screen.findByRole('button', { name: /Bucket A/i });
    const rowB = screen.getByRole('button', { name: /Bucket B/i });
    expect(rowA).toHaveAttribute('aria-pressed', 'true');
    expect(rowB).toHaveAttribute('aria-pressed', 'false');
    await user.click(rowB);
    await waitFor(() => expect(screen.getByRole('button', { name: /Bucket B/i })).toHaveAttribute('aria-pressed', 'true'));
  });

  it('subscribes a series record to a bucket on click', async () => {
    subscribeToShareBucket.mockResolvedValue({
      subscription: { id: 'sub-s1-bkt-a', bucketId: 'bkt-a' },
    });
    const user = userEvent.setup();
    render(<ShareToButton kind="series" ids={['s1']} />);
    await user.click(screen.getByRole('button', { name: /Share/i }));
    await screen.findByText('Bucket A');
    await user.click(screen.getByText('Bucket A'));
    await waitFor(() => expect(subscribeToShareBucket).toHaveBeenCalledWith(
      { bucketId: 'bkt-a', recordKind: 'series', recordId: 's1' },
      { silent: true },
    ));
  });

  it('shares a media item one-shot on click', async () => {
    exportToShareBucket.mockResolvedValue({
      exports: [{ recordCount: 3, assetCount: 1 }],
    });
    const user = userEvent.setup();
    const items = [{ kind: 'media', ref: 'm1' }];
    render(<ShareToButton kind="media" items={items} />);
    await user.click(screen.getByRole('button', { name: /Share/i }));
    await screen.findByText('Bucket A');
    await user.click(screen.getByText('Bucket A'));
    await waitFor(() => expect(exportToShareBucket).toHaveBeenCalledWith(
      'bkt-a',
      { kind: 'media', items },
      { silent: true },
    ));
  });

  it('shows an error row with Retry when the bucket read fails, not "No buckets yet"', async () => {
    const user = userEvent.setup();
    listShareBuckets.mockRejectedValueOnce(new Error('buckets 500'));
    render(<ShareToButton kind="series" ids={['s1']} />);
    await user.click(screen.getByRole('button', { name: /Share/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load buckets — buckets 500');
    expect(screen.queryByText(/No buckets yet/)).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Bucket A')).toBeTruthy();
  });

  it('does not render unchecked rows when the subscription read fails', async () => {
    const user = userEvent.setup();
    listShareSubscriptions.mockRejectedValueOnce(new Error('subs 500'));
    render(<ShareToButton kind="series" ids={['s1']} />);
    await user.click(screen.getByRole('button', { name: /Share/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load subscriptions — subs 500');
    expect(screen.queryByText('Bucket A')).toBeNull();
  });
});
