import PageLayout from '../components/PageLayout';
import { useState, useEffect, useRef, useCallback } from 'react';
import { useLocation, useNavigate } from '../lib/router/index.js';
import { Clock, Image, X, Code2 } from '../components/icons';
import toast from '../components/ui/Toast';
import FilePickerButton from '../components/ui/FilePickerButton';
import { getApps } from '../services/apiApps.js';
import { getAllowedCommands, executeCommand, stopCommand } from '../services/apiCommands.js';
import { createRun, stopRun } from '../services/apiRuns.js';
import { subscribeSocketEvent } from '../hooks/useSocketEvent';
import { useSocketSubscription } from '../hooks/useSocketSubscription';
import { processScreenshotUploads } from '../services/apiMedia';
import useDefaultModel, { defaultModelSelection } from '../hooks/useDefaultModel';
import { pickedSelection } from '../lib/providers/providerModels';
import useProviderModels from '../hooks/useProviderModels';
import { DefaultModelRunsOn } from '../components/models/DefaultModelWidget';
import PageHeader from '../components/PageHeader';
import useListResource from '../hooks/useListResource.js';
import useStickToBottom from '../hooks/useStickToBottom';
import ListLoadError from '../components/ui/ListLoadError';
import ContinuationBanner from '../components/runner/ContinuationBanner';
import RunPromptPreview from '../components/runner/RunPromptPreview';
import useRunPromptPreview from '../components/runner/useRunPromptPreview';
import { describeDefaultModel, describeSelection } from '../components/defaultModelLabel';

export function RunnerPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const [mode, setMode] = useState('ai'); // 'ai' or 'command'
  const [prompt, setPrompt] = useState('');
  const [command, setCommand] = useState('');
  const [selectedAppId, setSelectedAppId] = useState('');
  const [output, setOutput] = useState('');
  const [running, setRunning] = useState(false);
  const [runId, setRunId] = useState(null);
  const [commandId, setCommandId] = useState(null);
  // Latest ids, so a Stop response can tell whether the page already moved to a newer job.
  const runIdRef = useRef(null);
  const commandIdRef = useRef(null);
  runIdRef.current = runId;
  commandIdRef.current = commandId;
  const [timeoutMinutes, setTimeoutMinutes] = useState(30);
  const defaultModel = useDefaultModel();
  const selection = defaultModelSelection(defaultModel);
  const [screenshots, setScreenshots] = useState([]);
  const [continueContext, setContinueContext] = useState(null);
  const [showAllCommands, setShowAllCommands] = useState(false);
  const outputRef = useRef(null);
  const continueWorkspaceRef = useRef(location.state?.continueFrom?.workspacePath ?? null);
  // A resume runs on the resumed run's provider and model unless the user picks
  // another; the banner chip names whichever the request will carry.
  const resumePicker = useProviderModels({ allowDefault: true, silent: true, enabled: Boolean(continueContext) });
  const { setSelectedProviderId: setResumeProvider, setSelectedModel: setResumeModel } = resumePicker;
  // Seed once per resumed run: the setters change identity when the provider
  // list loads, and that must not undo a choice the user already made.
  const seededContextRef = useRef(null);
  useEffect(() => {
    if (!continueContext?.providerId || seededContextRef.current === continueContext) return;
    seededContextRef.current = continueContext;
    setResumeProvider(continueContext.providerId);
    setResumeModel(continueContext.model || '');
  }, [continueContext, setResumeProvider, setResumeModel]);
  const resuming = Boolean(continueContext && resumePicker.selectedProviderId);
  const runSelection = resuming
    ? { providerId: resumePicker.selectedProviderId, model: resumePicker.selectedModel }
    : selection;
  const resumeProvider = resumePicker.providers.find(p => p.id === resumePicker.selectedProviderId);
  const resumeRunsOn = describeSelection({
    providerName: resumeProvider?.name
      || (resumePicker.selectedProviderId === continueContext?.providerId ? continueContext?.providerName : '')
      || resumePicker.selectedProviderId,
    model: resumePicker.selectedModel || resumeProvider?.defaultModel,
  });
  const instructions = prompt.trim();
  const screenshotPaths = screenshots.map(s => s.path);
  const promptPreview = useRunPromptPreview({
    runId: continueContext?.runId,
    instructions,
    providerId: runSelection.providerId,
    model: runSelection.model,
    screenshots: screenshotPaths,
    systemDefaultKey: `${defaultModel.providerId}:${defaultModel.model}`,
  });
  // Only a ready preview describes the current inputs; a stale one never
  // decides whether Run is allowed. A failed preview does not block.
  const runBlocked = promptPreview.status === 'loading' || Boolean(promptPreview.preview?.overLimit);

  const fetchApps = useCallback(async () => {
    const list = await getApps({ silent: true, view: 'picker' });
    return (Array.isArray(list) ? list : []).filter(a => a.id !== 'portos-autofixer');
  }, []);
  const appsResource = useListResource(fetchApps);
  const { items: apps, state: appsState, error: appsError, retry: retryApps } = appsResource;

  const fetchAllowedCommands = useCallback(async () => {
    const list = await getAllowedCommands({ silent: true });
    return Array.isArray(list) ? list : [];
  }, []);
  const allowedCommandsResource = useListResource(fetchAllowedCommands);
  const {
    items: allowedCommands,
    state: allowedCommandsState,
    error: allowedCommandsError,
    retry: retryAllowedCommands,
  } = allowedCommandsResource;

  // Get the selected app's repoPath
  const selectedApp = apps.find(a => a.id === selectedAppId);
  const workspacePath = selectedApp?.repoPath || '';

  // Handle continuation context from navigation — store continueFrom and clear location state once
  useEffect(() => {
    const continueFrom = location.state?.continueFrom;
    if (continueFrom) {
      setContinueContext(continueFrom);
      // Clear location state to prevent re-triggering on refresh
      navigate(location.pathname, { replace: true, state: null });
    }
  }, [location.state, navigate]);

  useEffect(() => {
    if (appsState !== 'ready') return;
    // Set workspace: prefer continuation context (stored in ref), then PortOS, then first app
    setSelectedAppId(prev => {
      if (prev) return prev;
      if (continueWorkspaceRef.current) {
        const continueApp = apps.find(a => a.repoPath === continueWorkspaceRef.current);
        if (continueApp) return continueApp.id;
      }
      const portosApp = apps.find(a => a.name === 'PortOS');
      if (portosApp) return portosApp.id;
      return apps.length > 0 ? apps[0].id : prev;
    });
  }, [apps, appsState]);

  useStickToBottom(outputRef, { revision: output });

  // Subscribe to run output
  useEffect(() => {
    if (!runId) return;

    const handleData = (data) => {
      setOutput(prev => prev + data);
    };

    const handleComplete = (metadata) => {
      setRunning(false);
      setRunId(null);
      const status = metadata.success ? '✓ Completed' : `✗ Failed (${metadata.error || 'unknown error'})`;
      setOutput(prev => prev + `\n\n--- ${status} (${Math.round(metadata.duration / 1000)}s) ---\n`);
    };

    const stopRunIdData = subscribeSocketEvent(`run:${runId}:data`, handleData);
    const stopRunIdComplete = subscribeSocketEvent(`run:${runId}:complete`, handleComplete);

    return () => {
      stopRunIdData();
      stopRunIdComplete();
    };
  }, [runId]);

  // Command output is only broadcast to subscribed sockets (#12019).
  useSocketSubscription('command');

  // Subscribe to command output
  useEffect(() => {
    if (!commandId) return;

    const handleData = ({ data }) => {
      setOutput(prev => prev + data);
    };

    const handleComplete = (result) => {
      setRunning(false);
      setCommandId(null);
      setOutput(prev => prev + `\n--- Command finished (exit code: ${result.exitCode}) ---\n`);
    };

    const stopCommandIdData = subscribeSocketEvent(`command:${commandId}:data`, handleData);
    const stopCommandIdComplete = subscribeSocketEvent(`command:${commandId}:complete`, handleComplete);

    return () => {
      stopCommandIdData();
      stopCommandIdComplete();
    };
  }, [commandId]);

  const handleRunAI = async () => {
    if (!instructions || runBlocked) return;

    setOutput('');
    setRunning(true);

    // A continuation sends only the run reference and the new instructions; the
    // server assembles the prompt with the builder the banner previews.
    const result = await createRun({
      ...pickedSelection(runSelection),
      prompt: instructions,
      ...(continueContext?.runId ? { continueFromRunId: continueContext.runId } : {}),
      workspacePath: workspacePath || undefined,
      // Take the name from the app that is actually selected, not from a
      // reverse lookup by repoPath. When the selected app's Repository Path is
      // unset, `workspacePath` is '' and the lookup matched some *other*
      // pathless app (or nothing) — so the server saw no workspace at all and
      // ran in the PortOS directory instead of rejecting the misconfigured app
      // it was pointed at (#3180).
      workspaceName: selectedApp?.name,
      timeout: timeoutMinutes * 60 * 1000, // Convert minutes to milliseconds
      screenshots: screenshotPaths
    }, { silent: true }).catch(err => ({ error: err.message }));

    if (result.error) {
      setOutput(`Error: ${result.error}`);
      setRunning(false);
      return;
    }

    // Clear continuation context after running
    setContinueContext(null);
    setRunId(result.runId);
  };

  const handleRunCommand = async () => {
    if (!command.trim()) return;

    setOutput('');
    setRunning(true);

    const result = await executeCommand(command, workspacePath || undefined, { silent: true })
      .catch(err => ({ error: err.message }));

    if (result.error) {
      setOutput(`Error: ${result.error}`);
      setRunning(false);
      return;
    }

    setCommandId(result.commandId);
  };

  const handleStop = async () => {
    // A 404 means the run is no longer active (e.g. the server restarted mid-run), so
    // no completion event will ever arrive: return the page to idle. Any other failure
    // leaves the job running, so keep Stop available and show the server's message.
    const stoppingRunId = runId;
    const stoppingCommandId = stoppingRunId ? null : commandId;
    if (!stoppingRunId && !stoppingCommandId) return;
    const failure = await (stoppingRunId ? stopRun(stoppingRunId, { silent: true }) : stopCommand(stoppingCommandId, { silent: true }))
      .then(() => null, err => err);
    // The page may have moved on to a newer job while the request was in flight.
    if (runIdRef.current !== stoppingRunId || commandIdRef.current !== stoppingCommandId) return;
    const gone = failure?.status === 404;
    if (failure && !gone) {
      setOutput(prev => (prev ? `${prev}\n${failure.message}` : failure.message));
      return;
    }
    setRunning(false);
    setRunId(null);
    setCommandId(null);
    if (gone) setOutput(prev => (prev ? `${prev}\nRun was no longer active` : 'Run was no longer active'));
  };

  const handleFileSelect = async (e) => {
    await processScreenshotUploads(e.target.files, {
      onSuccess: (fileInfo) => setScreenshots(prev => [...prev, fileInfo]),
      onError: (msg) => toast.error(msg)
    });
  };

  const removeScreenshot = (id) => {
    setScreenshots(prev => prev.filter(s => s.id !== id));
  };

  return (
    <PageLayout header={<PageHeader
        icon={Code2}
        title="Code Runner"
        subtitle="Execute AI assistant tasks and shell commands across workspaces"
      />}>
      <div className="space-y-6">

      {/* Continuation Context Banner */}
      {mode === 'ai' && continueContext && (
        <ContinuationBanner
          context={continueContext}
          instructions={instructions}
          runsOn={resuming ? resumeRunsOn : describeDefaultModel(defaultModel)}
          picker={resumePicker}
          preview={promptPreview}
          onDismiss={() => setContinueContext(null)}
        />
      )}

      {/* Mode Toggle */}
      <div className="flex gap-2">
        <button
          type="button"
          onClick={() => setMode('ai')}
          disabled={running}
          aria-pressed={mode === 'ai'}
          className={`px-4 py-2 rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
            mode === 'ai' ? 'bg-port-accent text-port-on-accent' : 'bg-port-card text-port-text-muted hover:text-port-text'
          }`}
        >
          AI Assistant
        </button>
        <button
          type="button"
          onClick={() => setMode('command')}
          disabled={running}
          aria-pressed={mode === 'command'}
          className={`px-4 py-2 rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
            mode === 'command' ? 'bg-port-accent text-port-on-accent' : 'bg-port-card text-port-text-muted hover:text-port-text'
          }`}
        >
          Shell Command
        </button>
      </div>

      {/* Configuration Row */}
      <div className="flex flex-wrap gap-3">
        {/* Workspace */}
        {appsState === 'error' && (
          <ListLoadError what="workspaces" error={appsError} onRetry={retryApps} />
        )}
        {appsState !== 'error' && (
          <select
            aria-label="Workspace"
            value={selectedAppId}
            onChange={(e) => setSelectedAppId(e.target.value)}
            className="px-3 py-2 bg-port-bg border border-port-border rounded-lg text-port-text text-sm"
          >
            {appsState === 'loading' && (
              <option value="" disabled>Loading workspaces…</option>
            )}
            {appsState === 'ready' && apps.length === 0 && (
              <option value="">No workspaces found</option>
            )}
            {apps.map(app => (
              <option key={app.id} value={app.id}>{app.name}</option>
            ))}
          </select>
        )}

        {mode === 'ai' && (
          <>
            {/* A resume names and picks its model in the banner instead. */}
            {!resuming && <DefaultModelRunsOn />}

            {/* Timeout */}
            <div className="flex items-center gap-2">
              <Clock size={16} className="text-port-text-muted" />
              <select
                aria-label="Timeout"
                value={timeoutMinutes}
                onChange={(e) => setTimeoutMinutes(Number(e.target.value))}
                className="px-3 py-2 bg-port-bg border border-port-border rounded-lg text-port-text text-sm"
              >
                <option value={5}>5 min</option>
                <option value={15}>15 min</option>
                <option value={30}>30 min</option>
                <option value={60}>60 min</option>
              </select>
            </div>

            {/* Screenshot Upload */}
            <FilePickerButton
              accept="image/*"
              multiple
              onChange={handleFileSelect}
              ariaLabel="Add screenshots"
              className="flex items-center gap-2 px-3 py-2 bg-port-bg border border-port-border rounded-lg text-port-text-muted hover:text-port-text text-sm"
            >
              <Image size={16} />
              Add Screenshot
            </FilePickerButton>
          </>
        )}
      </div>

      {/* Screenshot Previews */}
      {mode === 'ai' && screenshots.length > 0 && (
        <div className="flex gap-2 flex-wrap">
          {screenshots.map(s => (
            <div key={s.id} className="relative group">
              <img
                src={s.preview}
                alt={s.filename}
                className="w-20 h-20 object-cover rounded-lg border border-port-border"
              />
              <button
                aria-label="Remove screenshot"
                onClick={() => removeScreenshot(s.id)}
                className="port-hit-target-24 absolute -top-2 -right-2 w-5 h-5 pointer-coarse:-top-3 pointer-coarse:-right-3 pointer-coarse:w-11 pointer-coarse:h-11 flex items-center justify-center opacity-100 [@media(hover:hover)]:sm:opacity-0 sm:group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity"
              >
                <span className="flex w-5 h-5 bg-port-error rounded-full items-center justify-center"><X size={12} aria-hidden="true" /></span>
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Input Area */}
      {mode === 'ai' ? (
        <div className="flex flex-col sm:flex-row gap-2">
          <textarea
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            aria-label="AI prompt"
            placeholder="Describe what you want the AI to do..."
            rows={3}
            className="flex-1 px-3 sm:px-4 py-3 bg-port-bg border border-port-border rounded-lg text-port-text focus:border-port-accent focus:outline-hidden resize-none text-base sm:text-sm"
          />
          {running ? (
            <button
              onClick={handleStop}
              className="px-6 py-3 bg-port-error hover:bg-port-error/80 text-port-on-error rounded-lg transition-colors"
            >
              Stop
            </button>
          ) : (
            <button
              onClick={handleRunAI}
              disabled={!instructions || runBlocked}
              className="px-6 py-3 bg-port-success hover:bg-port-success/80 text-port-on-success rounded-lg transition-colors disabled:opacity-50"
            >
              Run
            </button>
          )}
        </div>
      ) : (
        <>
          <div className="flex flex-col sm:flex-row gap-2">
            <input
              type="text"
              value={command}
              onChange={(e) => setCommand(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && !running && handleRunCommand()}
              aria-label="Command to run"
              placeholder="Enter command (e.g., npm run build)"
              className="flex-1 px-3 sm:px-4 py-3 bg-port-bg border border-port-border rounded-lg text-port-text font-mono focus:border-port-accent focus:outline-hidden text-base sm:text-sm"
            />
            {running ? (
              <button
                onClick={handleStop}
                className="px-6 py-3 bg-port-error hover:bg-port-error/80 text-port-on-error rounded-lg transition-colors"
              >
                Stop
              </button>
            ) : (
              <button
                onClick={handleRunCommand}
                disabled={!command.trim()}
                className="px-6 py-3 bg-port-success hover:bg-port-success/80 text-port-on-success rounded-lg transition-colors disabled:opacity-50"
              >
                Run
              </button>
            )}
          </div>
          {allowedCommandsState === 'error' && (
            <ListLoadError what="allowed commands" error={allowedCommandsError} onRetry={retryAllowedCommands} />
          )}
          {allowedCommandsState === 'ready' && (
            <div className="text-xs text-port-text-subtle break-words">
              {allowedCommands.length === 0 ? (
                'No allowed commands configured'
              ) : (
                <>
                  {`Allowed: ${(showAllCommands ? allowedCommands : allowedCommands.slice(0, 10)).join(', ')}`}
                  {allowedCommands.length > 10 && (
                    <>
                      {' '}
                      <button
                        type="button"
                        onClick={() => setShowAllCommands(prev => !prev)}
                        aria-expanded={showAllCommands}
                        className="text-port-accent hover:underline"
                      >
                        {showAllCommands ? 'Show fewer' : `+${allowedCommands.length - 10} more`}
                      </button>
                    </>
                  )}
                </>
              )}
            </div>
          )}
        </>
      )}

      {mode === 'ai' && !continueContext && screenshots.length > 0 && (
        <RunPromptPreview instructions={instructions} preview={promptPreview} />
      )}

      {/* Output */}
      <div className="space-y-1">
        <div className="text-xs text-port-text-subtle">Output:</div>
        <div
          ref={outputRef}
          data-scroll-restore="off"
          className="bg-port-bg border border-port-border rounded-lg p-3 sm:p-4 h-64 sm:h-80 overflow-auto font-mono text-xs sm:text-sm"
        >
          {output ? (
            <pre className="text-port-text whitespace-pre-wrap break-all">{output}</pre>
          ) : running ? (
            <div role="status" className="text-port-text-muted">
              {mode === 'ai' ? 'Running AI task…' : 'Running command…'}
            </div>
          ) : (
            <div className="text-port-text-subtle">Output will appear here...</div>
          )}
        </div>
      </div>
      </div>
    </PageLayout>
  );
}

export default RunnerPage;
