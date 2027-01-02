import { useEffect, useState } from 'react';
import useSwapFocus from '../../hooks/useSwapFocus.js';
import { textInput } from '../../lib/browserLiveInput.js';
import { Link, useLocation, useNavigate } from '../../lib/router/index.js';
import { navigateBrowser } from '../../services/apiSystem.js';
import { liveTabPath } from '../../../../server/lib/browser/liveTabPath.js';
import BrailleSpinner from '../BrailleSpinner';
import Banner from '../ui/Banner';
import Pill from '../ui/Pill';
import { BrowserLiveControls, BrowserLiveTakeControl } from './BrowserLiveControls';
import useBrowserLiveInput from './useBrowserLiveInput';

const STATUS = {
  connecting: { label: 'Connecting', tone: 'muted' },
  live: { label: 'Live', tone: 'success' },
  paused: { label: 'Paused', tone: 'warning' },
  closed: { label: 'Closed', tone: 'error' },
};

const TAB_GONE = { text: 'This tab is not open in PortOS Browser. It was closed, or the browser restarted.', canReopen: true };
const BROWSER_GONE = { text: 'PortOS Browser stopped or did not answer. Launch it from the Browser page, then try again.', canRetry: true };
const NO_ACCESS = { text: 'Watching or controlling a tab needs an operator session, or a local connection when no password is set. Sign in, then try again.', canRetry: true };
const FAILED = { text: 'PortOS could not show this tab.', canRetry: true };
// Close reasons and error codes of the `browser-live:*` events.
const ENDINGS = {
  'tab-closed': TAB_GONE,
  TAB_NOT_FOUND: TAB_GONE,
  VALIDATION_ERROR: TAB_GONE,
  'browser-closed': BROWSER_GONE,
  BROWSER_UNAVAILABLE: BROWSER_GONE,
  forbidden: NO_ACCESS,
  HOST_CONTROL_FORBIDDEN: NO_ACCESS,
  replaced: { text: 'A newer live view took the place of this one. PortOS shows three at a time.', canRetry: true },
};

export function BrowserLiveStatus({ status }) {
  const { label, tone } = STATUS[status];
  return <Pill role="status" tone={tone}>{label}</Pill>;
}

/** The picture, and while `controlling` the surface that takes the mouse, touch and keys for the tab. */
function BrowserLivePicture({ view, controlling, onFocusTake }) {
  const { status, title, url, frameUrl, page, control } = view;
  const [pasting, setPasting] = useState(false);
  useEffect(() => { if (!controlling) setPasting(false); }, [controlling]);
  const input = useBrowserLiveInput({
    active: controlling && status === 'live', page, send: control.send, onPaste: () => setPasting(true),
  });
  const closePaste = () => {
    setPasting(false);
    input.fieldRef.current.focus({ preventScroll: true });
  };
  const canActivate = !controlling && status === 'live';
  const activate = () => {
    if (control.holder === 'other') onFocusTake?.();
    else control.take(false);
  };
  return (
    <>
      {controlling && (
        <BrowserLiveControls
          url={url} control={control} showKeyboard={input.showKeyboard}
          pasting={pasting} setPasting={(open) => (open ? setPasting(true) : closePaste())}
          onPasteText={(text) => { control.send(textInput(text)); closePaste(); }}
        />
      )}
      <div
        ref={input.surfaceRef}
        {...input.surfaceProps}
        className={`relative flex min-h-48 items-center justify-center overflow-hidden rounded-lg border border-port-border bg-port-card ${controlling
          ? 'touch-pinch-zoom select-none focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-port-accent' : ''}`}
      >
        {controlling && (
          // Composed text and the phone keyboard need a field with focus. The picture shows what was typed.
          <input
            ref={input.fieldRef} {...input.fieldProps} aria-label="Type into the tab" inputMode="none"
            autoComplete="off" autoCapitalize="none" spellCheck={false}
            className="pointer-events-none absolute left-0 top-0 h-px w-px opacity-0"
          />
        )}
        {frameUrl
          ? (
            <>
              <img
                ref={input.imageRef} src={frameUrl} alt={`Live picture of ${title || 'the tab'}`} draggable={false}
                className={`block h-auto max-h-[75dvh] max-w-full object-contain ${status === 'paused' ? 'opacity-50' : ''}`}
              />
              {canActivate && (
                <button
                  type="button"
                  onClick={activate}
                  aria-label={control.holder === 'other' ? 'Focus take over control' : 'Start controlling this tab'}
                  className="absolute inset-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-port-accent"
                />
              )}
            </>
          )
          : <BrailleSpinner text="Connecting to the tab" />}
      </div>
    </>
  );
}

/** Opens the closed tab's site in a new tab and shows that one. The address comes from the link that led here. */
function ReopenSite({ site, requestId, autoControl }) {
  const navigate = useNavigate();
  const location = useLocation();
  const [opening, setOpening] = useState(false);
  if (!/^https?:/.test(site ?? '') || !URL.canParse(site)) return null;
  const reopen = async () => {
    setOpening(true);
    const tab = await navigateBrowser(site).catch(() => null);
    setOpening(false);
    if (tab?.id) {
      navigate(liveTabPath(tab.id, { site, request: requestId, control: autoControl }), {
        replace: true,
        state: location.state,
      });
    }
  };
  return (
    <button type="button" onClick={reopen} disabled={opening} className="port-btn port-btn-primary">
      {opening ? 'Opening…' : `Open ${new URL(site).host} again`}
    </button>
  );
}

export function BrowserLiveView({ view, site, requestId, autoControl = false }) {
  const { status, url, title, visible, end, retry, control } = view;
  const controlling = control.holder === 'you';
  const takeRef = useSwapFocus(controlling);

  if (status === 'closed') {
    const { text, canRetry, canReopen } = ENDINGS[end] ?? FAILED;
    return (
      <div role="alert" className="mx-auto max-w-lg space-y-4 rounded-xl border border-port-border bg-port-card p-5 text-sm text-port-text">
        <p>{text}</p>
        <div className="flex flex-wrap items-center gap-3">
          {canRetry && <button type="button" onClick={retry} className="port-btn port-btn-primary">Try again</button>}
          {canReopen && <ReopenSite site={site} requestId={requestId} autoControl={autoControl} />}
          <Link to="/browser" className="text-port-accent hover:underline">Back to open pages</Link>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-3">
      <div className="min-w-0">
        <h2 className="line-clamp-2 break-words text-sm font-medium text-port-text">{title || 'Untitled tab'}</h2>
        <p className="truncate text-xs text-port-text-muted" title={url}>{url}</p>
      </div>
      {!visible && (
        <Banner
          tone="warning"
          actions={<button type="button" onClick={retry} className="port-btn port-btn-secondary">Show this tab</button>}
        >
          Another tab is in front of this one in PortOS Browser, so there is no new picture.
        </Banner>
      )}
      {!controlling && <BrowserLiveTakeControl control={control} disabled={status !== 'live'} buttonRef={takeRef} />}
      <BrowserLivePicture view={view} controlling={controlling} onFocusTake={() => takeRef.current?.focus()} />
      <p className="text-xs text-port-text-muted">
        {controlling
          ? 'The mouse and keys act in the tab while its picture has the focus ring. On a touch screen, tap to click, swipe to scroll and pinch to enlarge. Escape goes to the tab. Shift+Tab returns to these controls.'
          : 'You only watch until you control this tab. Opening this view brought the tab to the front in PortOS Browser, because Chrome sends no picture for a hidden tab. Automation that uses the front tab may be affected.'}
      </p>
    </div>
  );
}
