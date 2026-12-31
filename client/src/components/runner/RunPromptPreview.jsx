/**
 * What a run will send, from the server's preview: each block PortOS adds as a
 * chip with its count, and the exact full text to show and copy. An over-limit
 * prompt is named with its count and the limit, never shortened. A run that
 * sends the typed text alone shows nothing, except a continuation.
 */
import SentPromptPanel from '../media/SentPromptPanel';
import ListLoadError from '../ui/ListLoadError';
import { formatCount } from '../../lib/formatters';

const chars = (n) => `${formatCount(n)} characters`;

export default function RunPromptPreview({ instructions, preview, continuation = false }) {
  const noun = continuation ? 'continuation prompt' : 'prompt';
  const built = preview.preview;
  const additions = (built?.parts || [])
    .filter(part => part.id !== 'instructions')
    .map(part => ({ id: part.id, label: `${part.label} (${chars(part.chars)})`, text: part.text }));
  const model = built?.limit?.model || 'the selected model';

  return (
    <>
      {preview.status === 'error' && (
        <ListLoadError what={`the ${noun}`} error={preview.error} onRetry={preview.retry} />
      )}
      {built && (continuation || additions.length > 0) && (
        <div className="space-y-2 text-xs">
          <p className="text-port-text-muted" data-testid="run-prompt-count">
            {`Prompt: ${chars(built.chars)}`}
            {built.limit ? `, limit ${chars(built.limit.maxChars)} for ${model}` : ', no known limit for the selected model'}
          </p>
          {built.overLimit && (
            <p role="alert" className="text-port-error">
              {`The ${noun} is ${chars(built.chars)}, over the limit of ${chars(built.limit.maxChars)} for ${model}. Nothing is cut: choose a model with a larger context window.`}
            </p>
          )}
          <SentPromptPanel prompt={instructions} sentPrompt={built.prompt} additions={additions} alwaysShowFull />
        </div>
      )}
      {preview.status === 'loading' && <p className="text-xs text-port-text-muted" role="status">Building the {noun}…</p>}
    </>
  );
}
