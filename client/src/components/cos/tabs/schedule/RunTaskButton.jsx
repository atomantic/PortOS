import { useState, useRef, useEffect, useId } from 'react';
import { createPortal } from 'react-dom';
import { CheckCircle2, ChevronDown, Loader2, Package, Play } from '../../../icons';
import { failureParkScope, triggerButtonClass } from './scheduleConstants';
import useEscapeKey from '../../../../hooks/useEscapeKey.js';
import useFocusTrap, { FocusTrapParent } from '../../../../hooks/useFocusTrap.js';
import usePopoverPosition, { VIEWPORT_PADDING } from '../../../../hooks/usePopoverPosition.js';

const MENU_WIDTH = 256; // w-64

// Trigger an on-demand run. When the task targets managed apps, opens a picker
// so the run carries app context; otherwise fires a plain global run. Shared by
// the schedule card and the drawer's global-config controls so both stay in sync.
//
// `disabledReason` is the caller's gate: a non-empty string disables the button and
// becomes its tooltip (improvement switched off, a pin still being saved, …).
// A named boolean per reason would mean every new reason edits this component,
// and — as the pin-saving gate showed — reaching only whichever call site the
// author had in mind.
export default function RunTaskButton({
  taskType, apps, appsStatus = 'ready', onTrigger, installWide = false, programmatic = false,
  appBound = false, disabledReason = '', retryPark,
}) {
  const [open, setOpen] = useState(false);
  const [triggering, setTriggering] = useState(false);
  const [lastRequest, setLastRequest] = useState('');
  const dialogId = useId();
  const triggerSeqRef = useRef(0);
  const triggerInFlightRef = useRef(false);
  const activeApps = (apps?.filter(app => !app.archived && app.id) || [])
    .slice()
    .sort((a, b) => (a.name || '').localeCompare(b.name || '', undefined, { sensitivity: 'base' }));
  // Ordinary schedule tasks use app templates; an empty picker is not
  // authorization to dispatch without a target. An app card is already bound.
  const canPickApp = !retryPark && !appBound && !installWide && !programmatic;
  const needsAppList = canPickApp && appsStatus === 'loading';
  const appListUnavailable = canPickApp && appsStatus === 'error';
  const noActiveApps = canPickApp && activeApps.length === 0;
  const appTargetBlock = needsAppList ? 'Loading apps…'
    : appListUnavailable ? 'Apps unavailable'
      : noActiveApps ? 'No active apps' : '';
  const appTargetHint = appListUnavailable ? 'Could not load apps. Refresh the schedule to retry.'
    : noActiveApps && !needsAppList ? 'Add or unarchive an app before running this task.'
      : appTargetBlock;
  const hasAppPicker = canPickApp && !appTargetBlock && activeApps.length > 0;
  const disabled = !!(disabledReason || appTargetBlock) || triggering;
  const dialogOpen = open && !disabled && hasAppPicker;

  // The app list is portaled to <body> and placed in viewport coordinates. This
  // button sits mid-row on a task card, so the old `absolute bottom-full left-0`
  // panel ran off the right edge on a phone — `max-w` only narrowed it, it never
  // moved it back on-screen. The hook clamps into the viewport and flips below
  // the trigger when there is no room above. The rendered app count changes the
  // panel height, so it re-measures via contentDeps.
  const { triggerRef, popoverRef, style: menuStyle } = usePopoverPosition({
    open: dialogOpen,
    width: MENU_WIDTH,
    minWidth: 200,
    position: 'above',
    contentDeps: [activeApps.length]
  });

  const closePicker = () => {
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  };
  useEscapeKey(dialogOpen, closePicker);
  // Portaled to <body> and hidden until measured (menuStyle), so wait for that:
  // move focus into the panel, wrap Tab inside it, and
  // return focus to the trigger on close.
  useFocusTrap(dialogOpen && !!menuStyle, popoverRef, { isolateBackground: true });

  // Close the picker when running or when the task can no longer pick an app.
  useEffect(() => {
    if (disabled || !hasAppPicker) setOpen(false);
  }, [disabled, hasAppPicker]);

  // The drawer reuses this component when the selected task changes. Do not
  // carry the previous task's receipt across that prop swap, and ignore any
  // stale response that settles after the swap.
  useEffect(() => {
    triggerSeqRef.current += 1;
    triggerInFlightRef.current = false;
    setTriggering(false);
    setLastRequest('');
  }, [taskType]);

  const triggerTask = (app = null) => {
    if (disabled || triggerInFlightRef.current) return;
    if (hasAppPicker && !activeApps.some(candidate => candidate.id === app?.id)) return;
    triggerInFlightRef.current = true;
    const requestSeq = ++triggerSeqRef.current;
    setTriggering(true);
    setLastRequest('');

    const settle = (result) => {
      if (requestSeq !== triggerSeqRef.current) return;
      triggerInFlightRef.current = false;
      setTriggering(false);
      if (!result) return;
      setLastRequest(app?.name
        ? `Request queued for ${app.name}`
        : installWide ? 'Request queued for all apps' : 'Request queued');
    };

    // ScheduleTab owns error feedback and always resolves to null on failure.
    // Keep synchronous test/embedding callbacks synchronous too; forcing an
    // `await` around a non-Promise schedules an unnecessary follow-up render.
    const result = app ? onTrigger(taskType, app.id) : onTrigger(taskType);
    if (result && typeof result.then === 'function') result.then(settle, () => settle(null));
    else settle(result);
  };

  const requestStatus = (
    <span
      role="status"
      title={lastRequest || undefined}
      className={lastRequest || triggering
        ? `mt-1 flex min-w-0 max-w-48 flex-col items-start gap-1 text-[11px] ${lastRequest ? 'text-port-success' : 'text-gray-400'}`
        : 'sr-only'}
    >
      <span className="flex items-start gap-1">
        {lastRequest && <CheckCircle2 size={12} className="shrink-0" />}
        <span>{triggering ? 'Sending request' : lastRequest}</span>
      </span>
      {lastRequest && <span className="text-gray-400">Checks and available capacity determine when {programmatic ? 'work starts' : 'an agent appears'}. See Chief of Staff for progress.</span>}
    </span>
  );

  // An install-wide task sweeps every managed app in ONE dispatch, so its real
  // run is the app-less one. Without this the picker would be the only way to
  // start it on any install that has apps, and every click would send an appId —
  // silently reducing an install-wide sweep to a single repo.
  // A PROGRAMMATIC task (universe bible descriptions/images) acts on PortOS's
  // own records, never a managed app's checkout — the server rejects a request
  // that names one — so it gets the plain button, not the app picker.
  if (!hasAppPicker) {
    const retryLabel = retryPark ? `Retry (${failureParkScope(retryPark)})` : null;
    return (
      <span className="inline-flex min-w-0 flex-col items-start">
        <span
          title={triggering ? 'Sending run request' : appTargetHint || disabledReason || retryLabel || (installWide
            ? 'Run this task across every managed app in one sweep'
            : 'Run this task immediately (bypasses schedule)')}
          className="inline-block"
        >
          <button
            type="button"
            onClick={() => triggerTask(retryPark?.appId ? {
              id: retryPark.appId, name: failureParkScope(retryPark),
            } : null)}
            disabled={disabled}
            aria-disabled={disabled || undefined}
            aria-busy={triggering || needsAppList || undefined}
            className={triggerButtonClass(disabled)}
          >
            {triggering || needsAppList ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />}
            {triggering ? 'Sending…' : appTargetBlock || retryLabel || (installWide ? 'Run on All Apps' : 'Run Now')}
          </button>
        </span>
        {requestStatus}
      </span>
    );
  }

  return (
    <FocusTrapParent.Provider value={popoverRef}>
    <div className="min-w-0">
      {/* Tooltip on the wrapper, not the button: most browsers skip hover events on disabled controls. */}
      <span title={triggering ? 'Sending run request' : disabledReason || 'Run this task on a specific app'} className="inline-block">
        <button
          ref={triggerRef}
          type="button"
          onClick={(event) => {
            event.currentTarget.focus({ preventScroll: true });
            setOpen(value => !value);
          }}
          disabled={disabled}
          aria-disabled={disabled || undefined}
          aria-busy={triggering || undefined}
          aria-haspopup="dialog"
          aria-expanded={dialogOpen}
          aria-controls={dialogOpen ? dialogId : undefined}
          className={triggerButtonClass(disabled)}
        >
          {triggering ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />}
          {triggering ? 'Sending…' : 'Run on App'}
          {!triggering && <ChevronDown size={12} className={`transition-transform ${open ? 'rotate-180' : ''}`} />}
        </button>
      </span>
      {requestStatus}
      {dialogOpen && createPortal(
        <div
          role="presentation"
          className="fixed inset-0 z-[100]"
          onClick={(event) => {
            event.stopPropagation();
            if (event.target === event.currentTarget) closePicker();
          }}
        >
          <div
            ref={popoverRef}
            id={dialogId}
            role="dialog"
            aria-modal="true"
            aria-labelledby={`${dialogId}-title`}
            className="port-opaque-surface fixed max-h-64 overflow-y-auto border border-port-border rounded-lg shadow-lg"
            style={{
              left: menuStyle?.left ?? `${VIEWPORT_PADDING}px`,
              top: menuStyle?.top ?? `${VIEWPORT_PADDING}px`,
              width: menuStyle?.width ?? `${MENU_WIDTH}px`,
              visibility: menuStyle ? 'visible' : 'hidden'
            }}
          >
            <div className="p-2 border-b border-port-border">
              <span id={`${dialogId}-title`} className="text-xs text-gray-400">Select an app to run {taskType} on:</span>
            </div>
            <div className="py-1">
              {activeApps.map(app => (
                <button
                  key={app.id}
                  type="button"
                  onClick={() => { setOpen(false); triggerTask(app); }}
                  className="w-full px-3 py-2 text-left text-sm hover:bg-port-border/50 flex items-center gap-2 min-h-[44px]"
                >
                  <Package size={14} className="text-gray-400 shrink-0" />
                  <div className="min-w-0 flex-1">
                    <div className="text-white truncate">{app.name}</div>
                    {app.repoPath && <div className="text-xs text-gray-500 truncate">{app.repoPath}</div>}
                  </div>
                </button>
              ))}
            </div>
            <div className="border-t border-port-border px-2 py-1">
              <button
                type="button"
                onClick={closePicker}
                className="w-full rounded px-2 py-1 text-left text-xs text-gray-300 hover:bg-port-border/50 pointer-coarse:min-h-11"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
    </FocusTrapParent.Provider>
  );
}
