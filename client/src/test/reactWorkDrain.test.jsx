import { useEffect, useState } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const busyFor = (ms) => { const end = performance.now() + ms; while (performance.now() < end); };

// Connects in an effect, as an EventSource or socket subscription does, once a request answers.
function Subscriber({ request, connect }) {
  const [job, setJob] = useState(null);
  useEffect(() => { request.then(setJob); }, [request]);
  useEffect(() => { if (job) connect(job); }, [job, connect]);
  // Longer than React's 5 ms slice, so its effects wait for the next one.
  if (job) busyFor(8);
  return job ? <button type="button">Cancel {job}</button> : null;
}

// A stalled host: a zero-delay timer is already due when the event loop gets to it.
const stallZeroDelayTimers = () => {
  const { setTimeout: realSetTimeout } = globalThis;
  vi.stubGlobal('setTimeout', (fn, ms, ...args) => {
    const id = realSetTimeout(fn, ms, ...args);
    if (!ms) busyFor(3);
    return id;
  });
};

afterEach(() => { vi.unstubAllGlobals(); });

it.each([
  ['findBy', () => screen.findByRole('button', { name: 'Cancel job-1' })],
  ['waitFor', () => waitFor(() => screen.getByRole('button', { name: 'Cancel job-1' }))],
])('runs the effects of a commit before %s hands it to the test, even on a stalled host', async (_name, wait) => {
  const connect = vi.fn();
  const request = Promise.withResolvers();
  render(<Subscriber request={request.promise} connect={connect} />);
  stallZeroDelayTimers();

  request.resolve('job-1');
  await wait();

  expect(connect).toHaveBeenCalledExactlyOnceWith('job-1');
});
