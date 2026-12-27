/**
 * The shared Vivix model list and A/W credit balances for a picker, plus a Refresh action.
 */

import { useCallback, useEffect, useState } from 'react';
import { getVivixCatalogSnapshot, loadVivixCatalog, subscribeVivixCatalog } from '../services/apiVivixCatalog.js';

export function useVivixCatalog() {
  const [catalog, setCatalog] = useState(getVivixCatalogSnapshot);
  const [refreshing, setRefreshing] = useState(false);
  useEffect(() => {
    const unsubscribe = subscribeVivixCatalog(() => setCatalog(getVivixCatalogSnapshot()));
    setCatalog(getVivixCatalogSnapshot());
    void loadVivixCatalog();
    return unsubscribe;
  }, []);
  const refresh = useCallback(() => {
    setRefreshing(true);
    return loadVivixCatalog({ refresh: true }).finally(() => setRefreshing(false));
  }, []);
  return { catalog, refresh, refreshing };
}
