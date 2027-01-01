/**
 * Makes `findBy*`, `waitFor` and `userEvent` resolve only after React has run the work it had queued.
 */
import { createRequire } from 'node:module';

const clientRequire = createRequire(import.meta.url);
// Resolved from React DOM: a second copy of the scheduler would have its own, empty queue.
const { unstable_LowPriority, unstable_scheduleCallback } = createRequire(clientRequire.resolve('react-dom'))('scheduler');

// Outside act(), React commits first and runs the commit's passive effects as a
// separate task. `findBy*` resolves on the DOM change between the two, and Testing
// Library then waits for one zero-delay timer, which a busy host fires before the
// effects. The next line of the test then misses whatever they set up: a stream, a
// listener, the focus (#28297). A low-priority callback in the same queue runs
// after them, and cannot wait forever behind a component that keeps rendering.
const queuedReactWork = () => new Promise((resolve) => {
  unstable_scheduleCallback(unstable_LowPriority, () => resolve());
});

/** Wraps Testing Library's `asyncWrapper`, inside its non-act scope so late updates raise no act warning. */
export const drainReactWorkAfter = (asyncWrapper) => (cb) => asyncWrapper(async () => {
  const result = await cb();
  await queuedReactWork();
  return result;
});
