import { Link } from '../../lib/router/index.js';
import { getNavPageForPath } from '../../../../server/lib/navManifest.js';

/**
 * Notice for a mode whose model is unavailable: the machine is not an Apple
 * Silicon Mac, the model is disabled, or (`installedOnly`) its weights are not
 * on disk and PortOS no longer offers them (server/lib/video/videoModelOffer.js).
 *
 * `subject` names the blocked mode ("Control", "Recast"); `model` names the
 * kind of model it needs.
 */
export default function Ltx2RuntimeMissingNotice({ subject, model, installedOnly = false }) {
  return (
    <p className="text-[11px] text-port-warning">
      {subject} needs {model}, which runs only on Apple Silicon Macs.{' '}
      {installedOnly
        ? 'PortOS no longer offers this model as a new download. If its weights are already on this Mac, enable it in'
        : 'On one, enable it in'}{' '}
      <Link to="/models/media" className="underline">{getNavPageForPath('/models/media')?.breadcrumb || 'the media models page'}</Link>, then install its runtime from this page.
    </p>
  );
}
