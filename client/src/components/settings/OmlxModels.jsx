import { useState } from 'react';
import { AlertTriangle, CheckCircle2, Download, Trash2 } from '../icons';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import { formatBytes, formatContextLength } from '../../lib/formatters';
import CheckpointDownloadProgress from './CheckpointDownloadProgress.jsx';
import { PM2_CARD_BTN_CLASS } from './Pm2ServerCard.jsx';

/** The reviewed models PortOS can download for oMLX. Nothing here starts the server, and a start never downloads. */
export default function OmlxModels({ status, busy, download, cancelling, onDownload, onCancel, onRemove }) {
  const [confirmRemove, setConfirmRemove] = useState(null);
  const models = status?.models ?? [];
  if (!status?.installed || models.length === 0) return null;
  const running = status.managed === true;
  const downloading = Boolean(download) || models.some((model) => model.downloading);

  return (
    <section aria-labelledby="omlx-models-heading" className="space-y-2 border-t border-port-border pt-4">
      <h3 id="omlx-models-heading" className="text-sm font-medium text-port-text">Models</h3>
      <ul className="space-y-2">
        {models.map((model) => {
          const active = download ? download.model === model.id : model.downloading;
          return (
            <li key={model.id} className="space-y-2 rounded-lg border border-port-border bg-port-bg px-3 py-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-sm text-port-text">{model.label} <code className="text-xs text-port-text-muted">{model.id}</code></p>
                  <p className="text-xs text-port-text-muted">
                    {formatBytes(model.downloadBytes)} · {formatContextLength(model.contextWindow)} · {model.license} ·{' '}
                    <a className="text-port-accent hover:underline" href={`https://huggingface.co/${model.repo}`} target="_blank" rel="noopener noreferrer">{model.repo}</a>
                  </p>
                </div>
                {model.installed ? (
                  <div className="flex items-center gap-2">
                    <span className="flex items-center gap-1 text-xs text-port-success"><CheckCircle2 size={13} aria-hidden="true" />Downloaded</span>
                    <button type="button" onClick={() => setConfirmRemove(model.id)} disabled={busy || running || downloading}
                      aria-label={`Remove ${model.label}`} title={running ? 'Stop oMLX before removing a model' : undefined}
                      className={`${PM2_CARD_BTN_CLASS} border border-port-error/30 text-port-error hover:bg-port-error/10`}>
                      <Trash2 size={13} />Remove
                    </button>
                  </div>
                ) : !active && !model.conflict && (
                  <button type="button" onClick={() => onDownload(model.id)} disabled={busy || downloading}
                    aria-label={`${model.resumable ? 'Resume download of' : 'Download'} ${model.label}`}
                    className={`port-btn port-btn-tint ${PM2_CARD_BTN_CLASS}`}>
                    <Download size={13} />{model.resumable ? 'Resume download' : 'Download'}
                  </button>
                )}
              </div>
              {model.conflict && (
                <p role="note" className="text-xs text-port-warning">
                  The oMLX models folder already has a folder named <code>{model.id}</code> that PortOS did not download. PortOS leaves it unchanged. Rename or move it to download this build.
                </p>
              )}
              {model.warning && <p role="note" className="flex items-start gap-1.5 text-xs text-port-warning"><AlertTriangle size={14} className="shrink-0" aria-hidden="true" />{model.warning}</p>}
              {active && <CheckpointDownloadProgress download={download ?? { model: model.id }} onCancel={() => onCancel(model.id)} cancelling={cancelling} />}
              {confirmRemove === model.id && (
                <InlineConfirmRow question="Delete these model files from disk?" confirmText="Remove model" confirmDisabled={busy || running || downloading}
                  onCancel={() => setConfirmRemove(null)}
                  onConfirm={() => { setConfirmRemove(null); onRemove(model.id); }} />
              )}
            </li>
          );
        })}
      </ul>
      <p className="text-xs text-port-text-muted">
        oMLX finds new models when it starts.{running ? ' Stop and start it to serve a model you just downloaded.' : ''}
      </p>
    </section>
  );
}
