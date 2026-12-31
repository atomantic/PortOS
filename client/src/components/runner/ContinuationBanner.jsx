/**
 * The Code Runner's resume banner: the provider and model the continuation runs on, and the server's exact prompt as labelled parts with counts.
 *
 * Every part PortOS adds to the new instructions (previous prompt, previous
 * output, error, suggested fix) is a chip that opens to its full text; "Show
 * full prompt" shows and copies the exact text the server will send. An
 * over-limit prompt is named with its count and the limit, never shortened.
 */
import { Info, X } from '../icons';
import RunPromptPreview from './RunPromptPreview';
import ProviderModelSelector from '../ProviderModelSelector';
import ListLoadError from '../ui/ListLoadError';

export default function ContinuationBanner({ context, instructions, runsOn, picker, preview, onDismiss }) {
  const failed = context.success === false;
  const tone = failed ? 'text-port-warning' : 'text-port-success';

  return (
    <div className={`${failed ? 'bg-port-warning/10 border-port-warning/30' : 'bg-port-success/10 border-port-success/30'} border rounded-xl p-4 space-y-3`} data-testid="continuation-banner">
      <div className="flex items-start justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <Info size={18} className={tone} aria-hidden="true" />
          <span className={`font-medium ${tone}`}>{failed ? 'Resuming Failed Run' : 'Continuing Previous Conversation'}</span>
          <span className="text-xs text-port-text bg-port-card px-2 py-0.5 rounded break-all" data-testid="continuation-runs-on">
            Runs on {runsOn}
          </span>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-port-text-muted hover:text-port-text"
          title="Dismiss context"
          aria-label="Dismiss context"
        >
          <X size={16} />
        </button>
      </div>

      <ProviderModelSelector
        providers={picker.providers}
        loading={picker.loading}
        compose={false}
        compact
        alwaysShowModel
        emptyModelOption="Provider default"
        selectedProviderId={picker.selectedProviderId}
        selectedModel={picker.selectedModel}
        availableModels={picker.availableModels}
        onProviderChange={picker.setSelectedProviderId}
        onModelChange={picker.setSelectedModel}
        label="Resume provider"
        modelLabel="Resume model"
      />
      {picker.error && <ListLoadError what="AI providers" error={picker.error} onRetry={picker.retry} />}

      <RunPromptPreview instructions={instructions} preview={preview} continuation />
    </div>
  );
}
