/**
 * Pipeline series for the Create > Pipeline grandchildren (built on `useFocusRefreshedList`, reloads
 * on `pipeline-series:changed`).
 *
 * Use when: The sidebar pipeline-series section.
 */

import { listPipelineSeriesNames } from '../services/apiNavNames.js';
import { useFocusRefreshedList } from '../hooks/useFocusRefreshedList.js';

const SERIES_EVENTS = ['pipeline-series:changed'];

export function useSidebarSeries(enabled = true) {
  return useFocusRefreshedList(listPipelineSeriesNames, 'pipeline-series', SERIES_EVENTS, enabled);
}
