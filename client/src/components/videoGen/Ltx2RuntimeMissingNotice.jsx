import { Link } from '../../lib/router/index.js';

/**
 * Notice for a mode whose model is unavailable: the machine is not an Apple
 * Silicon Mac, or the model is disabled.
 *
 * `subject` names the blocked mode ("Control", "Recast"); `model` names the
 * kind of model it needs.
 */
export default function Ltx2RuntimeMissingNotice({ subject, model = 'an LTX-2.3 dgrauet model' }) {
  return (
    <p className="text-[11px] text-port-warning">
      {subject} needs {model}, which runs only on Apple Silicon Macs. On one, enable it in{' '}
      <Link to="/models/media" className="underline">Models → Media</Link>, then install its runtime from this page.
    </p>
  );
}
