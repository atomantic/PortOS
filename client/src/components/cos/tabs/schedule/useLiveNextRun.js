import { useTimeTick } from '../../../../hooks/useTimeTick.js';
import { describeNextRun } from './scheduleConstants.js';

export default function useLiveNextRun(config) {
  const next = describeNextRun(config);
  // Tick only while the displayed deadline is in the future. The shared clock
  // pauses on hidden tabs; new deadlines still come from the scheduler.
  useTimeTick(1000, { enabled: Date.parse(next.deadline) > Date.now() });
  return next;
}
