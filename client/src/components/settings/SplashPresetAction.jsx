import { Fragment, Suspense, useMemo, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { presetEditPath } from '../../lib/providers/providerHarnesses.js';
import { lazyWithReload } from '../../lib/lazyWithReload.js';
import useProviderCatalog from '../../hooks/useProviderCatalog.js';
import { splashServiceSlug } from '../../../../server/lib/splashRuntime.js';

const ProviderComposePopover = lazyWithReload(() => import('../providers/ProviderComposePopover.jsx'));

export function SplashLinkedPresets({ port }) {
  const catalog = useProviderCatalog(true);
  const serviceSlug = splashServiceSlug(port);
  const linked = useMemo(
    () => (catalog.presets || []).filter((preset) => preset.serviceId === serviceSlug),
    [catalog.presets, serviceSlug],
  );
  if (linked.length === 0) {
    return (
      <p className="text-xs text-port-text-muted">
        No linked presets yet · <Link className="text-port-accent hover:underline" to="/ai">Manage in Providers</Link>
      </p>
    );
  }
  const hasCli = linked.some((preset) => preset.type === 'cli');
  const hasTui = linked.some((preset) => preset.type === 'tui');
  const modeNote = hasCli && hasTui ? ' (CLI + interactive)' : '';
  const visible = linked.slice(0, 4);
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-port-text-muted">
      <span>{linked.length} linked {linked.length === 1 ? 'preset' : 'presets'}{modeNote} · Auto-synced:</span>
      {visible.map((preset, index) => (
        <Fragment key={preset.id}>
          {index > 0 && <span aria-hidden="true">·</span>}
          <Link className="text-port-accent hover:underline" to={presetEditPath(preset.id)}>
            {preset.name} ({(preset.type || 'cli').toUpperCase()})
          </Link>
        </Fragment>
      ))}
      {linked.length > visible.length && (
        <>
          <span aria-hidden="true">·</span>
          <Link className="text-port-accent hover:underline" to="/ai">View all in Providers</Link>
        </>
      )}
    </div>
  );
}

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
      {saved.companion ? (
        <>Saved <Link className="text-port-accent underline" to={presetEditPath(saved.id)}>{saved.name} (CLI)</Link> and <Link className="text-port-accent underline" to={presetEditPath(saved.companion.id)}>{saved.companion.name} (TUI)</Link></>
      ) : (
        <>Saved <Link className="text-port-accent underline" to={presetEditPath(saved.id)}>{saved.name}</Link></>
      )}
    </span>}
    {open && <Suspense fallback={<span role="status">Loading preset options…</span>}>
      <ProviderComposePopover open useOnce={false} title="Save Splash preset"
        initial={{ splashPort: port, model }} onClose={() => setOpen(false)} onPresetSaved={setSaved} />
    </Suspense>}
  </>;
}
