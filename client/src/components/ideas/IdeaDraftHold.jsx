/** Why a queued idea draft will not be written at its next night slot, as the server states it. */
import { Link } from '../../lib/router/index.js';
import { useSocketResource } from '../../hooks/useSocketResource';
import { getIdeaWorkbenchWaiting } from '../../services/apiBrain.js';

const NO_EVENTS = [];
const READ_WAITING = ({ signal }) => getIdeaWorkbenchWaiting({ silent: true, signal });
const REASONS = {
  off: 'Brain automation is off, so drafts wait until you turn it on.',
  'dry-run': 'Brain automation is on Dry-run, so drafts wait until you set it to Execute.',
  budget: 'Brain’s daily budget is used, so drafts wait for the next day.',
};

export default function IdeaDraftHold() {
  const { data, loading, error } = useSocketResource(READ_WAITING, { events: NO_EVENTS });
  if (loading || (!error && data?.waitingFor === null)) return null;
  const reason = !error && REASONS[data?.waitingFor];
  return (
    <p role="status" className="text-sm text-port-warning">
      {reason || 'Could not check whether anything is holding drafts.'}{' '}
      <Link to="/cos/config" className="text-port-accent hover:underline">Chief of Staff → Config</Link>
    </p>
  );
}
