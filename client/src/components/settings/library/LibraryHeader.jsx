import { Download, ExternalLink, Play } from '../../icons';
import BrailleSpinner from '../../BrailleSpinner';
import { controlLmStudioService, controlOllamaService } from '../../../services/apiLocalLlm.js';
import { LOCAL_LLM_BACKENDS as BACKENDS, localLlmBackendLabel as labelFor } from '../../../lib/localLlmBackends.js';
import { formatCount } from '../../../lib/formatters.js';

const btnClass = 'flex items-center gap-1.5 px-2 py-1 pointer-coarse:min-h-11 text-xs font-medium rounded transition-colors disabled:opacity-50';

function Choices({ label, options, value, onChange }) {
  return (
    <div role="group" aria-label={label} className="flex items-center gap-1.5 pointer-coarse:gap-2">
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          aria-pressed={value === option.id}
          onClick={() => onChange(option.id)}
          className={`px-2.5 py-1 pointer-coarse:min-h-11 text-xs rounded transition-colors ${value === option.id ? 'bg-port-accent/20 text-port-accent' : 'bg-port-bg text-port-text-muted hover:text-port-text'}`}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/**
 * What the library shows (installed models, recommendations or a Hugging Face search) and for
 * which backend, plus what stands in the way when that backend is missing or stopped.
 * `installedCount` is null while PortOS cannot tell how many models are installed.
 */
export default function LibraryHeader({
  source, onSourceChange, installedCount, selected, setSelected, selectedData,
  actionInProgress, busy, installRuntimeBackend, runAction,
}) {
  const sources = [
    { id: 'installed', label: installedCount == null ? 'Installed' : `Installed (${formatCount(installedCount)})` },
    { id: 'recommended', label: 'Recommended' },
    { id: 'huggingface', label: 'Hugging Face' },
  ];
  const selectedOllamaStartupAction = selectedData?.service?.supported ? 'enable' : 'start';
  const selectedOllamaStartupLabel = selectedData?.service?.supported ? 'Run at Startup' : 'Start Ollama';

  return (
    <>
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <h2 id="llm-library-heading" className="text-sm font-medium text-port-text">Models</h2>
        <div className="flex items-center gap-x-4 gap-y-2 flex-wrap sm:justify-end">
          <Choices label="Model source" options={sources} value={source} onChange={onSourceChange} />
          <Choices label="Model backend" options={BACKENDS} value={selected} onChange={setSelected} />
        </div>
      </div>

      {selectedData && !selectedData.available && !selectedData.disabled && (
        <div className="flex items-center gap-2 flex-wrap text-xs text-port-warning">
          <span>
            {selectedData.installed
              ? selected === 'ollama'
                ? `${labelFor(selected)} isn't running — use the controls to start it or keep it running at login.`
                : selectedData.hasCli
                  ? `${labelFor(selected)}'s local server isn't running — start it here or enable it in the app.`
                  : `${labelFor(selected)} isn't running — launch the app and enable the local server.`
              : `${labelFor(selected)} isn't installed yet.`}
          </span>
          {!selectedData.installed && selectedData.canAutoInstall && (
            <button
              onClick={() => installRuntimeBackend(selected)}
              disabled={busy}
              className={`${btnClass} bg-port-accent/20 hover:bg-port-accent/30 text-port-accent`}
            >
              {actionInProgress === `runtime-install-${selected}` ? <BrailleSpinner /> : <Download size={12} />}
              Install {labelFor(selected)}
            </button>
          )}
          {!selectedData.installed && !selectedData.canAutoInstall && selectedData.downloadUrl && (
            <a
              href={selectedData.downloadUrl}
              target="_blank"
              rel="noopener noreferrer"
              className={`${btnClass} bg-port-border hover:bg-port-border/70 text-white no-underline`}
            >
              <ExternalLink size={12} />
              Download {labelFor(selected)}
            </a>
          )}
          {selected === 'ollama' && selectedData.installed && selectedData.canControl && (
            <button
              onClick={() => runAction(
                `ollama-service-${selectedOllamaStartupAction}-models`,
                () => controlOllamaService(selectedOllamaStartupAction),
                selectedOllamaStartupAction === 'enable' ? 'Ollama will run at login' : 'Ollama is running',
                { ollamaService: true }
              )}
              disabled={busy}
              className={`${btnClass} bg-port-accent/20 hover:bg-port-accent/30 text-port-accent`}
            >
              {actionInProgress === `ollama-service-${selectedOllamaStartupAction}-models` ? <BrailleSpinner /> : <Play size={12} />}
              {selectedOllamaStartupLabel}
            </button>
          )}
          {selected === 'lmstudio' && selectedData.installed && selectedData.hasCli && (
            <button
              onClick={() => runAction(
                'lmstudio-service-start-models',
                () => controlLmStudioService('start'),
                'LM Studio server is running',
              )}
              disabled={busy}
              className={`${btnClass} bg-port-accent/20 hover:bg-port-accent/30 text-port-accent`}
            >
              {actionInProgress === 'lmstudio-service-start-models' ? <BrailleSpinner /> : <Play size={12} />}
              Start LM Studio
            </button>
          )}
        </div>
      )}
    </>
  );
}
