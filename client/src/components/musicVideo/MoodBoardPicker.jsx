import { sortByLabel } from '../../lib/sortByLabel.js';
import { listMoodBoardNames } from '../../services/apiMoodBoard.js';
import useListResource from '../../hooks/useListResource.js';
import ListLoadError from '../ui/ListLoadError.jsx';

// Module-level so the hook's fetcher identity is stable across renders.
const fetchBoards = () => listMoodBoardNames({ silent: true });

/**
 * Pick an existing mood board for an autonomous run to reuse, or leave it on
 * "Generate from the prompt". A saved id whose board no longer exists stays
 * listed so the saved choice is never silently dropped.
 */
export default function MoodBoardPicker({ id, value, onChange }) {
  const { items: boards, state, error, retry } = useListResource(fetchBoards);
  // Only a settled read can say a board is gone; loading or failed says nothing.
  const missing = state === 'ready' && value && !boards.some((b) => b.id === value);

  return (
    <div>
      <label htmlFor={id} className="block text-xs text-port-text-muted mb-1">Mood board</label>
      <select
        id={id}
        value={value || ''}
        onChange={(e) => onChange(e.target.value)}
        className="w-full min-w-0 bg-port-bg border border-port-border rounded px-2 py-1.5 text-sm"
      >
        <option value="">Generate one from the prompt</option>
        {value && state !== 'ready' && <option value={value}>{value}</option>}
        {missing && <option value={value}>{value} (not found)</option>}
        {sortByLabel(boards).map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
      </select>
      {state === 'error' && <ListLoadError what="the mood boards" error={error} onRetry={retry} className="mt-1" />}
      <p className="text-[11px] text-port-text-muted mt-1">Pick an existing board to reuse its style instead of generating a new one.</p>
    </div>
  );
}
