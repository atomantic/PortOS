/**
 * The optimistic kickoff count of one Music Video "generate every missing frame / clip" batch
 * (#10153): `{ pending, begin, submitted }`.
 *
 * `begin(total)` raises `pending` to the number of scenes about to be submitted and each
 * `submitted()` lowers it once that scene's request has answered, so the Renders strip can say
 * "Submitting 6…" in the gap before the server's list shows the queued jobs. Everything after
 * kickoff (queued, running, failed, Cancel queued, Retry failed) is read from the server's
 * project render list, so it survives a reload (#24583). Use when: a batch fires N requests and
 * the UI needs a count before the queue lists them.
 */

import { useCallback, useState } from 'react';

export default function useSceneBatch() {
  const [pending, setPending] = useState(0);
  const begin = useCallback((total) => setPending(total), []);
  const submitted = useCallback(() => setPending((n) => Math.max(0, n - 1)), []);
  return { pending, begin, submitted };
}
