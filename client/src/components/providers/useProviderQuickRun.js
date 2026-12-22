import { useCallback, useEffect, useState } from 'react';
import { getApps } from '../../services/apiApps.js';
import { createRun, stopRun } from '../../services/apiRuns.js';
import { subscribeSocketEvent } from '../../hooks/useSocketEvent';
import useListResource from '../../hooks/useListResource.js';
import { useAsyncAction } from '../../hooks/useAsyncAction';
import { isTuiProvider } from '../../lib/providers/providerTypes';

export default function useProviderQuickRun(providers, activeProviderId) {
  // null follows the system default. A pick stays local to this panel: only
  // "Set as system default" may change the default.
  const [pickedProviderId, setPickedProviderId] = useState(null);
  // A pick that has since been deleted falls back to the default.
  const runProviderId = providers.some(p => p.id === pickedProviderId) ? pickedProviderId : activeProviderId;
  const runProvider = providers.find(p => p.id === runProviderId);
  const [showRunPanel, setShowRunPanel] = useState(false);
  const [runPrompt, setRunPrompt] = useState('');
  const [selectedWorkspace, setSelectedWorkspace] = useState('');
  const loadApps = useCallback(async () => {
    const list = await getApps({ silent: true });
    return Array.isArray(list) ? list : [];
  }, []);
  const appsResource = useListResource(loadApps);
  const { items: apps, state: appsState, error: appsError, retry: retryApps } = appsResource;
  const [activeRun, setActiveRun] = useState(null);
  const [runOutput, setRunOutput] = useState('');

  useEffect(() => {
    if (!activeRun) return;

    const handleData = (data) => {
      setRunOutput(prev => prev + data);
    };

    const handleComplete = (_metadata) => {
      setActiveRun(null);
    };

    const stopActiveRunData = subscribeSocketEvent(`run:${activeRun}:data`, handleData);
    const stopActiveRunComplete = subscribeSocketEvent(`run:${activeRun}:complete`, handleComplete);

    return () => {
      stopActiveRunData();
      stopActiveRunComplete();
    };
  }, [activeRun]);

  const [handleExecuteRun, startingRun] = useAsyncAction(async () => {
    if (!runPrompt.trim() || !runProviderId) return;

    setRunOutput('');
    const workspace = apps.find(a => a.id === selectedWorkspace);

    const result = await createRun({
      providerId: runProviderId,
      prompt: runPrompt,
      workspacePath: workspace?.repoPath,
      workspaceName: workspace?.name,
    }, { silent: true }).catch(err => ({ error: err.message }));

    if (result.error) {
      setRunOutput(`Error: ${result.error}`);
      return;
    }

    setActiveRun(result.runId);
  });

  const handleStopRun = async () => {
    if (activeRun) {
      await stopRun(activeRun);
      setActiveRun(null);
    }
  };

  return {
    showRunPanel, setShowRunPanel, apps, appsState, appsError, retryApps, selectedWorkspace, setSelectedWorkspace,
    runPrompt, setRunPrompt, activeRun, runOutput, runProviderIsTui: isTuiProvider(runProvider),
    runProviderId, setRunProviderId: setPickedProviderId,
    onExecuteRun: handleExecuteRun, startingRun, onStopRun: handleStopRun,
  };
}
