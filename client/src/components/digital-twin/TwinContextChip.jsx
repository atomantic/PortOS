import { formatCount } from '../../lib/formatters';

/**
 * Labelled chip shown when the server shortened twin-document context to its
 * budget before sending it to the model. `context` is the analyzer result's
 * `{ truncated, chars?, limit? }`; counts are optional when shown per source.
 */
export default function TwinContextChip({ context }) {
  if (context?.truncated !== true) return null;
  return (
    <span
      data-testid="twin-context-chip"
      className="text-xs px-1.5 py-0.5 rounded bg-port-warning/20 text-port-warning"
    >
      {context.limit == null
        ? 'Twin context shortened to fit'
        : `Twin documents shortened to fit (${formatCount(context.chars)} of the ${formatCount(context.limit)}-character limit)`}
    </span>
  );
}
