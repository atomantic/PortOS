import { useCallback, useEffect, useRef, useState } from 'react';
import ModelsPanel from './ModelsPanel.jsx';
import ListLoadError from '../ui/ListLoadError.jsx';
import { getTrackedModelInventory } from '../../services/apiSystem.js';
import { useSystemResourceReport } from '../../hooks/useSystemResourceReport.js';

/**
 * Models → Status: what is resident right now, plus what is on disk.
 *
 * The page opens on the MANIFEST, the record the server keeps as models are
 * installed and deleted, because the scan behind it walks every model store and
 * is slow. A record that no scan has verified (`reconciledAt: null`) only holds
 * models PortOS downloaded itself, so the page then runs the scan once. A
 * finished scan sets `reconciledAt`, and later visits are instant again.
 */
export default function ModelStatusTab() {
  const { report, setReport, loading, runReport, cleanup } = useSystemResourceReport();
  const [record, setRecord] = useState({ loading: true, error: null });
  const readId = useRef(0);

  const readRecord = useCallback(() => {
    const id = ++readId.current;
    setRecord((previous) => ({ ...previous, loading: true }));
    getTrackedModelInventory({ silent: true }).then(
      (tracked) => {
        if (id !== readId.current) return;
        setRecord({ loading: false, error: null });
        const verified = Boolean(tracked?.reconciledAt);
        // A scan read the disk itself and must never be replaced by the cheaper record.
        if (verified || tracked?.models?.downloaded?.length) setReport((previous) => previous ?? tracked);
        if (!verified) runReport();
      },
      (error) => { if (id === readId.current) setRecord({ loading: false, error }); },
    );
  }, [runReport, setReport]);

  useEffect(() => {
    readRecord();
    return () => { readId.current += 1; };
  }, [readRecord]);

  return (
    <ModelsPanel
      report={report}
      loading={loading}
      initializing={record.loading && !record.error}
      loadError={record.error && !report && !loading
        ? <ListLoadError what="the list of downloaded models" error={record.error} onRetry={readRecord} retrying={record.loading} />
        : null}
      onRunReport={runReport}
      cleanup={cleanup}
    />
  );
}
