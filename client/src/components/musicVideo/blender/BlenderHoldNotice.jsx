import { Link } from '../../../lib/router/index.js';
import { useMaintenance } from '../../../hooks/useMaintenance.js';
import { noticeCls } from './blenderStyles.js';

const HOLDING = new Set(['draining', 'ready', 'unavailable']);

/** Why the queued shots of a film do not start: maintenance holds new renders. Shown while shots are queued. */
export default function BlenderHoldNotice() {
  const { status } = useMaintenance({ mode: 'banner' });
  if (!HOLDING.has(status?.state)) return null;
  return (
    <p role="status" className={noticeCls}>
      Maintenance is holding new renders. The waiting shots keep their place and start on their own when it ends.{' '}
      <Link className="underline" to="/settings/general">View maintenance</Link>
    </p>
  );
}
