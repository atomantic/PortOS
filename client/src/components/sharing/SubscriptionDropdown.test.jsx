import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render as renderView, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../lib/router/index.js';
import { Share2 } from '../icons';

vi.mock('../ui/Toast', () => ({
  default: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

import toast from '../ui/Toast';
import SubscriptionDropdown from './SubscriptionDropdown';

const render = (ui) => renderView(ui, { wrapper: MemoryRouter });

const TARGET_A = { id: 't-a', name: 'Target A', detail: 'alpha' };
const TARGET_B = { id: 't-b', name: 'Target B', detail: 'beta' };

function buildProps(overrides = {}) {
  return {
    label: 'Target',
    Icon: Share2,
    title: 'Manage targets',
    dialogTitle: 'Subscribe to target',
    loadingLabel: 'Loading targets…',
    targetResourceLabel: 'targets',
    emptyMessage: 'No targets yet.',
    emptyLinkTo: '/targets',
    footerText: 'Subscribed targets stay in sync.',
    fetchTargets: vi.fn().mockResolvedValue([TARGET_A, TARGET_B]),
    fetchSubscriptions: vi.fn().mockResolvedValue([]),
    getTargetId: (t) => t.id,
    getSubscriptionTargetId: (s) => s.targetId,
    getRowMeta: (t) => ({ title: t.name, subtitle: t.detail }),
    onSubscribe: vi.fn().mockImplementation((t) => Promise.resolve({ subscription: { id: `sub-${t.id}`, targetId: t.id } })),
    onUnsubscribe: vi.fn().mockResolvedValue({ removed: true }),
    getSubscribeSuccess: (t) => `Subscribed to ${t.name}`,
    getSubscribeError: (t) => `Subscribe to ${t.name} failed`,
    getUnsubscribeSuccess: (t) => `Unsubscribed from ${t.name}`,
    getUnsubscribeError: (t) => `Unsubscribe from ${t.name} failed`,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('SubscriptionDropdown', () => {
  it('applies responsive 44px touch-target classes in both non-compact and compact modes', () => {
    const { rerender } = render(<SubscriptionDropdown {...buildProps({ compact: false })} />);
    const trigger = screen.getByRole('button', { name: 'Target' });
    expect(trigger).toHaveClass(
      'min-h-[44px]',
      'min-w-[44px]',
      'justify-center',
      'pointer-fine:sm:min-h-0',
      'pointer-fine:sm:min-w-0',
    );

    rerender(<SubscriptionDropdown {...buildProps({ compact: true })} />);
    const compactTrigger = screen.getByRole('button', { name: 'Target' });
    expect(compactTrigger).toHaveClass(
      'min-h-[44px]',
      'min-w-[44px]',
      'justify-center',
      'pointer-fine:sm:min-h-0',
      'pointer-fine:sm:min-w-0',
    );
  });

  it('shows ListLoadError and retries when targets or subscriptions fail to load', async () => {
    const user = userEvent.setup();
    const fetchTargets = vi.fn()
      .mockRejectedValueOnce(new Error('targets 500'))
      .mockResolvedValue([TARGET_A]);
    const fetchSubscriptions = vi.fn()
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('subs 503'))
      .mockResolvedValue([{ id: 'sub-a', targetId: 't-a' }]);

    const { unmount } = render(<SubscriptionDropdown {...buildProps({ fetchTargets, fetchSubscriptions })} />);
    await user.click(screen.getByRole('button', { name: 'Target' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load targets — targets 500');
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Target A')).toBeTruthy();

    unmount();

    render(<SubscriptionDropdown {...buildProps({ fetchTargets, fetchSubscriptions })} />);
    await user.click(screen.getByRole('button', { name: 'Target' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load subscriptions — subs 503');
    expect(screen.queryByText('Target A')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    const rowA = await screen.findByRole('button', { name: /Target A/i });
    expect(rowA).toHaveAttribute('aria-pressed', 'true');
  });

  it('toggles subscriptions on click and displays footer and toasts', async () => {
    const user = userEvent.setup();
    const props = buildProps();
    render(<SubscriptionDropdown {...props} />);
    await user.click(screen.getByRole('button', { name: 'Target' }));

    const rowA = await screen.findByRole('button', { name: /Target A/i });
    expect(rowA).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByText('Subscribed targets stay in sync.')).toBeNull();

    await user.click(rowA);
    await waitFor(() => expect(rowA).toHaveAttribute('aria-pressed', 'true'));
    expect(toast.success).toHaveBeenCalledWith('Subscribed to Target A');
    expect(screen.getByText('Subscribed targets stay in sync.')).toBeTruthy();

    await user.click(rowA);
    await waitFor(() => expect(rowA).toHaveAttribute('aria-pressed', 'false'));
    expect(props.onUnsubscribe).toHaveBeenCalledWith(TARGET_A, { id: 'sub-t-a', targetId: 't-a' });
    expect(toast.success).toHaveBeenCalledWith('Unsubscribed from Target A');
    expect(screen.queryByText('Subscribed targets stay in sync.')).toBeNull();
  });

  it('toasts errors when subscribe or unsubscribe rejects without leaving row stuck busy', async () => {
    const user = userEvent.setup();
    const onSubscribe = vi.fn().mockRejectedValue(new Error('disk full'));
    const onUnsubscribe = vi.fn().mockRejectedValue(new Error('network down'));
    const fetchSubscriptions = vi.fn().mockResolvedValue([{ id: 'sub-b', targetId: 't-b' }]);
    render(<SubscriptionDropdown {...buildProps({ fetchSubscriptions, onSubscribe, onUnsubscribe })} />);

    await user.click(screen.getByRole('button', { name: 'Target' }));
    const rowA = await screen.findByRole('button', { name: /Target A/i });
    const rowB = screen.getByRole('button', { name: /Target B/i });

    await user.click(rowA);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('disk full'));
    expect(rowA).not.toBeDisabled();
    expect(rowA).toHaveAttribute('aria-pressed', 'false');

    await user.click(rowB);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('network down'));
    expect(rowB).not.toBeDisabled();
    expect(rowB).toHaveAttribute('aria-pressed', 'true');
  });

  it('supports one-shot mode without aria-pressed and restores focus after closing', async () => {
    const user = userEvent.setup();
    const onOneShot = vi.fn().mockResolvedValue({ count: 2 });
    render(
      <SubscriptionDropdown
        {...buildProps({
          subscribable: false,
          dialogTitle: 'Export to target',
          onOneShot,
          getOneShotSuccess: (t, res) => `Exported ${res.count} to ${t.name}`,
          getOneShotError: (t) => `Export to ${t.name} failed`,
        })}
      />,
    );

    const trigger = screen.getByRole('button', { name: 'Target' });
    await user.click(trigger);
    const rowA = await screen.findByRole('button', { name: /Target A/i });
    expect(rowA).not.toHaveAttribute('aria-pressed');

    await user.click(rowA);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(onOneShot).toHaveBeenCalledWith(TARGET_A);
    expect(toast.success).toHaveBeenCalledWith('Exported 2 to Target A');
    expect(document.activeElement).toBe(trigger);
  });

  it('applies per-row disabled state and tooltip from getRowMeta', async () => {
    const user = userEvent.setup();
    const onSubscribe = vi.fn();
    render(
      <SubscriptionDropdown
        {...buildProps({
          onSubscribe,
          getRowMeta: (t) => ({
            title: t.name,
            subtitle: t.id === 't-b' ? 'beta · disabled' : t.detail,
            disabled: t.id === 't-b',
            tooltip: t.id === 't-b' ? 'Blocked by policy' : undefined,
          }),
        })}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Target' }));
    const rowB = await screen.findByRole('button', { name: /Target B/i });
    expect(rowB).toBeDisabled();
    expect(rowB).toHaveAttribute('title', 'Blocked by policy');
    await user.click(rowB);
    expect(onSubscribe).not.toHaveBeenCalled();
  });
});
