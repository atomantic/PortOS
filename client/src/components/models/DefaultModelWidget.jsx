/**
 * Displays and opens the default provider, model, and effort settings with variant and className.
 *
 * The global default model widget: a chip naming the provider, model and
 * effort the actions that read it run on (this browser's pick, else the
 * system default), and the dialog that changes it. Lives in the sidebar footer (the menu drawer on a phone, whose
 * top bar has no room); a page shows the same chip beside its model actions. See useDefaultModel.
 */
import { Suspense, useState } from 'react';
import { Cpu } from '../icons';
import { lazyWithReload } from '../../lib/lazyWithReload';
import useDefaultModel from '../../hooks/useDefaultModel';
import { describeDefaultModel } from '../defaultModelLabel';

export { describeDefaultModel };

// The editor (provider catalog, model and effort pickers) loads on first open.
const DefaultModelDialog = lazyWithReload(() => import('../DefaultModelDialog'));

/** `variant`: 'chip' (label beside the icon), 'icon' (icon only, for a collapsed sidebar). */
export default function DefaultModelWidget({ variant = 'chip', className = '', open: controlledOpen, onOpenChange }) {
  const snapshot = useDefaultModel();
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = onOpenChange ?? setUncontrolledOpen;
  const label = describeDefaultModel(snapshot);
  const title = `Default model: ${label} (${snapshot.source === 'browser' ? 'this browser' : 'system default'})`;
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        disabled={snapshot.status === 'loading'}
        title={title}
        aria-label={`${title}. Change`}
        className={variant === 'icon'
          ? `relative inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-lg text-port-text-muted hover:text-port-text ${className}`
          : `inline-flex min-h-[44px] w-full min-w-0 items-center gap-2 rounded-lg border border-port-border px-2 py-1 text-left text-xs text-port-text hover:border-port-accent pointer-fine:lg:min-h-0 ${className}`}
      >
        <Cpu size={16} className="shrink-0 text-port-accent" aria-hidden="true" />
        {variant === 'icon'
          ? snapshot.source === 'browser' && <span className="absolute right-2 top-2 h-1.5 w-1.5 rounded-full bg-port-accent" aria-hidden="true" />
          : <span className="truncate">{label}</span>}
      </button>
      {open && <Suspense fallback={null}><DefaultModelDialog snapshot={snapshot} onClose={() => setOpen(false)} /></Suspense>}
    </>
  );
}

/** Inline "Runs on [chip]" strip shown on a page before its first model action. */
export function DefaultModelRunsOn({ label = 'Runs on', className = '', open, onOpenChange }) {
  return (
    <div className={`flex flex-wrap items-center gap-2 text-xs text-port-text-muted ${className}`}>
      <span>{label}</span>
      <div className="min-w-0 max-w-full sm:max-w-md"><DefaultModelWidget open={open} onOpenChange={onOpenChange} /></div>
    </div>
  );
}
