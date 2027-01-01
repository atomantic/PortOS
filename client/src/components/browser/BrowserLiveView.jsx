import { Link } from '../../lib/router/index.js';
import BrailleSpinner from '../BrailleSpinner';
import Banner from '../ui/Banner';
import Pill from '../ui/Pill';

const STATUS = {
  connecting: { label: 'Connecting', tone: 'muted' },
  live: { label: 'Live', tone: 'success' },
  paused: { label: 'Paused', tone: 'warning' },
  closed: { label: 'Closed', tone: 'error' },
};

const TAB_GONE = { text: 'This tab is not open in PortOS Browser. It was closed, or the browser restarted.' };
const BROWSER_GONE = { text: 'PortOS Browser stopped or did not answer. Launch it from the Browser page, then try again.', canRetry: true };
const NO_ACCESS = { text: 'Watching a tab needs an operator session, or a local connection when no password is set. Sign in, then try again.', canRetry: true };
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

export function BrowserLiveView({ view }) {
  const { status, url, title, visible, frameUrl, end, retry } = view;

  if (status === 'closed') {
    const { text, canRetry } = ENDINGS[end] ?? FAILED;
    return (
      <div role="alert" className="mx-auto max-w-lg space-y-4 rounded-xl border border-port-border bg-port-card p-5 text-sm text-port-text">
        <p>{text}</p>
        <div className="flex flex-wrap items-center gap-3">
          {canRetry && <button type="button" onClick={retry} className="port-btn port-btn-primary">Try again</button>}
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
      <div className="flex min-h-48 items-center justify-center overflow-hidden rounded-lg border border-port-border bg-port-card">
        {frameUrl
          ? <img src={frameUrl} alt={`Live picture of ${title || 'the tab'}`} className={`block h-auto max-w-full ${status === 'paused' ? 'opacity-50' : ''}`} />
          : <BrailleSpinner text="Connecting to the tab" />}
      </div>
      <p className="text-xs text-port-text-muted">
        You can watch this tab but not control it. Opening this view brought the tab to the front in PortOS Browser,
        because Chrome sends no picture for a hidden tab. Automation that uses the front tab may be affected.
      </p>
    </div>
  );
}
