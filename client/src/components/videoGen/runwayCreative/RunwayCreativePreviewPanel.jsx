import { Loader2 } from '../../icons';

export default function RunwayCreativePreviewPanel({ preview, disabled, busy = false, onPreview }) {
  return (
    <div className="space-y-2">
      <button type="button" className="port-btn port-btn-secondary gap-1.5" disabled={disabled || busy} aria-busy={busy} onClick={onPreview}>
        {busy && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
        {busy ? 'Previewing…' : 'Preview exact request'}
      </button>
      {preview && (
        <div className="space-y-1 text-sm" aria-live="polite">
          <p className="text-port-text-muted">Sent to {preview.model} exactly as written:</p>
          <pre className="whitespace-pre-wrap break-words rounded border border-port-border p-2">{preview.prompt}</pre>
          {preview.kind === 'image' ? (
            <>
              <p>{preview.settings?.ratio ? `Aspect ratio: ${preview.settings.ratio}` : 'Aspect ratio: model default'}</p>
              {preview.referenceImages?.length > 0 && <p>Reference images: {preview.referenceImages.join(', ')}</p>}
            </>
          ) : preview.kind === 'audio' ? (
            <p>
              {preview.settings?.mode === 'soundtrack' ? 'Soundtrack' : 'Voice'}
              {preview.settings?.referenceTaskId ? ` (reference task: ${preview.settings.referenceTaskId})` : ''}
              {preview.settings?.note ? ` — ${preview.settings.note}` : ''}
            </p>
          ) : (
            <>
              <p>{preview.settings.duration} seconds, {preview.settings.ratio}{preview.settings.resolution ? `, ${preview.settings.resolution}` : ''}{preview.settings.audio ? ', with generated audio' : ''}</p>
              {(preview.frames ?? []).map(({ role, filename }) => <p key={role}>{role === 'start' ? 'Start' : 'End'} frame: {filename}</p>)}
            </>
          )}
          {typeof preview.credits === 'number'
            ? <p>Runway estimates {preview.credits} workspace credits for this request.</p>
            : <p className="text-port-text-muted">Credits are billed by your Runway workspace; Runway did not provide an estimate for this request.{preview.creditsReason ? ` ${preview.creditsReason}` : ''}</p>}
        </div>
      )}
    </div>
  );
}
