import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../lib/router/index.js';

const mock = vi.hoisted(() => ({
  getReviewQueue: vi.fn(),
  claimReviewQueueDelivery: vi.fn(),
  updateInstanceFeature: vi.fn(),
}));

vi.mock('../services/apiAppShell.js', () => ({ updateInstanceFeature: mock.updateInstanceFeature }));
vi.mock('../services/apiReview.js', () => ({ getReviewQueue: mock.getReviewQueue, claimReviewQueueDelivery: mock.claimReviewQueueDelivery }));
vi.mock('../services/socket', () => ({ onSocketReconnect: () => vi.fn(), default: { on: vi.fn(), off: vi.fn() } }));

import { toast, Toaster } from './ui/Toast';
import { INSTANCE_FEATURES_CHANGED } from '../constants/events.js';
import { __resetClaimedOccurrences, useEngagementReminderToast } from './useEngagementReminderToast';
import { __resetActionQueue } from '../hooks/useActionQueue';

const reminder = (occurrence) => ({ id: `reminder-${occurrence}`, type: 'daily_post_reminder', metadata: { occurrence } });

function Harness({ notifications = [reminder('2026-08-24'), reminder('2026-08-25')] }) {
  useEngagementReminderToast(notifications);
  return null;
}

describe('useEngagementReminderToast', () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.clearAllMocks();
    __resetActionQueue();
    __resetClaimedOccurrences();
    mock.claimReviewQueueDelivery.mockResolvedValue({ claimed: true, generation: 0 });
    mock.getReviewQueue.mockResolvedValue({
      partial: false,
      items: [{
        id: 'product:daily-post',
        source: 'product',
        occurrence: '2026-08-24',
        type: 'post_engagement',
        title: 'Daily POST',
        detail: 'A short brain exercise.',
        link: '/post/launcher',
        featureId: 'post',
        featureLabel: 'POST',
      }],
    });
    mock.updateInstanceFeature.mockResolvedValue({ features: [{ id: 'post', enabled: false }] });
  });

  afterEach(() => {
    act(() => toast.dismiss());
    cleanup();
  });

  it('links the POST reminder CTA directly to a one-tap drill with returnTo and offers a per-instance disable button', async () => {
    render(<MemoryRouter initialEntries={['/cos/tasks?tab=active']}><Harness /><Toaster /></MemoryRouter>);

    const link = await screen.findByRole('link', { name: 'Open action' });
    expect(link).toHaveAttribute('href', '/post/launcher?start=one&from=reminder&returnTo=%2Fcos%2Ftasks%3Ftab%3Dactive');
    expect(screen.getByRole('button', { name: 'Disable on this instance' })).toBeInTheDocument();
  });

  it('disables the feature and closes the reminder', async () => {
    render(<MemoryRouter><Harness /><Toaster /></MemoryRouter>);
    const featureChanged = vi.fn();
    window.addEventListener(INSTANCE_FEATURES_CHANGED, featureChanged);
    fireEvent.click(await screen.findByRole('button', { name: 'Disable on this instance' }));

    await waitFor(() => expect(mock.updateInstanceFeature).toHaveBeenCalledWith('post', false, { silent: true }));
    await waitFor(() => expect(featureChanged).toHaveBeenCalledTimes(1));
    expect(featureChanged.mock.calls[0][0].detail).toEqual({ featureId: 'post', enabled: false });
    expect(screen.queryByText('Daily POST')).toBeNull();
    expect(await screen.findByText('POST disabled on this instance')).toBeInTheDocument();
    window.removeEventListener(INSTANCE_FEATURES_CHANGED, featureChanged);
  });

  it('shows the reminder that comes later on a page that was open all day, also when the page updates meanwhile', async () => {
    let answer;
    mock.claimReviewQueueDelivery.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const page = (notifications) => <MemoryRouter><Harness notifications={notifications} /><Toaster /></MemoryRouter>;
    const { rerender } = render(page([]));
    await waitFor(() => expect(mock.getReviewQueue).toHaveBeenCalled());
    await act(async () => {});
    expect(mock.claimReviewQueueDelivery).not.toHaveBeenCalled();

    rerender(page([reminder('2026-08-24')]));
    await waitFor(() => expect(mock.claimReviewQueueDelivery).toHaveBeenCalledTimes(1));
    rerender(page([reminder('2026-08-24')]));
    await act(async () => { answer({ claimed: true, generation: 0 }); });
    expect(await screen.findByRole('link', { name: 'Open action' })).toBeInTheDocument();
  });

  it('posts the reminder claim once per occurrence per tab across refreshes', async () => {
    const view = render(<MemoryRouter><Harness /><Toaster /></MemoryRouter>);
    await waitFor(() => expect(mock.claimReviewQueueDelivery).toHaveBeenCalledTimes(1));

    // Unmount and remount with a fresh action-queue snapshot of the same occurrence.
    view.unmount();
    __resetActionQueue();
    const view2 = render(<MemoryRouter><Harness /><Toaster /></MemoryRouter>);
    await waitFor(() => expect(mock.getReviewQueue).toHaveBeenCalledTimes(2));
    expect(mock.claimReviewQueueDelivery).toHaveBeenCalledTimes(1);

    // A new occurrence triggers a new claim POST.
    view2.unmount();
    __resetActionQueue();
    mock.getReviewQueue.mockResolvedValue({
      partial: false,
      items: [{
        id: 'product:daily-post',
        source: 'product',
        occurrence: '2026-08-25',
        type: 'post_engagement',
        title: 'Daily POST',
        detail: 'A short brain exercise.',
        link: '/post/launcher',
        featureId: 'post',
        featureLabel: 'POST',
      }],
    });
    render(<MemoryRouter><Harness /><Toaster /></MemoryRouter>);
    await waitFor(() => expect(mock.claimReviewQueueDelivery).toHaveBeenCalledTimes(2));
  });
});
