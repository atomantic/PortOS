/**
 * The Code Runner's resume banner: the provider and model the continuation runs on, and the server's exact prompt as labelled parts with counts.
 *
 * Every part PortOS adds to the new instructions (previous prompt, previous
 * output, error, suggested fix) is a chip that opens to its full text; "Show
 * full prompt" shows and copies the exact text the server will send. An
 * over-limit prompt is named with its count and the limit, never shortened.
 */
import { Info, X } from '../icons';
import SentPromptPanel from '../media/SentPromptPanel';
import ProviderModelSelector from '../ProviderModelSelector';
import ListLoadError from '../ui/ListLoadError';
import { formatCount } from '../../lib/formatters';

const chars = (n) => `${formatCount(n)} characters`;

export default function ContinuationBanner({ context, instructions, runsOn, picker, preview, onDismiss }) {
  const failed = context.success === false;
  const tone = failed ? 'text-port-warning' : 'text-port-success';
  const built = preview.preview;
  const additions = (built?.parts || [])
    .filter(part => part.id !== 'instructions')
    .map(part => ({ id: part.id, label: `${part.label} (${chars(part.chars)})`, text: part.text }));

  return (
    <div className={`${failed ? 'bg-port-warning/10 border-port-warning/30' : 'bg-port-success/10 border-port-success/30'} border rounded-xl p-4 space-y-3`} data-testid="continuation-banner">
      <div className="flex items-start justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <Info size={18} className={tone} aria-hidden="true" />
          <span className={`font-medium ${tone}`}>{failed ? 'Resuming Failed Run' : 'Continuing Previous Conversation'}</span>
          <span className="text-xs text-gray-300 bg-port-card px-2 py-0.5 rounded break-all" data-testid="continuation-runs-on">
            Runs on {runsOn}
          </span>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-400 hover:text-white"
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

      {preview.status === 'error' && (
        <ListLoadError what="the continuation prompt" error={preview.error} onRetry={preview.retry} />
      )}
      {built && (
        <div className="space-y-2 text-xs">
          <p className="text-gray-400" data-testid="continuation-count">
            {`Prompt: ${chars(built.chars)}`}
            {built.limit ? `, limit ${chars(built.limit.maxChars)} for ${built.limit.model || 'the selected model'}` : ', no known limit for the selected model'}
          </p>
          {built.overLimit && (
            <p role="alert" className="text-port-error">
              {`The continuation prompt is ${chars(built.chars)}, over the limit of ${chars(built.limit.maxChars)} for ${built.limit.model || 'the selected model'}. Nothing is cut: choose a model with a larger context window.`}
            </p>
          )}
          <SentPromptPanel prompt={instructions} sentPrompt={built.prompt} additions={additions} alwaysShowFull />
        </div>
      )}
      {preview.status === 'loading' && <p className="text-xs text-gray-500" role="status">Building the continuation prompt…</p>}
    </div>
  );
}
