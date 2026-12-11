/** Refreshes a deadline label locally once a second while its next run is in the future. */

import { useTimeTick } from './useTimeTick.js';

export default function useLiveNextRun(deadline) {
  // The shared clock pauses on hidden tabs; new deadlines come from the server.
  useTimeTick(1000, { enabled: Date.parse(deadline) > Date.now() });
}
