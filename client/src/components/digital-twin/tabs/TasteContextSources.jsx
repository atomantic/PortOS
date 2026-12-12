import { formatCount } from '../../../lib/formatters';
import TwinContextChip from '../TwinContextChip';

export default function TasteContextSources({ sources }) {
  if (!sources?.length) return null;

  const truncated = sources.some(source => source.sentChars < source.chars);
  return (
    <div className="mt-2">
      <TwinContextChip context={{ truncated }} />
      <ul aria-label="Context sources" className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-gray-400">
        {sources.map(source => {
          if (typeof source === 'string') return <li key={source}>{source}</li>;
          const { name, chars, sentChars } = source;
          return (
            <li key={name}>
              {name}
              {sentChars === 0 ? ' (omitted)' : sentChars < chars
                ? ` (${formatCount(sentChars)} of ${formatCount(chars)} characters)`
                : ''}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
