import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MockEventSource } from '../../../test/mockEventSource.js';
import { bounceDawSession } from '../../../services/apiDaw.js';
import DawBounceDialog from './DawBounceDialog.jsx';

vi.mock('../../../services/apiDaw.js', async (importOriginal) => ({
  ...(await importOriginal()),
  bounceDawSession: vi.fn(),
}));

const session = { id: 'session-1', title: 'Night Drive', lanes: [], groups: [] };

beforeEach(() => {
  bounceDawSession.mockReset();
  MockEventSource.reset();
  vi.stubGlobal('EventSource', MockEventSource);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each([
  { type: 'complete', result: { durationSec: 3, audioFilename: 'first.wav' } },
  { type: 'error', error: 'Disk full' },
  { type: 'canceled' },
])('subscribes to a new bounce after $type and syncs only after it completes', async (firstFrame) => {
  const onBounceComplete = vi.fn(async () => {});
  const secondJob = Promise.withResolvers();
  bounceDawSession
    .mockResolvedValueOnce({ jobId: 'job-1' })
    .mockReturnValueOnce(secondJob.promise);
  render(<DawBounceDialog open session={session} live={{}} flush={async () => {}} onBounceComplete={onBounceComplete} />);

  fireEvent.click(screen.getByRole('button', { name: 'Bounce' }));
  await screen.findByRole('button', { name: 'Cancel bounce' });
  const [firstStream] = MockEventSource.instances;
  expect(firstStream.url).toBe('/api/daw/bounces/job-1/events');
  act(() => firstStream.emit(firstFrame));
  const firstSyncCount = firstFrame.type === 'complete' ? 1 : 0;
  expect(onBounceComplete).toHaveBeenCalledTimes(firstSyncCount);
  expect(firstStream.closed).toBe(true);

  fireEvent.click(screen.getByRole('button', { name: 'Bounce again' }));
  await act(async () => secondJob.resolve({ jobId: 'job-2' }));
  expect(MockEventSource.instances.map(({ url }) => url)).toEqual([
    '/api/daw/bounces/job-1/events',
    '/api/daw/bounces/job-2/events',
  ]);
  expect(screen.getByRole('button', { name: 'Cancel bounce' })).toBeEnabled();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('link', { name: 'Download Mix' })).toBeNull();

  const [, secondStream] = MockEventSource.instances;
  act(() => secondStream.emit({ type: 'progress', progress: 0.5, message: 'Rendering second bounce' }));
  expect(screen.getByText('Rendering second bounce')).toBeInTheDocument();
  expect(onBounceComplete).toHaveBeenCalledTimes(firstSyncCount);

  act(() => secondStream.emit({ type: 'complete', result: { durationSec: 4, audioFilename: 'second.flac' } }));
  expect(screen.getByRole('link', { name: 'Download Mix' })).toHaveAttribute('href', '/data/music/second.flac');
  expect(onBounceComplete).toHaveBeenCalledTimes(firstSyncCount + 1);
});
