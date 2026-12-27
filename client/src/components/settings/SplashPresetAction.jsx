import { Suspense, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { presetEditPath } from '../../lib/providers/providerHarnesses.js';
import { lazyWithReload } from '../../lib/lazyWithReload.js';

const ProviderComposePopover = lazyWithReload(() => import('../providers/ProviderComposePopover.jsx'));

export default function SplashPresetAction({ port, model, disabled, disabledReason, describedById }) {
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState(null);
  const fallbackReasonId = disabled && disabledReason && !describedById ? `splash-preset-disabled-${port}` : undefined;
  const reasonId = disabled && disabledReason ? (describedById || fallbackReasonId) : undefined;
  return <>
    <button
      type="button"
      className="port-btn port-btn-tint min-h-9 pointer-coarse:min-h-11 px-3 text-xs"
      disabled={disabled}
      title={disabled && disabledReason ? disabledReason : undefined}
      aria-describedby={reasonId}
      onClick={() => setOpen(true)}
    >
      Save as preset
    </button>
    {fallbackReasonId && <span id={fallbackReasonId} className="sr-only">{disabledReason}</span>}
    {saved && <span role="status" className="text-xs text-port-text-muted">
      Saved <Link className="text-port-accent underline" to={presetEditPath(saved.id)}>{saved.name}</Link>
    </span>}
    {open && <Suspense fallback={<span role="status">Loading preset options…</span>}>
      <ProviderComposePopover open useOnce={false} title="Save Splash preset"
        initial={{ splashPort: port, model }} onClose={() => setOpen(false)} onPresetSaved={setSaved} />
    </Suspense>}
  </>;
}
