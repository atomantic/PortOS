import { useEffect, useRef } from 'react';
import { useSocketResource } from '../../hooks/useSocketResource.js';
import { cancelLocalLlmInstall, cancelSpecDecodeModelDownload, getLlamaServerStatus, getLocalLlmInstallStatus } from '../../services/apiLocalLlm.js';
import toast from '../ui/Toast.jsx';

const OLLAMA_EVENTS = ['localLlm:progress'];
const GGUF_EVENTS = ['llamaServer:download'];
const terminal = new Set(['complete', 'error', 'cancelled']);
export default function SetupDownloadProgress({ kind, model, onComplete }) {
  const ollama = kind === 'ollama';
  const id = ollama ? model.ollamaPullId : model.specPresetId;
  const matches = frame => ollama
    ? frame?.scope === 'model-install' && frame.backend === 'ollama' && frame.modelId === id
    : frame?.presetId === id && frame.role === 'model';
  const { data, error, refetch, loading } = useSocketResource(async ({ events, reconcile, signal }) => {
    if (ollama) {
      const status = await getLocalLlmInstallStatus({ signal });
      const row = status.installs.find(job => job.backend === 'ollama' && job.modelId === id);
      return row ? { active: true, detail: row.detail } : { active: false };
    }
    const frame = events.at(-1)?.payload;
    if (!reconcile && frame) return { active: !terminal.has(frame.event), received: frame.received, total: frame.total };
    const status = await getLlamaServerStatus({ silent: true, signal });
    const file = status?.presets?.find(preset => preset.id === id)?.model;
    return { active: file?.downloading === true, received: file?.received, total: file?.total };
  }, { events: ollama ? OLLAMA_EVENTS : GGUF_EVENTS, matchesEvent: matches, enabled: Boolean(id), resourceKey: id });
  const wasActive = useRef(false);
  useEffect(() => {
    if (wasActive.current && data?.active === false) onComplete();
    wasActive.current = !!data?.active;
  }, [data, onComplete]);
  if (error) return <button type="button" className="rounded border border-port-border px-3 py-2" onClick={refetch}>Retry download status</button>;
  if (loading || !data?.active) return null;
  const cancel = () => (ollama ? cancelLocalLlmInstall('ollama', id, { silent: true })
    : cancelSpecDecodeModelDownload(id, 'model', { silent: true }))
    .then(() => refetch()).catch(err => toast.error(err.message));
  return <div className="flex flex-wrap items-center gap-2 rounded border border-port-border p-2">
    <span role="status">{data.detail || `Downloading ${model.label}`}</span>
    {data.total > 0 && <progress aria-label="Download progress" value={data.received || 0} max={data.total} />}
    <button type="button" className="min-h-[44px] rounded border border-port-border px-3 py-2" onClick={cancel}>Cancel download</button>
  </div>;
}
