/**
 * Live automation optimizer state (settings, maintainer, app scope, change log) with a toasting settings save.
 *
 * Reads once, then reconciles on `cos:automation-optimizer:changed`, so a plan the optimizer agent
 * submits appears on every open surface without a refetch timer. Each own mutation applies its
 * response immediately.
 */

import { useCallback } from 'react';
import toast from '../components/ui/Toast';
import { getAutomationOptimizer, updateAutomationOptimizerSettings } from '../services/apiAgents.js';
import { useSocketResource } from './useSocketResource';

const EVENTS = ['cos:automation-optimizer:changed'];

export function useAutomationOptimizer() {
  const { data, updateData, loading, error, refetch } = useSocketResource(
    () => getAutomationOptimizer({ silent: true }),
    { namespace: 'cos', events: EVENTS }
  );

  const saveSettings = useCallback(async (patch, successMessage = 'Optimizer settings saved') => {
    const next = await updateAutomationOptimizerSettings(patch, { silent: true }).catch(err => {
      toast.error(err.message);
      return null;
    });
    if (!next) return false;
    updateData(next);
    toast.success(successMessage);
    return true;
  }, [updateData]);

  // A run mutation answers with the updated run; splice it in place.
  const replaceRun = useCallback((run) => {
    if (!run?.id) return;
    updateData(prev => (prev ? { ...prev, runs: prev.runs.map(entry => (entry.id === run.id ? run : entry)) } : prev));
  }, [updateData]);

  return { state: data, loading, error, refetch, saveSettings, replaceRun };
}
