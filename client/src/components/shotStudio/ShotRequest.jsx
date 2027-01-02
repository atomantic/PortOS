// The exact request a frame or clip render sends: its prompt with every addition, its inputs and the renderer's limit.

import { formatCount } from '../../lib/formatters.js';
import ModelInputPreview from '../media/ModelInputPreview.jsx';
import { ShotActions, ShotNotices, ShotToggle } from './ShotFormParts.jsx';

/**
 * `request` is `{ prompt, preview, text?, busy?, facts?, notices?, houseRules?, referencesIntro?, limit?, inputs?, onRetry?, testId? }`:
 * - `prompt` is what the director wrote and `preview` the server's answer, `{ preview, error }` as `useModelInputPreview` returns it.
 *   `text` stands in for both while there is no server preview.
 * - `busy` says what is being prepared, and `facts` are `{ label, value }` pairs such as the frame size.
 * - `notices` say why there is no request, or what it leaves out.
 * - `limit` is `{ used, max }` in characters, and `inputs` are the `ShotToggle`s for what goes with the prompt.
 */
export default function ShotRequest({ request }) {
  const { prompt = '', preview, text, busy, stale = false, facts = [], notices, houseRules, referencesIntro, limit, inputs = [], onRetry, testId } = request;
  const over = limit && limit.used > limit.max;
  const dimStale = stale && !preview?.error;
  return (
    <div className="min-w-0 space-y-1.5 rounded border border-port-border p-2 text-xs" data-testid={testId} aria-busy={Boolean(busy) || undefined} data-stale={dimStale || undefined}>
      <p aria-live="polite" className="text-port-text-muted">Sent to the model{busy && <span> · {busy}</span>}</p>
      {facts.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-port-text-muted tabular-nums">
          {facts.map((fact) => <span key={fact.label}>{fact.label} <strong className="text-port-text">{fact.value}</strong></span>)}
        </div>
      )}
      <ShotNotices notices={notices} />
      {text ? <p className="whitespace-pre-wrap break-words">{text}</p>
        : preview && (
          <div className={dimStale ? 'opacity-70 transition-opacity' : undefined}>
            <ModelInputPreview prompt={prompt} preview={preview} referencesIntro={referencesIntro} houseRules={houseRules} />
          </div>
        )}
      {preview?.error && onRetry && <ShotActions actions={[{ id: 'retry', label: 'Retry preview', onClick: onRetry }]} />}
      {limit && (
        <p className={over ? 'text-port-warning' : 'text-port-text-muted'}>
          {formatCount(limit.used)} of {formatCount(limit.max)} characters{over ? ' · shorten the prompt to render' : ''}
        </p>
      )}
      {inputs.length > 0 && <div className="flex flex-wrap gap-x-3 gap-y-1">{inputs.map((input) => <ShotToggle key={input.id} toggle={input} />)}</div>}
    </div>
  );
}
