import { useState, useEffect, useRef } from 'react';
import { useNavigate } from '../lib/router/index.js';
import { io } from '../../../server/lib/realtime/client.js';
import { CheckCircle, Circle, Loader, AlertCircle, Play, Wrench } from '../components/icons';
import toast from '../components/ui/Toast';
import { getActiveProvider } from '../services/apiDefaultModel.js';
import { getDirectories } from '../services/apiScaffold.js';
import { createApp, setupAppProject } from '../services/apiApps.js';
import ProviderModelSelector from '../components/ProviderModelSelector';
import useRunWithPicker from '../hooks/useRunWithPicker.js';
import { queuedTaskPath } from '../components/cos/crossLinks.js';
import ListLoadError from '../components/ui/ListLoadError';
import IconPicker from '../components/IconPicker';
import FolderPicker from '../components/FolderPicker';
import Banner from '../components/ui/Banner';
import FormAlert from '../components/ui/FormAlert';
import LimitedTextarea, { isTextOverLimit } from '../components/ui/LimitedTextarea';
import PageHeader from '../components/PageHeader';
import { isNonPm2Type, isStandardizable, getAppTypeLabel } from '../components/apps/constants';
import { pluralize } from '../lib/textUtils';
import { PROCESS_COPY } from '../../../server/lib/ui/copyGlossary.js';

const DETECTION_STEPS_PM2 = [
  { id: 'validate', label: 'Validating path' },
  { id: 'files', label: 'Scanning files' },
  { id: 'package', label: 'Reading package.json' },
  { id: 'config', label: 'Checking configs' },
  { id: 'pm2', label: 'Checking background processes (PM2)' },
  { id: 'readme', label: 'Reading README' },
  { id: 'icon', label: 'Detecting app icon' }
];

const DETECTION_STEPS_NON_PM2 = [
  { id: 'validate', label: 'Validating path' },
  { id: 'files', label: 'Scanning files' },
  { id: 'package', label: 'Reading project config' },
  { id: 'config', label: 'Checking configs' },
  { id: 'readme', label: 'Reading README' },
  { id: 'icon', label: 'Detecting app icon' }
];

// The steps `runStandardizeFlow` emits. Standardization is its own flow, not a
// detection step — see handleStandardize for why it stays out of that sequence.
const STANDARDIZE_STEPS = [
  { id: 'analyze', label: 'Analyzing configuration' },
  { id: 'backup', label: 'Creating git backup' },
  { id: 'apply', label: 'Writing ecosystem.config.cjs' }
];

const DETECT_CONNECTION_LOST_MESSAGE = 'Connection lost during detection. Run Import again.';
const STANDARDIZE_CONNECTION_LOST_MESSAGE = "Connection lost during standardization; it may still finish on the server. Wait for it to finish, then check the app's ecosystem.config.cjs or run Standardize again.";

const stepIconFor = (step) => {
  if (step?.status === 'running') return <Loader size={16} className="text-port-accent animate-spin" />;
  if (step?.status === 'done') return <CheckCircle size={16} className="text-port-success" />;
  if (step?.status === 'error') return <AlertCircle size={16} className="text-port-error" />;
  return <Circle size={16} className="text-port-text-muted" />;
};

/** Progress rows for a step sequence — shared by detection and standardization. */
const StepRows = ({ defs, state }) => defs.map(({ id, label }) => {
  const step = state[id];
  return (
    <div key={id} className="flex items-center gap-2 text-sm">
      {stepIconFor(step)}
      <span className={step?.status === 'running' ? 'text-port-accent' :
        step?.status === 'done' ? 'text-port-text' : 'text-port-text-muted'}>
        {label}
      </span>
      {step?.data?.message && (
        <span className="text-port-text-muted text-xs ml-2 truncate">{step.data.message}</span>
      )}
    </div>
  );
});

export default function CreateApp() {
  const navigate = useNavigate();
  const socketRef = useRef(null);

  // Path input
  const [repoPath, setRepoPath] = useState('');

  // Detection state
  const [detecting, setDetecting] = useState(false);
  const [steps, setSteps] = useState({});
  const [detectionLog, setDetectionLog] = useState([]);
  const [showLog, setShowLog] = useState(false);

  // Form fields
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [uiPort, setUiPort] = useState('');
  const [devUiPort, setDevUiPort] = useState('');
  const [apiPort, setApiPort] = useState('');
  const [buildCommand, setBuildCommand] = useState('');
  const [updateCommand, setUpdateCommand] = useState('');
  const [startCommands, setStartCommands] = useState('');
  const [pm2Names, setPm2Names] = useState('');
  // Detected from ecosystem.config.cjs; carried into createApp so a custom PM2_HOME
  // and per-process ports are persisted without a later Refresh Config.
  const [pm2Home, setPm2Home] = useState(null);
  const [processes, setProcesses] = useState([]);
  const [pm2Status, setPm2Status] = useState(null);
  const [nativeLaunch, setNativeLaunch] = useState(null);
  const [icon, setIcon] = useState('package');
  const [appIconPath, setAppIconPath] = useState(null);
  const [appType, setAppType] = useState('unknown');

  // Submit state
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);
  const [detected, setDetected] = useState(false);

  // Opt-in agent project setup after saving
  const [runProjectSetup, setRunProjectSetup] = useState(false);
  const [setupNotes, setSetupNotes] = useState('');
  const [startAfterSetup, setStartAfterSetup] = useState(true);
  const setupNotesOverLimit = runProjectSetup && isTextOverLimit(setupNotes, 1000);
  const setupPicker = useRunWithPicker({ preselectDefaults: false, enabled: runProjectSetup });
  const { effort: _setupEffort, onEffortChange: _onSetupEffortChange, ...setupSelectorProps } = setupPicker.selectorProps;

  // Standardization state
  const [standardizing, setStandardizing] = useState(false);
  const [standardizeSteps, setStandardizeSteps] = useState({});
  const [standardizeResult, setStandardizeResult] = useState(null);
  const [standardizeError, setStandardizeError] = useState(null);
  const [overwriteEcosystem, setOverwriteEcosystem] = useState(false);
  const [activeProvider, setActiveProvider] = useState(null);
  // The socket handlers are registered once, so they read the live flag from here.
  const standardizingRef = useRef(false);
  useEffect(() => { standardizingRef.current = standardizing; }, [standardizing]);
  const detectingRef = useRef(false);
  useEffect(() => { detectingRef.current = detecting; }, [detecting]);

  const [setupErrors, setSetupErrors] = useState({});
  const [setupAttempt, setSetupAttempt] = useState(0);
  const directoryEdited = useRef(false);
  useEffect(() => {
    let active = true;
    setSetupErrors({});
    const recordError = (key, error) => {
      if (active) setSetupErrors(previous => ({ ...previous, [key]: error }));
    };
    getActiveProvider({ silent: true }).then(provider => {
      if (active && provider) setActiveProvider(provider);
    }).catch(error => recordError('provider', error));
    getDirectories(undefined, { silent: true }).then(directory => {
      if (active && directory?.currentPath && !directoryEdited.current) setRepoPath(directory.currentPath);
    }).catch(error => recordError('directory', error));
    return () => { active = false; };
  }, [setupAttempt]);

  // Initialize socket
  useEffect(() => {
    socketRef.current = io({ path: '/socket.io' });

    socketRef.current.on('detect:step', ({ step, status, data }) => {
      setSteps(prev => ({ ...prev, [step]: { status, data } }));
      setDetectionLog(prev => [...prev, { step, status, ...data }]);

      // Update form fields as data comes in
      if (data.type) setAppType(data.type);
      if (data.name) setName(data.name);
      if (data.description) setDescription(data.description);
      if (data.uiPort) setUiPort(String(data.uiPort));
      if (data.devUiPort) setDevUiPort(String(data.devUiPort));
      if (data.apiPort) setApiPort(String(data.apiPort));
      if (data.buildCommand) setBuildCommand(data.buildCommand);
      if (data.startCommands?.length) setStartCommands(data.startCommands.join('\n'));
      if (data.pm2ProcessNames?.length) setPm2Names(data.pm2ProcessNames.join(', '));
      if (data.pm2Home) setPm2Home(data.pm2Home);
      if (data.processes?.length) setProcesses(data.processes);
      if (data.pm2Status) {
        setPm2Status(data.pm2Status);
        // Also set pm2Names from found processes if available
        if (!data.pm2ProcessNames?.length && Array.isArray(data.pm2Status)) {
          setPm2Names(data.pm2Status.map(p => p.name).join(', '));
        }
      }
    });

    socketRef.current.on('detect:complete', ({ success, result, error: err }) => {
      setDetecting(false);
      if (success && result) {
        setDetected(true);
        if (result.type) setAppType(result.type);
        if (result.name) setName(result.name);
        if (result.description) setDescription(result.description);
        if (result.uiPort) setUiPort(String(result.uiPort));
        if (result.devUiPort) setDevUiPort(String(result.devUiPort));
        if (result.apiPort) setApiPort(String(result.apiPort));
        if (result.buildCommand) setBuildCommand(result.buildCommand);
        if (result.startCommands?.length) setStartCommands(result.startCommands.join('\n'));
        if (result.pm2ProcessNames?.length) setPm2Names(result.pm2ProcessNames.join(', '));
        setPm2Home(result.pm2Home || null);
        setProcesses(result.processes || []);
        setNativeLaunch(result.nativeLaunch || null);
        if (result.appIconPath) setAppIconPath(result.appIconPath);
      } else if (err) {
        setError(err);
      }
    });

    // Standardization socket events
    socketRef.current.on('standardize:step', ({ step, status, data }) => {
      setStandardizeSteps(prev => ({ ...prev, [step]: { status, data } }));
      setDetectionLog(prev => [...prev, { step: `standardize:${step}`, status, ...data }]);
    });

    socketRef.current.on('standardize:complete', ({ success, result, error: err }) => {
      setStandardizing(false);
      if (success && result) {
        setStandardizeResult(result);
        if (result.filesModified?.includes('ecosystem.config.cjs') && Array.isArray(result.pm2ProcessNames)) {
          setPm2Names(result.pm2ProcessNames.join(', '));
          setProcesses(result.processes);
          setUiPort(String(result.uiPort ?? ''));
          setDevUiPort(String(result.devUiPort ?? ''));
          setApiPort(String(result.apiPort ?? ''));
          setPm2Home(result.pm2Home);
          setPm2Status(null);
        }
        const kept = result?.filesPreserved?.length > 0 && !(result.filesModified?.length > 0);
        if (kept) toast(`Existing ${result.filesPreserved.join(', ')} preserved — nothing was rewritten`);
        else toast.success(`PM2 config standardized${result.backupBranch ? ` (backup: ${result.backupBranch})` : ''}`);
      } else {
        setStandardizeError(err || 'Standardization failed');
        if (err) toast.error(`Standardization failed: ${err}`);
      }
    });

    // A standardization reports only to this socket. If the link drops, its
    // terminal frame is lost with the old socket id, so settle rather than spin;
    // re-running is safe because the server refuses a second concurrent run
    // for the same repo (server/services/appOperations.js).
    // Detection reports only to its socket too, so a drop mid-detection would
    // leave Import stuck on "Detecting...". Detection only reads files, so a
    // re-run is safe.
    socketRef.current.on('disconnect', () => {
      if (detectingRef.current) {
        setDetecting(false);
        setError(DETECT_CONNECTION_LOST_MESSAGE);
      }
      if (!standardizingRef.current) return;
      setStandardizing(false);
      setStandardizeError(STANDARDIZE_CONNECTION_LOST_MESSAGE);
    });

    return () => {
      socketRef.current?.disconnect();
    };
  }, []);

  const isNonPm2 = isNonPm2Type(appType);

  const clearStandardize = () => {
    setStandardizing(false);
    setStandardizeSteps({});
    setStandardizeResult(null);
    setStandardizeError(null);
    setOverwriteEcosystem(false);
  };

  // Standardization is opt-in: the user asks for it here. It used to fire on its
  // own the moment detection finished, which wrote an `ecosystem.config.cjs` into
  // any imported directory — including apps PortOS won't run under PM2 at all —
  // before the app record was even saved.
  const handleStandardize = (overwrite = overwriteEcosystem) => {
    if (!activeProvider || submitting) return;
    clearStandardize();
    setOverwriteEcosystem(overwrite);
    setStandardizing(true);
    socketRef.current?.emit('standardize:start', { repoPath, providerId: activeProvider.id, overwriteEcosystem: overwrite });
  };

  // Start streaming detection
  const handleImport = () => {
    if (!repoPath || detecting || standardizing) return;

    setError(null);
    setDetecting(true);
    setSteps({});
    setDetectionLog([]);
    setDetected(false);
    setPm2Status(null);
    clearStandardize();

    socketRef.current.emit('detect:start', { path: repoPath });
  };

  // Submit form
  const handleSubmit = async (e) => {
    e.preventDefault();
    if (standardizing) return;
    setError(null);
    setSubmitting(true);

    const data = {
      name,
      description: description.trim() || undefined,
      repoPath,
      type: appType !== 'unknown' ? appType : undefined,
      icon,
      appIconPath: appIconPath || undefined,
      uiPort: uiPort ? parseInt(uiPort, 10) : null,
      devUiPort: devUiPort ? parseInt(devUiPort, 10) : null,
      apiPort: apiPort ? parseInt(apiPort, 10) : null,
      buildCommand: buildCommand || undefined,
      updateCommand: updateCommand || undefined,
      startCommands: startCommands ? startCommands.split('\n').filter(Boolean) : [],
      pm2ProcessNames: isNonPm2
        ? []
        : pm2Names
          ? pm2Names.split(',').map(s => s.trim()).filter(Boolean)
          : [name.toLowerCase().replace(/[^a-z0-9]/g, '-')],
      ...(!isNonPm2 && pm2Home ? { pm2Home } : {}),
      ...(!isNonPm2 && processes.length > 0 ? { processes } : {}),
      nativeLaunch
    };

    const result = await createApp(data, { silent: true }).catch(err => {
      setError(err.message);
      return null;
    });

    if (!result) {
      setSubmitting(false);
      return;
    }

    if (runProjectSetup && result.id) {
      const trimmedNotes = setupNotes.trim();
      const setupPayload = {
        ...(trimmedNotes ? { notes: trimmedNotes } : {}),
        ...(setupPicker.pin.provider ? { providerId: setupPicker.pin.provider } : {}),
        ...(setupPicker.pin.model ? { model: setupPicker.pin.model } : {}),
        startAfterSetup: !isNonPm2 && startAfterSetup,
      };
      const setupResult = await setupAppProject(result.id, setupPayload, { silent: true }).catch(err => {
        toast.error(`Saved ${result.name || name}, but failed to queue project setup: ${err.message}. You can retry from the Overview tab.`);
        return null;
      });
      setSubmitting(false);
      if (setupResult?.task?.id) {
        toast.success(`Added ${result.name || name} and queued project setup`);
        navigate(queuedTaskPath(setupResult.task.id));
      } else {
        navigate(`/apps/${result.id}`);
      }
      return;
    }

    setSubmitting(false);
    toast.success(`Added ${result.name || name}`);
    navigate(result.id ? `/apps/${result.id}` : '/apps');
  };

  const reset = () => {
    setDetected(false);
    setSteps({});
    setDetectionLog([]);
    setName('');
    setDescription('');
    setAppType('unknown');
    setUiPort('');
    setDevUiPort('');
    setApiPort('');
    setBuildCommand('');
    setStartCommands('');
    setPm2Names('');
    setPm2Home(null);
    setProcesses([]);
    setUpdateCommand('');
    setPm2Status(null);
    setNativeLaunch(null);
    setIcon('package');
    setAppIconPath(null);
    setError(null);
    setRunProjectSetup(false);
    setSetupNotes('');
    setStartAfterSetup(true);
    clearStandardize();
  };

  // The status rail only has something to show once detection has started or
  // produced results — otherwise we render a hint so the column isn't a void.
  const hasRailContent = detecting || detected || detectionLog.length > 0;

  return (
    <div className="@container/page min-w-0 max-w-5xl mx-auto">
      <PageHeader
        title="Add App"
        subtitle="Import an existing project or create a new one from a template"
        className="mb-6"
      />

      {(setupErrors.provider || setupErrors.directory) && (
        <ListLoadError what="app setup defaults" error={setupErrors.directory || setupErrors.provider}
          onRetry={() => setSetupAttempt(attempt => attempt + 1)} />
      )}
      <form
        onSubmit={handleSubmit}
        aria-describedby={[standardizeError && 'create-app-standardize-error', error && 'create-app-form-error'].filter(Boolean).join(' ') || undefined}
        className="space-y-6"
      >
        <div className="grid grid-cols-1 @5xl/page:grid-cols-[minmax(0,1fr)_320px] gap-6 items-start">
          {/* Left column — path input + configuration form */}
          <div className="space-y-6 min-w-0">
            {/* Path Input */}
            <fieldset disabled={standardizing} className="bg-port-card border border-port-border rounded-xl p-6 min-w-0">
              <label htmlFor="repo-path" className="block text-sm text-port-text-muted mb-2">Project Directory</label>
              <div className="flex gap-2">
                <input
                  id="repo-path"
                  type="text"
                  value={repoPath}
                  onChange={(e) => { directoryEdited.current = true; setRepoPath(e.target.value); reset(); }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleImport();
                    }
                  }}
                  placeholder="/Users/you/projects/my-app"
                  className="flex-1 min-w-0 px-4 py-3 bg-port-bg border border-port-border rounded-lg text-port-text focus:border-port-accent focus:outline-hidden font-mono"
                />
                <FolderPicker
                  value={repoPath}
                  onChange={(path) => { directoryEdited.current = true; setRepoPath(path); reset(); }}
                />
              </div>

              {/* Action Buttons */}
              <div className="flex gap-3 mt-4">
                <button
                  type="button"
                  onClick={() => navigate('/templates')}
                  className="flex-1 px-6 py-3 bg-port-border hover:bg-port-border/80 text-port-text rounded-lg transition-colors"
                >
                  Create from Template
                </button>
                <button
                  type="button"
                  onClick={handleImport}
                  disabled={!repoPath || detecting}
                  className="port-btn port-btn-primary flex-1 px-6 py-3"
                >
                  {detecting ? 'Detecting...' : 'Import'}
                </button>
              </div>
            </fieldset>

            {/* App Configuration - shown after detection */}
            {detected && (
              <div className="bg-port-card border border-port-border rounded-xl p-6 space-y-4 animate-in fade-in slide-in-from-bottom-2 duration-300">
                <h2 className="text-lg font-semibold text-port-text mb-4">App Configuration</h2>

                <div className="grid grid-cols-[1fr_auto] gap-4">
                  <div>
                    <label htmlFor="app-name" className="block text-sm text-port-text-muted mb-1">App Name *</label>
                    <input
                      id="app-name"
                      type="text"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder="My Awesome App"
                      required
                      className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-port-text focus:border-port-accent focus:outline-hidden"
                    />
                  </div>
                  <div className="w-32">
                    <IconPicker value={icon} onChange={setIcon} />
                  </div>
                </div>

                <div>
                  <label htmlFor="app-description" className="block text-sm text-port-text-muted mb-1">Description</label>
                  <input
                    id="app-description"
                    type="text"
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder="A brief description of the app"
                    className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-port-text focus:border-port-accent focus:outline-hidden"
                  />
                </div>

                {/* Port fields - only for PM2/server apps */}
                {!isNonPm2 && (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                    <div>
                      <label htmlFor="ui-port" className="block text-sm text-port-text-muted mb-1">UI Port</label>
                      <input
                        id="ui-port"
                        type="number"
                        value={uiPort}
                        onChange={(e) => setUiPort(e.target.value)}
                        placeholder="3000"
                        className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-port-text focus:border-port-accent focus:outline-hidden"
                      />
                    </div>
                    <div>
                      <label htmlFor="dev-ui-port" className="block text-sm text-port-text-muted mb-1">Dev UI Port</label>
                      <input
                        id="dev-ui-port"
                        type="number"
                        value={devUiPort}
                        onChange={(e) => setDevUiPort(e.target.value)}
                        placeholder="3001"
                        className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-port-text focus:border-port-accent focus:outline-hidden"
                      />
                    </div>
                    <div>
                      <label htmlFor="api-port" className="block text-sm text-port-text-muted mb-1">API Port</label>
                      <input
                        id="api-port"
                        type="number"
                        value={apiPort}
                        onChange={(e) => setApiPort(e.target.value)}
                        placeholder="3002"
                        className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-port-text focus:border-port-accent focus:outline-hidden"
                      />
                    </div>
                  </div>
                )}

                {/* Start commands - only for PM2/server apps */}
                {!isNonPm2 && (
                  <div>
                    <label htmlFor="start-commands" className="block text-sm text-port-text-muted mb-1">Start Commands (one per line)</label>
                    <textarea
                      id="start-commands"
                      value={startCommands}
                      onChange={(e) => setStartCommands(e.target.value)}
                      placeholder="npm run dev"
                      rows={2}
                      className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-port-text focus:border-port-accent focus:outline-hidden font-mono text-sm"
                    />
                    <p className="text-xs text-port-text-muted mt-1">
                      Commands to start your app. Multiple lines = multiple background processes (PM2).
                    </p>
                  </div>
                )}

                <div>
                  <label htmlFor="update-command" className="block text-sm text-port-text-muted mb-1">Update Command</label>
                  <input
                    id="update-command"
                    type="text"
                    value={updateCommand}
                    onChange={(e) => setUpdateCommand(e.target.value)}
                    placeholder="npm run update"
                    className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-port-text focus:border-port-accent focus:outline-hidden font-mono text-sm"
                  />
                  <p className="text-xs text-port-text-muted mt-1">
                    Optional. Updates otherwise pull the origin default branch and restart only processes that were already running. A <code>portos:update</code> package script or executable <code>update.sh</code>/<code>update.ps1</code> is also recognized.
                  </p>
                </div>

                <div>
                  <label htmlFor="build-command" className="block text-sm text-port-text-muted mb-1">Build Command</label>
                  <input
                    id="build-command"
                    type="text"
                    value={buildCommand}
                    onChange={(e) => setBuildCommand(e.target.value)}
                    placeholder={isNonPm2 ? 'xcodebuild -scheme MyApp build' : 'npm run build'}
                    className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-port-text focus:border-port-accent focus:outline-hidden font-mono text-sm"
                  />
                  <p className="text-xs text-port-text-muted mt-1">
                    {isNonPm2 ? 'Command to build the project.' : 'Command to build the production UI. Enables the Build button.'}
                  </p>
                </div>

                {nativeLaunch && (
                  <Banner tone="info" size="md">
                    <p className="font-medium">Separate {nativeLaunch.label} action detected</p>
                    <p className="text-xs text-port-text-muted mt-1">
                      Standard Launch will keep opening the web UI. A second button will run <code>{nativeLaunch.command}</code>.
                    </p>
                  </Banner>
                )}

                {/* PM2 process names - only for PM2/server apps */}
                {!isNonPm2 && (
                  <div>
                    <label htmlFor="pm2-names" className="block text-sm text-port-text-muted mb-1">{PROCESS_COPY.processNames}</label>
                    <input
                      id="pm2-names"
                      type="text"
                      value={pm2Names}
                      onChange={(e) => setPm2Names(e.target.value)}
                      placeholder="my-app-ui, my-app-api"
                      className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-port-text focus:border-port-accent focus:outline-hidden"
                    />
                    <p className="text-xs text-port-text-muted mt-1">
                      {PROCESS_COPY.processNamesHelp}
                    </p>
                  </div>
                )}

                {/* Opt-in agent project setup after saving */}
                <div className="border-t border-port-border pt-4 space-y-3">
                  <label htmlFor="run-project-setup" className="flex items-start gap-2 cursor-pointer select-none">
                    <input
                      id="run-project-setup"
                      type="checkbox"
                      checked={runProjectSetup}
                      disabled={submitting || standardizing}
                      onChange={(e) => setRunProjectSetup(e.target.checked)}
                      className="mt-0.5 w-4 h-4 rounded border-port-border bg-port-bg text-port-accent focus:ring-port-accent focus:ring-offset-0"
                    />
                    <span>
                      <span className="block text-sm font-medium text-port-text">
                        Run agent project setup after saving
                      </span>
                      <span className="block text-xs text-port-text-muted mt-0.5">
                        Queues an agent to install dependencies, provision local backing services (Docker DB if needed), and write gitignored local config without external API keys.
                      </span>
                    </span>
                  </label>

                  {runProjectSetup && (
                    <div className="pl-6 space-y-3">
                      <ProviderModelSelector
                        {...setupSelectorProps}
                        disabled={submitting || standardizing}
                      />
                      <div>
                        <label htmlFor="setup-notes" className="block text-sm text-port-text-muted mb-1">
                          Setup notes (optional)
                        </label>
                        <LimitedTextarea
                          id="setup-notes"
                          value={setupNotes}
                          onChange={(e) => setSetupNotes(e.target.value)}
                          limit={1000}
                          rows={3}
                          disabled={submitting || standardizing}
                          placeholder="Optional instructions, e.g. 'no external API keys, use Docker MariaDB'."
                          className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-port-text text-sm focus:border-port-accent focus:outline-hidden"
                        />
                      </div>
                      {!isNonPm2 && (
                        <label htmlFor="start-after-setup" className="flex items-start gap-2 cursor-pointer select-none">
                          <input
                            id="start-after-setup"
                            type="checkbox"
                            checked={startAfterSetup}
                            disabled={submitting || standardizing}
                            onChange={(e) => setStartAfterSetup(e.target.checked)}
                            className="mt-0.5 w-4 h-4 rounded border-port-border bg-port-bg text-port-accent focus:ring-port-accent focus:ring-offset-0"
                          />
                          <span className="text-sm text-port-text">
                            Start and verify after setup
                          </span>
                        </label>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Right column — detection status rail */}
          <aside aria-label="Detection status" className="space-y-3 @5xl/page:sticky @5xl/page:top-4 self-start">
            {/* Detection Progress */}
            {detecting && (
              <div className="bg-port-card border border-port-border rounded-xl p-4 space-y-2">
                <h2 className="text-xs font-medium uppercase tracking-wide text-port-text-muted">Detecting</h2>
                <StepRows defs={isNonPm2 ? DETECTION_STEPS_NON_PM2 : DETECTION_STEPS_PM2} state={steps} />
              </div>
            )}

            {/* App Type Badge — shown for every type the PM2 standardizer skips,
                so a Python/Go/Docker/static repo says WHY the card below is gone
                rather than silently offering nothing. */}
            {detected && !isStandardizable(appType) && (
              <Banner tone="info" size="md">
                <p className="font-medium">
                  {getAppTypeLabel(appType)} — {isNonPm2 ? 'not managed by PM2' : 'not a Node.js project'}
                </p>
              </Banner>
            )}

            {/* PM2 Running Status */}
            {pm2Status && pm2Status.length > 0 && !isNonPm2 && (
              <Banner tone="warning" size="md">
                <p className="font-medium flex items-center gap-2">
                  <Play size={14} /> Already running in background (PM2)
                </p>
                <p className="text-xs text-port-text-muted mt-1">
                  {pm2Status.map(p => `${p.name} (${p.status})`).join(', ')}
                </p>
              </Banner>
            )}

            {/* Standardize PM2 config — opt-in, because it rewrites the repo */}
            {detected && isStandardizable(appType) && !standardizeResult && (
              <div className="bg-port-card border border-port-border rounded-xl p-4 space-y-3">
                <h2 className="text-xs font-medium uppercase tracking-wide text-port-text-muted">Optional</h2>
                <p className="text-sm text-port-text flex items-center gap-2">
                  <Wrench size={14} aria-hidden="true" /> Standardize PM2 config
                </p>
                <p className="text-xs text-port-text-muted">
                  Writes an <code className="bg-port-bg px-1 rounded">ecosystem.config.cjs</code> into this
                  project and moves its ports there (a git backup branch is created first). Only do this for
                  apps you want PortOS to run under PM2 — skip it for Docker stacks, static sites, or anything
                  you start another way. You can run it later from the app’s Overview tab.
                </p>
                <label htmlFor="overwrite-ecosystem" className="flex items-start gap-2 text-xs text-port-text-muted">
                  <input
                    id="overwrite-ecosystem"
                    type="checkbox"
                    checked={overwriteEcosystem}
                    disabled={standardizing}
                    onChange={(e) => setOverwriteEcosystem(e.target.checked)}
                    className="mt-0.5"
                  />
                  Overwrite existing custom ecosystem config, .cjs or .js (by default a hand-authored one is kept untouched)
                </label>
                {standardizing ? (
                  <div className="space-y-2">
                    <StepRows defs={STANDARDIZE_STEPS} state={standardizeSteps} />
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => handleStandardize()}
                    disabled={!activeProvider || submitting}
                    className="w-full px-4 py-2 bg-port-border hover:bg-port-border/80 text-port-text rounded-lg transition-colors disabled:opacity-50 text-sm"
                  >
                    Standardize PM2 config
                  </button>
                )}
                {!activeProvider && (
                  <Banner tone="warning" icon={AlertCircle}>
                    Needs an LLM provider — none is configured.
                  </Banner>
                )}
                {standardizeError && (
                  <Banner id="create-app-standardize-error" tone="error" icon={AlertCircle}>{standardizeError}</Banner>
                )}
              </div>
            )}

            {/* Standardization Result */}
            {standardizeResult && (() => {
              const preserved = standardizeResult.filesPreserved || [];
              const modified = standardizeResult.filesModified || [];
              const nothingWritten = preserved.length > 0 && modified.length === 0;
              return (
                <Banner tone={nothingWritten ? 'warning' : 'success'} size="md">
                  <p className="font-medium flex items-center gap-2">
                    <Wrench size={14} aria-hidden="true" /> {nothingWritten ? 'PM2 Config Kept As-Is' : 'PM2 Config Standardized'}
                  </p>
                  {standardizeResult.backupBranch && (
                    <p className="text-xs text-port-text-muted mt-1">
                      Backup branch: <code className="bg-port-bg px-1 rounded">{standardizeResult.backupBranch}</code>
                    </p>
                  )}
                  {modified.length > 0 && (
                    <p className="text-xs text-port-text-muted mt-1">
                      Modified: {modified.join(', ')}
                    </p>
                  )}
                  {preserved.length > 0 && (
                    <>
                      <p className="text-xs text-port-text-muted mt-1">
                        Preserved: {preserved.join(', ')} — your existing non-PortOS config was kept untouched.
                      </p>
                      <button
                        type="button"
                        onClick={() => handleStandardize(true)}
                        disabled={!activeProvider || submitting}
                        className="mt-2 px-3 py-1.5 bg-port-border hover:bg-port-border/80 text-port-text rounded-lg text-xs disabled:opacity-50"
                      >
                        Overwrite and regenerate
                      </button>
                    </>
                  )}
                </Banner>
              );
            })()}

            {/* Detection Log */}
            {detectionLog.length > 0 && (
              <div>
                <button
                  type="button"
                  onClick={() => setShowLog(!showLog)}
                  className="text-xs text-port-text-muted hover:text-port-text-muted"
                >
                  {showLog ? 'Hide' : 'Show'} detection log ({pluralize(detectionLog.length, 'entry', 'entries')})
                </button>
                {showLog && (
                  <div className="mt-2 p-2 bg-port-bg rounded text-xs font-mono text-port-text-muted max-h-40 overflow-auto">
                    {detectionLog.map((log, i) => (
                      <div key={i} className="py-0.5">
                        <span className={log.status === 'done' ? 'text-port-success' :
                          log.status === 'error' ? 'text-port-error' : 'text-port-text-muted'}>
                          [{log.step}]
                        </span> {log.message}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Empty-state placeholder — keeps the rail from being a blank gap before detection runs */}
            {!hasRailContent && (
              <div className="bg-port-card/50 border border-dashed border-port-border rounded-xl p-4 text-xs text-port-text-muted">
                Detection progress and results appear here once you import a project.
              </div>
            )}
          </aside>
        </div>

        {/* Error Display */}
        <FormAlert id="create-app-form-error" className="p-4 bg-port-error/20 border border-port-error rounded-lg text-port-error">
          {error}
        </FormAlert>

        {/* Submit */}
        {detected && (
          <div className="flex justify-between items-center">
            <button
              type="button"
              onClick={reset}
              disabled={standardizing}
              className="px-4 py-2 text-port-text-muted hover:text-port-text"
            >
              Reset
            </button>
            <button
              type="submit"
              disabled={!name || submitting || standardizing || setupNotesOverLimit}
              className="px-6 py-3 bg-port-success hover:bg-port-success/80 text-port-on-accent rounded-lg transition-colors disabled:opacity-50"
            >
              {submitting ? 'Saving...' : 'Save App'}
            </button>
          </div>
        )}
      </form>
    </div>
  );
}
