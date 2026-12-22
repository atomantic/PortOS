import { useId, useState } from 'react';
import { Link } from '../../../lib/router/index.js';

const fieldsetClass = 'min-w-0 space-y-3 rounded-lg border border-port-border bg-port-bg p-3';
const legendClass = 'px-1 text-sm font-semibold text-port-text';

export default function VoiceSetupGuide({ cfg, installPiper, patch, speech, brain, saving, onSave, onClose, error, onTest, ttsDirty, testing, onOpenCall }) {
  const optionalId = useId();
  const [showOptional, setShowOptional] = useState(Boolean(cfg.realtime?.enabled));
  const enableLabel = cfg.enabled ? 'Save Voice setup' : 'Enable Voice';
  const buttonLabel = installPiper ? (cfg.enabled ? 'Install Piper' : 'Install Piper & enable Voice') : enableLabel;

  return <section aria-label="Guided Voice setup" className="space-y-4">
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div>
        <h2 className="text-lg font-semibold text-port-text">Set up Voice</h2>
        <p className="text-sm text-port-text-muted">Choose what answers you, what it sounds like, and how you want to call.</p>
      </div>
      <button type="button" onClick={onClose} disabled={saving} className="min-h-11 text-sm text-port-accent-text">Advanced settings</button>
    </div>
    <fieldset disabled={saving} className={fieldsetClass}>
      <legend className={legendClass}>1. Choose a brain</legend>
      {brain}
    </fieldset>
    <fieldset disabled={saving} className={fieldsetClass}>
      <legend className={legendClass}>2. Choose a voice and microphone engine</legend>
      {speech}
      {installPiper && <p className="text-xs text-port-text-muted">The setup button installs the Piper speech engine and downloads your selected voice. If you use local Whisper, its missing files are installed too.</p>}
      {!installPiper && cfg.stt?.engine === 'whisper' && <p className="text-xs text-port-text-muted">The setup button installs any missing local Whisper files.</p>}
    </fieldset>
    <div className="rounded-lg border border-port-border bg-port-bg p-3">
      <button type="button" aria-expanded={showOptional} aria-controls={optionalId} onClick={() => setShowOptional(!showOptional)}
        className="min-h-11 text-left text-sm font-semibold text-port-text">
        Realtime speech and animated avatar (optional)
      </button>
      <p className="text-xs text-port-text-muted">You can test a standard call without either.</p>
      <fieldset id={optionalId} hidden={!showOptional} disabled={saving} className="mt-2 space-y-2">
        <legend className="sr-only">Optional call features</legend>
      <label className="flex min-h-11 items-center gap-2 text-sm text-port-text">
        <input type="checkbox" checked={cfg.realtime?.enabled === true} onChange={(e) => patch('realtime.enabled', e.target.checked)} />
        Enable realtime speech-to-speech calls
      </label>
      <p className="text-xs text-port-text-muted">Standard Voice works without realtime audio. To use realtime calls, install Sophon separately in the Realtime voice tab.</p>
      <label className="flex min-h-11 items-center gap-2 text-sm text-port-text">
        <input type="checkbox" checked={cfg.avatar?.autoStart !== false} onChange={(e) => patch('avatar.autoStart', e.target.checked)} />
        Start an installed avatar automatically
      </label>
      <p className="text-xs text-port-text-muted">AvatarForcing is optional. Install it separately in Video feed if you want an animated portrait.</p>
      </fieldset>
    </div>
    {error && <p role="alert" className="text-sm text-port-error-text">{error}</p>}
    <div className="flex flex-wrap items-center gap-3">
      <button type="button" disabled={saving} onClick={onSave} className="port-btn port-btn-primary min-h-11">
        {saving ? 'Setting up Voice…' : buttonLabel}
      </button>
      {cfg.enabled && !error && !installPiper && !saving && <>
        <button type="button" disabled={saving || testing || ttsDirty} onClick={onTest} className="min-h-11 rounded-lg border border-port-border px-3 text-sm text-port-text disabled:opacity-50">
          {testing ? 'Testing voice…' : 'Test installed voice'}
        </button>
        {onOpenCall
          ? <button type="button" onClick={onOpenCall} className="min-h-11 text-sm text-port-accent-text">Back to call console</button>
          : <Link to="/voice/call" className="text-sm text-port-accent-text">Open call console</Link>}
      </>}
    </div>
  </section>;
}
