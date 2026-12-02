import { useState } from 'react';
import { cancelQwen3RuntimeInstall, getQwen3InstallStatus, installQwen3Runtime } from '../../../services/apiVoice';
import useMounted from '../../../hooks/useMounted';
import { useSocketResource } from '../../../hooks/useSocketResource';
import ListLoadError from '../../ui/ListLoadError';

const events = ['voice:qwen3:install-changed'];
const fetchStatus = ({ signal }) => getQwen3InstallStatus({ signal, silent: true, hostControlOptional: true });
const button = 'min-h-11 rounded-lg border border-port-border px-3 py-2 text-sm hover:border-port-accent disabled:opacity-50';

export default function VoiceQwen3Install() {
  const { data, loading, error, refetch, updateData } = useSocketResource(fetchStatus, { events });
  const mounted = useMounted();
  const [pending, setPending] = useState(false);
  const [actionError, setActionError] = useState(null);
  const { runtime, install } = data ?? {};

  const run = async (action) => {
    setPending(true);
    setActionError(null);
    try {
      const next = await action({ silent: true });
      if (!mounted.current) return;
      updateData(previous => ({ ...previous, install: { ...previous?.install, ...next } }));
      await refetch();
    } catch (err) {
      if (mounted.current) setActionError(err.message);
    } finally {
      if (mounted.current) setPending(false);
    }
  };

  if (loading) return <p role="status" className="text-xs text-port-text-muted">Checking Qwen3-TTS runtime…</p>;
  const canInstall = install?.supported && runtime && (!runtime.installed || !install.current);
  const repair = runtime?.venvPresent;
  const action = repair && runtime.installed ? 'Upgrade' : repair ? 'Repair' : 'Install';

  return (
    <div className="space-y-2 md:col-span-2">
      {error && <ListLoadError what="Qwen3-TTS runtime" error={error} onRetry={refetch} />}
      {actionError && <p role="alert" className="text-sm text-port-error-text">{actionError}</p>}
      {install?.detail && (
        <p role={install.phase === 'failed' ? 'alert' : 'status'} className="text-sm">{install.detail}</p>
      )}
      {install?.busy && (
        <button type="button" className={button} disabled={pending} onClick={() => run(cancelQwen3RuntimeInstall)}>
          Cancel installation
        </button>
      )}
      {!install?.busy && canInstall && (
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={button} disabled={pending || Boolean(error)} onClick={() => run(installQwen3Runtime)}>
            {action} Qwen3-TTS runtime
          </button>
          {repair && !install.managed && <p className="text-xs text-port-text-muted">Repair replaces the existing Python environment. Model weights are kept.</p>}
        </div>
      )}
      {install && !install.supported && !runtime?.installed && <p className="text-xs text-port-text-muted">{install.reason}</p>}
    </div>
  );
}
