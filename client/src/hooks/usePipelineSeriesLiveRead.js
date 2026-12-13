/**
 * Re-reads a Pipeline series and its issues when `pipeline-series:changed` names it (coalesced).
 *
 * One read in flight plus one trailing, a response for a series the host has since left is dropped,
 * and a socket gap re-reads once on reconnect. The host applies the series through
 * `updateSeriesFromServer` (keeps pending bible edits) and the issues through `handleIssuesUpdate`.
 * Use when: A page embeds `<ArcCanvas>` and must show episodes another writer added or changed.
 */

import { useCallback, useEffect, useRef } from 'react';
import { getPipelineSeries, listPipelineIssues } from '../services/apiPipeline.js';
import { useSocketEvent } from './useSocketEvent';

export function usePipelineSeriesLiveRead({ seriesId, enabled, onSeries, onIssues }) {
  const seriesIdRef = useRef(seriesId);
  seriesIdRef.current = seriesId;
  const handlersRef = useRef({ onSeries, onIssues });
  handlersRef.current = { onSeries, onIssues };
  const readRef = useRef({ inFlight: false, trailing: false });
  // A new state object per series so a read still running for the previous one
  // cannot hold the new series' trailing read hostage.
  useEffect(() => { readRef.current = { inFlight: false, trailing: false }; }, [seriesId]);

  const read = useCallback(() => {
    const state = readRef.current;
    if (state.inFlight) { state.trailing = true; return; }
    state.inFlight = true;
    const forSeries = seriesIdRef.current;
    Promise.all([
      getPipelineSeries(forSeries, { silent: true }),
      listPipelineIssues(forSeries, { silent: true }),
    ])
      .then(([series, issues]) => {
        if (seriesIdRef.current !== forSeries) return;
        if (series) handlersRef.current.onSeries(series);
        if (Array.isArray(issues)) handlersRef.current.onIssues(issues);
      })
      .catch(() => null)
      .finally(() => {
        state.inFlight = false;
        if (state.trailing && readRef.current === state) {
          state.trailing = false;
          read();
        }
      });
  }, []);

  useSocketEvent('pipeline-series:changed', (payload) => {
    if (seriesIdRef.current && payload?.id === seriesIdRef.current) read();
  }, { enabled: enabled && !!seriesId, reconcile: read });
}
