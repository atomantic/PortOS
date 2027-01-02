import { useState } from 'react';
import { defaultAppSandbox } from '../../../../server/lib/apps/sandboxRules.js';
import { useSocketResource } from '../../hooks/useSocketResource.js';
import { getAppSandboxStatus, prepareAppSandbox } from '../../services/apiDockerContainment.js';

const MODE_LABELS = { docker: 'Docker', off: 'this machine' };
const CHECK_FAILED = { error: 'Could not check Docker.' };
// A Docker install or removal starting or ending.
const EVENTS = ['software:changed'];
const isDockerChange = (payload) => payload?.reason === 'docker';

/** Where agents run this app's installs, tests and builds, with what Docker still needs on this machine. */
export default function AppSandboxField({ app, value, contributionMode, onChange }) {
  const { data, error, updateData } = useSocketResource(() => getAppSandboxStatus(app.id, { silent: true }), {
    events: EVENTS, matchesEvent: isDockerChange, resourceKey: app.id,
  });
  const status = error ? CHECK_FAILED : data;
  const [preparing, setPreparing] = useState(false);
  const inherited = defaultAppSandbox({ id: app.id, contributionMode });
  const sandboxed = (value || inherited) === 'docker';

  const prepare = async () => {
    setPreparing(true);
    const result = await prepareAppSandbox(app.id, { silent: true }).catch((err) => ({ ...status, error: err.message || 'Could not get Docker ready.' }));
    updateData(result);
    setPreparing(false);
  };

  return (
    <div className="rounded-lg border border-port-border p-3">
      <label htmlFor="edit-app-sandbox" className="mb-1 block text-sm text-port-text">Run installs and tests in</label>
      <select
        id="edit-app-sandbox"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-describedby="edit-app-sandbox-help"
        className="w-full rounded border border-port-border bg-port-bg p-2 text-port-text"
      >
        <option value="">Default ({MODE_LABELS[inherited]})</option>
        <option value="docker">Docker</option>
        <option value="off">This machine</option>
      </select>
      <p id="edit-app-sandbox-help" className="mt-2 text-xs text-port-text-muted">
        {sandboxed
          ? 'Agents run this app’s installs, tests and builds in a container that cannot read your files or sign-ins. The agent itself and the running app stay on this machine. The container runs Node projects; the pull request names any check it could not run.'
          : 'This app’s installs, tests and builds run on this machine and can read your files and sign-ins.'}
      </p>
      <div className="mt-2 text-sm text-port-text-muted" aria-live="polite">
        {sandboxed
          ? <DockerState status={status} preparing={preparing} onPrepare={prepare} />
          : status?.otherOwner && <p>This repository belongs to {status.otherOwner}. Choose Docker if you don’t know everyone who can push to it.</p>}
      </div>
    </div>
  );
}

function DockerState({ status, preparing, onPrepare }) {
  if (!status) return <p>Checking Docker…</p>;
  if (!status.error && !status.sandboxed) return <p>Save to turn this on. PortOS then gets Docker ready.</p>;
  if (!status.error && status.docker.ready) return <p className="text-port-success">Docker is ready.</p>;
  if (!status.error && status.docker.busy) return <p>{status.docker.message}</p>;
  return (
    <>
      <p className="text-port-warning">{status.error || status.docker.message}</p>
      <button type="button" onClick={onPrepare} disabled={preparing} className="port-btn port-btn-secondary mt-2">
        {preparing ? 'Getting Docker ready…' : 'Get Docker ready'}
      </button>
    </>
  );
}
