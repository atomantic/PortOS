import PageHeader from '../components/PageHeader';
import PageLayout from '../components/PageLayout';
import BrowserHelpRequest from '../components/browser/BrowserHelpRequest';
import { BrowserLiveStatus, BrowserLiveView } from '../components/browser/BrowserLiveView';
import { ArrowLeft, Monitor } from '../components/icons';
import useBrowserLiveView from '../hooks/useBrowserLiveView';
import { Link, useParams, useSearchParams } from '../lib/router/index.js';

export default function BrowserLivePage() {
  const { targetId } = useParams();
  const [query] = useSearchParams();
  const view = useBrowserLiveView(targetId);
  // A site opened again is in a new tab. Its help request still names the first one.
  const requestId = query.get('request') || targetId;

  return (
    <PageLayout
      header={(
        <PageHeader
          leading={(
            <Link to="/browser" className="inline-flex min-h-11 shrink-0 items-center gap-1 text-xs text-port-text-muted hover:text-port-text">
              <ArrowLeft size={14} /> Browser
            </Link>
          )}
          icon={Monitor}
          title="Live tab"
          actions={<BrowserLiveStatus status={view.status} />}
        />
      )}
    >
      <BrowserHelpRequest key={requestId} targetId={requestId} />
      <BrowserLiveView view={view} site={query.get('site')} requestId={requestId} />
    </PageLayout>
  );
}
