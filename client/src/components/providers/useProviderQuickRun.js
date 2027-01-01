import { useCallback, useEffect, useRef, useState } from 'react';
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
    const list = await getApps({ silent: true, view: 'picker' });
    return Array.isArray(list) ? list : [];
  }, []);
  const appsResource = useListResource(loadApps);
  const { items: apps, state: appsState, error: appsError, retry: retryApps } = appsResource;
  const [activeRun, setActiveRun] = useState(null);
  const [runOutput, setRunOutput] = useState('');
  // Short state for the panel's live status line; the streamed output stays in runOutput.
  const [runStatus, setRunStatus] = useState(null);
  // The completion event of a stopped run can arrive before the stop response, and it reports a failure.
  const stoppingRun = useRef(null);

  useEffect(() => {
    if (!activeRun) return;

    const handleData = (data) => {
      setRunOutput(prev => prev + data);
    };

    const handleComplete = (metadata) => {
      setActiveRun(null);
      if (stoppingRun.current === activeRun) setRunStatus('stopped');
      else setRunStatus(metadata?.success === false ? 'failed' : 'finished');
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
    setRunStatus('starting');
    const workspace = apps.find(a => a.id === selectedWorkspace);

    const result = await createRun({
      providerId: runProviderId,
      prompt: runPrompt,
      workspacePath: workspace?.repoPath,
      workspaceName: workspace?.name,
    }, { silent: true }).catch(err => ({ error: err.message }));

    if (result.error) {
      setRunOutput(`Error: ${result.error}`);
      setRunStatus('failed');
      return;
    }

    setRunStatus('running');
    setActiveRun(result.runId);
  });

  const handleStopRun = async () => {
    if (!activeRun) return;
    stoppingRun.current = activeRun;
    try {
      await stopRun(activeRun);
    } catch {
      stoppingRun.current = null;
      return; // apiCore already reported the failure.
    }
    setActiveRun(null);
    setRunStatus('stopped');
  };

  return {
    showRunPanel, setShowRunPanel, apps, appsState, appsError, retryApps, selectedWorkspace, setSelectedWorkspace,
    runPrompt, setRunPrompt, activeRun, runOutput, runStatus, runProviderIsTui: isTuiProvider(runProvider),
    runProviderId, setRunProviderId: setPickedProviderId,
    onExecuteRun: handleExecuteRun, startingRun, onStopRun: handleStopRun,
  };
}
