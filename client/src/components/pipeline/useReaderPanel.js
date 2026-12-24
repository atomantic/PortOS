/**
 * Reader-panel snapshot (four personas + mined disagreements) + convene lifecycle (load, re-attach,
 * per-persona SSE, run/cancel, reload).
 *
 * Use when: The Reader Map page's Reader Panel tab (#2170).
 */

import {
  getReaderPanel,
  getReaderPanelStatus,
  runReaderPanel,
  cancelReaderPanel,
  readerPanelSseUrl,
} from '../../services/apiPipeline.js';
import { useSeriesSnapshotRun } from '../../hooks/useSeriesSnapshotRun';

const READER_PANEL_CONFIG = {
  fetchSnapshot: getReaderPanel,
  fetchStatus: getReaderPanelStatus,
  startRun: runReaderPanel,
  cancelRun: cancelReaderPanel,
  sseUrlBuilder: readerPanelSseUrl,
  startPayload: {},
  startErrorMessage: 'Failed to convene panel',
};

/**
 * Owns the reader-panel snapshot for a series plus the convene lifecycle:
 * initial load, re-attach to an in-flight run on (re)mount, per-persona SSE
 * progress, run/cancel, and a reload when the run ends.
 *
 * Returns the stored `panel` (personas[] + mined disagreements), `loadError` (a failed
 * read, distinct from a successful empty panel), the run state
 * (`running`/`starting`/`progressText`), and `reload`/`convene`/`cancel`.
 */
export function useReaderPanel(seriesId) {
  const {
    data: panel, loading, loadError, reload, running, starting, latest, start: convene, cancel,
  } = useSeriesSnapshotRun(seriesId, READER_PANEL_CONFIG);

  const progressText = running
    ? (latest?.label ? `${latest.label}… (${latest.done || 0}/${latest.total || 4})` : 'Convening panel…')
    : null;

  return { panel, loading, loadError, reload, running, starting, convene, cancel, progressText };
}
