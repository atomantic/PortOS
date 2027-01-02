import PageHeader from '../components/PageHeader';
import PageLayout from '../components/PageLayout';
import BrowserHelpRequest from '../components/browser/BrowserHelpRequest';
import { BrowserLiveStatus, BrowserLiveView } from '../components/browser/BrowserLiveView';
import { ArrowLeft, Monitor } from '../components/icons';
import useBrowserLiveView from '../hooks/useBrowserLiveView';
import { BackLink, useLocation, useParams, useSearchParams } from '../lib/router/index.js';

const hasUnsafeReturnChars = (value) => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x5c) return true;
  }
  return false;
};

const normalizeSafeReturnPath = (value) => {
  if (typeof value !== 'string' || !value.startsWith('/') || hasUnsafeReturnChars(value)) return null;
  const baseOrigin = typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
    ? window.location.origin
    : 'http://localhost';
  let parsed;
  try {
    parsed = new URL(value, baseOrigin);
  } catch {
    return null;
  }
  if (parsed.origin !== baseOrigin || !parsed.pathname.startsWith('/') || parsed.pathname.startsWith('//')) return null;
  const lowerPath = parsed.pathname.toLowerCase();
  if (lowerPath === '/browser/live' || lowerPath.startsWith('/browser/live/')) return null;
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
};

export default function BrowserLivePage() {
  const { targetId } = useParams();
  const [query] = useSearchParams();
  const location = useLocation();
  const autoControl = query.get('control') === '1';
  const view = useBrowserLiveView(targetId, { autoControl });
  // A site opened again is in a new tab. Its help request still names the first one.
  const requestId = query.get('request') || targetId;
  const returnTo = normalizeSafeReturnPath(location.state?.returnTo);
  const backTo = returnTo || '/browser';
  const backLabel = returnTo && returnTo !== '/browser' ? 'Back' : 'Browser';

  return (
    <PageLayout
      header={(
        <PageHeader
          leading={(
            <BackLink to={backTo} className="inline-flex min-h-11 shrink-0 items-center gap-1 text-xs text-port-text-muted hover:text-port-text">
              <ArrowLeft size={14} /> {backLabel}
            </BackLink>
          )}
          icon={Monitor}
          title="Live tab"
          actions={<BrowserLiveStatus status={view.status} />}
        />
      )}
    >
      <BrowserHelpRequest key={requestId} targetId={requestId} control={view.control} />
      <BrowserLiveView view={view} site={query.get('site')} requestId={requestId} autoControl={autoControl} />
    </PageLayout>
  );
}
