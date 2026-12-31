// Plain-language Film Studio error toasts with one-click recovery actions (Name this shot / Open in Script).

import toast from '../ui/Toast';

/**
 * Show a plain-language Film Studio error toast. When `action` (`{ label, onClick }`) is provided,
 * renders an interactive recovery button and supplies both `label` and `copyText` for accessibility.
 */
export function toastFilmRecoveryError(message, action = null, { label } = {}) {
  if (!action) {
    return toast.error(message);
  }
  return toast.error((t) => (
    <span className="flex flex-wrap items-center gap-2 text-xs">
      <span className="text-port-text">{message}</span>
      <button
        type="button"
        onClick={() => { action.onClick(); toast.dismiss?.(t.id); }}
        className="inline-flex min-h-11 shrink-0 items-center rounded border border-port-border bg-port-bg px-2 py-0.5 text-[11px] font-medium text-port-accent hover:border-port-accent/50 hover:text-port-text pointer-fine:sm:min-h-0"
      >
        {action.label}
      </button>
    </span>
  ), { copyText: message, label: label || message });
}
