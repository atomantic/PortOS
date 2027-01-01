import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ getReviewQueue: vi.fn(), handlers: new Map() }));
vi.mock('../services/apiReview.js', () => ({ getReviewQueue: mocks.getReviewQueue }));
vi.mock('../services/socket', () => ({
  default: {
    on: (event, handler) => mocks.handlers.set(event, handler),
    off: (event) => mocks.handlers.delete(event),
  },
  onSocketReconnect: (handler) => {
    mocks.handlers.set('reconnect', handler);
    return () => { mocks.handlers.delete('reconnect'); };
  },
}));
import { __resetActionQueue, useActionQueue } from './useActionQueue';
let refetch;
function Consumer({ name }) {
  const queue = useActionQueue();
  const { data } = queue;
  refetch = queue.refetch;
  return <div data-testid={name}>{data?.items[0]?.title || 'Loading'}</div>;
}
const snapshot = (title) => ({ items: [{ id: 'example', title }], partial: false });
const settle = async (callback = () => {}) => act(async () => { callback(); });
/** Emit a socket event and wait out the burst window. */
const emit = (event, payload) => settle(() => { mocks.handlers.get(event)(payload); vi.advanceTimersByTime(150); });
beforeEach(() => {
  vi.useFakeTimers();
  mocks.getReviewQueue.mockReset().mockResolvedValue(snapshot('Initial'));
});
afterEach(() => {
  cleanup();
  __resetActionQueue();
  mocks.handlers.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
it('shares event-driven reads, reconciles reconnect/re-show, and stops on unmount without polling', async () => {
  const view = render(<><Consumer name="first" /><Consumer name="second" /></>);
  await settle();
  expect(screen.getByTestId('first')).toHaveTextContent('Initial');
  expect(mocks.getReviewQueue).toHaveBeenCalledTimes(1);
  await settle(() => vi.advanceTimersByTime(240_000));
  expect(mocks.getReviewQueue).toHaveBeenCalledTimes(1);
  mocks.getReviewQueue.mockResolvedValue(snapshot('Changed'));
  await emit('review:item:updated');
  expect(screen.getByTestId('second')).toHaveTextContent('Changed');
  expect(mocks.getReviewQueue).toHaveBeenCalledTimes(2);
  await emit('reconnect');
  expect(mocks.getReviewQueue).toHaveBeenCalledTimes(3);
  mocks.getReviewQueue.mockResolvedValue(snapshot('GitHub changed'));
  await emit('github:notifications:changed');
  expect(screen.getByTestId('first')).toHaveTextContent('GitHub changed');
  expect(mocks.getReviewQueue).toHaveBeenCalledTimes(4);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  await settle(() => document.dispatchEvent(new Event('visibilitychange')));
  expect(mocks.getReviewQueue).toHaveBeenCalledTimes(4);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  await settle(() => document.dispatchEvent(new Event('visibilitychange')));
  expect(mocks.getReviewQueue).toHaveBeenCalledTimes(5);
  view.unmount();
  expect(mocks.handlers.size).toBe(0);
  await settle(() => document.dispatchEvent(new Event('visibilitychange')));
  expect(mocks.getReviewQueue).toHaveBeenCalledTimes(5);
});
it('refetches the shared Actions snapshot when X or Stacker News review state changes', async () => {
  const view = render(<Consumer name="first" />);
  await settle();
  expect(mocks.getReviewQueue).toHaveBeenCalledTimes(1);
  mocks.getReviewQueue.mockResolvedValue(snapshot('X draft submitted'));
  await emit('x:changed', { accountId: 'example' });
  expect(screen.getByTestId('first')).toHaveTextContent('X draft submitted');
  mocks.getReviewQueue.mockResolvedValue(snapshot('Stacker action created'));
  await emit('stacker-news:changed', { accountId: 'example' });
  expect(screen.getByTestId('first')).toHaveTextContent('Stacker action created');
  expect(mocks.getReviewQueue).toHaveBeenCalledTimes(3);
  view.unmount();
});
it('reads once for a burst of events and waits for the tab to be shown', async () => {
  render(<Consumer name="first" />);
  await settle();
  mocks.getReviewQueue.mockResolvedValue(snapshot('After burst'));
  await settle(() => {
    mocks.handlers.get('cos:tasks:changed')();
    mocks.handlers.get('review:queue:changed')();
    vi.advanceTimersByTime(150);
  });
  expect(screen.getByTestId('first')).toHaveTextContent('After burst');
  expect(mocks.getReviewQueue).toHaveBeenCalledTimes(2);
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  await emit('review:queue:changed');
  expect(mocks.getReviewQueue).toHaveBeenCalledTimes(2);
  mocks.getReviewQueue.mockResolvedValue(snapshot('Shown again'));
  visibility.mockReturnValue('visible');
  await settle(() => document.dispatchEvent(new Event('visibilitychange')));
  expect(screen.getByTestId('first')).toHaveTextContent('Shown again');
  expect(mocks.getReviewQueue).toHaveBeenCalledTimes(3);
});
it('refreshes the shared review and bell snapshot on sharing watcher changes', async () => {
  render(<><Consumer name="review" /><Consumer name="bell" /></>);
  await settle();
  mocks.getReviewQueue.mockResolvedValue(snapshot('Sharing paused'));
  await emit('sharing:watcher:changed');
  expect(screen.getByTestId('review')).toHaveTextContent('Sharing paused');
  expect(screen.getByTestId('bell')).toHaveTextContent('Sharing paused');
  expect(mocks.getReviewQueue).toHaveBeenCalledTimes(2);
});
it('refreshes the shared snapshot when a scheduled backup changes', async () => {
  render(<><Consumer name="review" /><Consumer name="bell" /></>);
  await settle();
  mocks.getReviewQueue.mockResolvedValue(snapshot('Backup failed'));
  await emit('backup:changed');
  expect(screen.getByTestId('review')).toHaveTextContent('Backup failed');
  expect(screen.getByTestId('bell')).toHaveTextContent('Backup failed');
  expect(mocks.getReviewQueue).toHaveBeenCalledTimes(2);
});
it.each([
  ['notifications:removed', 'Music video needs you'],
  ['review:queue:changed', 'Scheduled task parked'],
])('removes resolved actions from both consumers after %s', async (event, title) => {
  mocks.getReviewQueue.mockResolvedValue(snapshot(title));
  render(<><Consumer name="review" /><Consumer name="bell" /></>);
  await settle();
  expect(screen.getByTestId('review')).toHaveTextContent(title);

  mocks.getReviewQueue.mockResolvedValue({ items: [], partial: false });
  await emit(event);
  expect(screen.getByTestId('review')).not.toHaveTextContent(title);
  expect(screen.getByTestId('bell')).not.toHaveTextContent(title);
  expect(mocks.getReviewQueue).toHaveBeenCalledTimes(2);
});
it('reconciles invalidation during a pending shared read instead of publishing stale data', async () => {
  let resolve;
  mocks.getReviewQueue.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
  render(<Consumer name="first" />);
  await emit('review:item:updated');
  mocks.getReviewQueue.mockResolvedValue(snapshot('Fresh'));
  await settle(() => resolve(snapshot('Stale')));
  expect(screen.getByTestId('first')).toHaveTextContent('Fresh');
  expect(mocks.getReviewQueue).toHaveBeenCalledTimes(2);
});
it.each([false, true])('resolves refetch only after a post-mutation snapshot lands (pending socket burst: %s)', async (burst) => {
  const reads = [];
  mocks.getReviewQueue.mockImplementation(() => new Promise((resolve) => { reads.push(resolve); }));
  render(<Consumer name="first" />);
  let done = false;
  await settle(() => {
    void refetch().then(() => { done = true; });
    if (burst) mocks.handlers.get('review:queue:changed')();
  });
  await settle(() => reads[0](snapshot('Stale')));
  expect(screen.getByTestId('first')).toHaveTextContent('Loading');
  expect(done).toBe(false);
  expect(reads).toHaveLength(2);
  await settle(() => reads[1](snapshot('Fresh')));
  expect(screen.getByTestId('first')).toHaveTextContent('Fresh');
  expect(done).toBe(true);
  await settle(() => vi.advanceTimersByTime(150));
  expect(reads).toHaveLength(2);
});

it('resolves refetch to the snapshot it published, including a failed read', async () => {
  render(<Consumer name="first" />);
  await settle();
  mocks.getReviewQueue.mockRejectedValueOnce(new Error('Read failed'));
  let failed;
  await act(async () => { failed = await refetch(); });
  expect(failed.error).toEqual(new Error('Read failed'));
  expect(failed.data.items[0].title).toBe('Initial');
  mocks.getReviewQueue.mockResolvedValueOnce(snapshot('Saved'));
  let saved;
  await act(async () => { saved = await refetch(); });
  expect(saved).toMatchObject({ error: null, loading: false, data: snapshot('Saved') });
});
