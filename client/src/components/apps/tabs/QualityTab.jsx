import { useCallback, useState } from 'react';
import { getApp } from '../../../services/apiApps.js';
import { useSocketResource } from '../../../hooks/useSocketResource';
import BrailleSpinner from '../../BrailleSpinner';
import ListLoadError from '../../ui/ListLoadError';
import AppQuality from '../AppQuality';

// A renewed tracker read can raise a score; a failed one cannot, and reading again would only repeat it.
const QUALITY_EVENTS = ['apps:changed', 'app:lane-health'];

/**
 * Reads the scores itself: they include paired machines, so the read waits for
 * one that does not answer, and the rest of the app page must not.
 */
export default function QualityTab({ app }) {
  const [retrying, setRetrying] = useState(false);
  const readQuality = useCallback(
    () => getApp(app.id, { includeQuality: true, silent: true }).then(({ quality = null }) => ({ quality })),
    [app.id],
  );
  const { data, error, refetch } = useSocketResource(readQuality, {
    events: QUALITY_EVENTS,
    resourceKey: app.id,
    matchesEvent: change => change?.action !== 'delete' && change?.data?.available !== false
      && (change?.appId == null || change.appId === app.id),
  });
  const retry = async () => {
    setRetrying(true);
    await refetch();
    setRetrying(false);
  };

  return (
    <div className="w-full min-w-0 space-y-3">
      {error && <ListLoadError what="quality scores" error={error} onRetry={retry} retrying={retrying} />}
      {!data && !error && <BrailleSpinner text="Loading quality scores" />}
      {data && <AppQuality app={{ ...app, quality: data.quality }} detail onRefresh={refetch} />}
    </div>
  );
}
