// Plain-language Film Studio error toasts with one-click recovery actions (Name this shot / Open in Script).

import { filmScript, isProvisionalFilmShotId } from '../../lib/filmScript.js';
import toast from '../ui/Toast';

/**
 * Build a fenced "Open in Script" / "Open Script" recovery toast action.
 * Positional (`auto-N` / `estimated`) targets require an unchanged body and matching live shot identity;
 * named targets require the shot to still exist as a non-provisional shot. Stale async or missing targets
 * fall back to opening Script generically (`onOpenScript(undefined)`).
 */
export function filmOpenScriptRecoveryAction({
  targetId,
  snapshotBody,
  expectedBody = snapshotBody,
  getBody,
  isCurrentContext,
  onOpenScript,
}) {
  if (!onOpenScript) return null;
  const bodyUnchanged = snapshotBody === expectedBody;
  const current = targetId ? filmScript(snapshotBody).scenes.find((item) => item.sceneId === targetId) : null;
  const positional = Boolean(current?.estimated) || (typeof targetId === 'string' && isProvisionalFilmShotId(targetId));

  if (positional && bodyUnchanged && current) {
    const { sourceStart, sourceEnd } = current;
    return {
      label: 'Open in Script',
      onClick: () => {
        if (!isCurrentContext()) return;
        const liveBody = getBody();
        if (liveBody !== expectedBody) return;
        const liveTarget = filmScript(liveBody).scenes.find((item) => item.sceneId === targetId);
        if (!liveTarget?.estimated || liveTarget.sourceStart !== sourceStart || liveTarget.sourceEnd !== sourceEnd) return;
        onOpenScript(targetId);
      },
    };
  }

  if (!positional && targetId && current && !current.estimated) {
    return {
      label: 'Open in Script',
      onClick: () => {
        if (!isCurrentContext()) return;
        const liveTarget = filmScript(getBody()).scenes.find((item) => item.sceneId === targetId && !item.estimated);
        if (!liveTarget) return;
        onOpenScript(targetId);
      },
    };
  }

  return {
    label: 'Open Script',
    onClick: () => {
      if (!isCurrentContext()) return;
      onOpenScript(undefined);
    },
  };
}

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
