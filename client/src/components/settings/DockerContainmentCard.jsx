import { useCallback, useEffect, useRef, useState } from 'react';
import BrailleSpinner from '../BrailleSpinner';
import toast from '../ui/Toast';
import useSettingsSlice from '../../hooks/useSettingsSlice.js';
import DockerContainmentSettings from './DockerContainmentSettings.jsx';
import { readContainmentForm } from './dockerContainmentForm.js';
import { useSocketEvent } from '../../hooks/useSocketEvent.js';
import { installDocker } from '../../services/apiSystem.js';
import { getDockerContainmentStatus, pullDockerContainmentImage } from '../../services/apiDockerContainment.js';

const ENGINE_STATE_LABELS = {
  ready: 'Ready',
  'docker-missing': 'Docker is not installed',
  'docker-stopped': 'Docker is not running',
  'docker-unsupported': 'Docker cannot run Linux containers here',
  'docker-remote-refused': 'The Docker endpoint is not local',
};

// The Docker containment row's status in Settings > Features (#12844). Rendered
// only while the feature is on, so a fresh install never makes a Docker call;
// it reads the engine verdict here rather than on the shared feature list
// because the sidebar and ⌘K read that list on every page load.
export function DockerContainmentCard() {
  const [status, setStatus] = useState(null);
  const [error, setError] = useState(null);
  const [checking, setChecking] = useState(false);
  const [pulling, setPulling] = useState(null);
  const statusRequest = useRef(0);
  const form = useSettingsSlice({
    initial: readContainmentForm({}),
    read: readContainmentForm,
    normalizeResult: (_, result) => readContainmentForm(result),
    successMessage: 'Containment settings saved',
    failureLabel: 'Could not save containment settings',
  });

  const load = useCallback(async () => {
    const request = ++statusRequest.current;
    setChecking(true);
    // Silent: shown inline on the card, not as a toast on every Settings visit.
    const result = await getDockerContainmentStatus({ silent: true }).catch((err) => err);
    if (request !== statusRequest.current) return;
    if (result instanceof Error) setError(result);
    else {
      setError(null);
      setStatus(result);
    }
    setChecking(false);
  }, []);

  useEffect(() => {
    load();
    return () => { statusRequest.current += 1; };
  }, [load]);

  useSocketEvent('software:changed', (payload) => { if (payload?.reason === 'docker') load(); });

  // The answer only accepts the job; `software:changed` reloads the card when it starts and ends.
  const handleInstall = () => installDocker({ silent: true })
    .catch((err) => toast.error(err.message || 'Could not install Docker'));

  const handlePull = async (major) => {
    setPulling(major);
    const result = await pullDockerContainmentImage(major, { silent: true }).catch((err) => err);
    setPulling(null);
    if (result instanceof Error) {
      toast.error(result.message || `Could not pull the Node ${major} image`);
      return;
    }
    toast.success(`Pulled the Node ${major} image`);
    setStatus((current) => current && {
      ...current,
      images: current.images.map((image) => (image.major === major ? { ...image, present: true } : image)),
    });
  };

  return (
    <>
      <DockerContainmentStatus
        status={status} error={error} checking={checking} pulling={pulling}
        busy={form.saving || pulling !== null} settingsDirty={form.isDirty}
        onCheck={load} onPull={handlePull} onInstall={handleInstall}
      />
      <DockerContainmentSettings form={form} pulling={pulling !== null} onImagesSaved={load} />
    </>
  );
}

function DockerContainmentStatus({ status, error, checking, pulling, busy, settingsDirty, onCheck, onPull, onInstall }) {
  if (error) {
    return (
      <div className="mt-3 text-xs text-port-error">
        <p>{error.message || 'Could not read the Docker containment status'}</p>
        <button
          type="button"
          onClick={onCheck}
          disabled={checking || busy}
          className="inline-flex items-center justify-center min-h-[44px] px-3 mt-2 text-sm bg-port-border hover:bg-port-border/70 text-white rounded transition-colors"
        >
          Retry
        </button>
      </div>
    );
  }

  if (!status) return <div className="mt-3"><BrailleSpinner text="Checking for a local Docker engine" /></div>;

  return (
    <div className="mt-3 space-y-2 text-xs text-gray-400">
      <p className={status.ready ? 'text-port-success' : 'text-port-warning'}>
        {ENGINE_STATE_LABELS[status.state] ?? status.state}
      </p>
      <p>{status.installActivity ?? status.message}</p>
      {status.state === 'docker-missing' && !status.installActivity && (
        <button type="button" onClick={onInstall} className="port-btn port-btn-primary min-h-[44px]">Install Docker</button>
      )}
      {status.engine && (
        <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1">
          <div className="min-w-0">
            <dt className="text-gray-500">Engine</dt>
            <dd className="break-all text-gray-300">{status.engine.label}{status.engine.serverVersion ? ` ${status.engine.serverVersion}` : ''}</dd>
          </div>
          <div className="min-w-0">
            <dt className="text-gray-500">Context</dt>
            <dd className="break-all text-gray-300">{status.engine.context || 'DOCKER_HOST'}</dd>
          </div>
        </dl>
      )}
      {status.ready && status.images.length > 0 && (
        <ul className="space-y-1" aria-label="Pinned Node images">
          {status.images.map((image) => (
            <li key={image.major} className="flex flex-wrap items-center gap-2">
              <span className="text-gray-300">Node {image.major}</span>
              {image.present
                ? <span className="text-port-success">pulled</span>
                : (
                  <button
                    type="button"
                    onClick={() => onPull(image.major)}
                    disabled={busy || checking || settingsDirty}
                    className="port-btn port-btn-primary min-h-[44px]"
                  >
                    {pulling === image.major ? 'Pulling…' : 'Pull image'}
                  </button>
                )}
            </li>
          ))}
        </ul>
      )}
      {status.ready && settingsDirty && status.images.some((image) => !image.present) && (
        <p>Save or revert your containment edits before pulling an image.</p>
      )}
      <button
        type="button"
        onClick={onCheck}
        disabled={checking || busy}
        className="inline-flex items-center justify-center min-h-[44px] px-3 text-sm bg-port-border hover:bg-port-border/70 disabled:opacity-50 text-white rounded transition-colors"
      >
        {checking ? 'Rechecking…' : 'Recheck Docker'}
      </button>
    </div>
  );
}

export default DockerContainmentCard;
