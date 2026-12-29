import { sortByLabel } from '../../lib/sortByLabel.js';
import { Globe, Palette } from '../icons';
import { useCallback, useEffect, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { listMoodBoardNames } from '../../services/apiMoodBoard.js';
import { listUniverseNames, listUniverseStyles } from '../../services/apiUniverseBuilder.js';
import ListLoadError from '../ui/ListLoadError';
import { BOARD_FOLLOW_UNIVERSE, BOARD_NONE } from '../../lib/styleSourceChoice.js';

export { BOARD_FOLLOW_UNIVERSE, BOARD_NONE };

const rowsOf = (rows) => (Array.isArray(rows) ? rows : []);

const EMPTY_LISTS = { universes: [], universeStyles: {}, boards: [], loaded: false, error: null };

/**
 * Load the universes, their style tokens (keyed by id), and the mood boards.
 * `loaded` is true only after all three reads succeed; a failed read sets
 * `error` (with `retry`) instead, so the picker never reports "no mood boards"
 * for a list it could not read.
 */
export function useStyleSourceLists() {
  const [lists, setLists] = useState(EMPTY_LISTS);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setLists(EMPTY_LISTS);
    Promise.all([
      listUniverseNames({ silent: true }),
      listUniverseStyles({ silent: true }),
      listMoodBoardNames({ silent: true }),
    ]).then(([universes, styles, boards]) => {
      if (!active) return;
      setLists({
        universes: rowsOf(universes),
        universeStyles: Object.fromEntries(rowsOf(styles).map((row) => [row.id, row])),
        boards: rowsOf(boards),
        loaded: true,
        error: null,
      });
    }).catch((error) => {
      if (!active) return;
      setLists({ ...EMPTY_LISTS, error: error instanceof Error ? error : new Error('Request failed') });
    });
    return () => { active = false; };
  }, [attempt]);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { ...lists, retry };
}

/**
 * The universe + mood-board selects, the chosen universe's embrace/avoid tags,
 * and the empty-state hints. Fully controlled; `lists` comes from
 * `useStyleSourceLists()` so a page that needs the lists elsewhere loads once.
 */
export default function UniverseMoodBoardPicker({
  lists, universeId, moodBoardChoice, onUniverseChange, onBoardChoiceChange,
  idPrefix, labelClass, inputClass, universeLabel = 'Universe', compact = false,
}) {
  const { universes, universeStyles, boards, loaded, error, retry } = lists;
  const field = compact ? `${inputClass} pl-8! text-xs!` : inputClass;
  const icon = 'pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-port-accent-text';
  const activeStyle = universeId ? universeStyles[universeId] : null;
  const embrace = activeStyle?.influences?.embrace || [];
  const avoid = activeStyle?.influences?.avoid || [];
  // Keep a stored choice selectable before the lists load (or after the
  // record it names was deleted), so the select never shows another value.
  const universeKnown = !universeId || universes.some((u) => u.id === universeId);
  const canEdit = universeId && loaded && universeKnown && !activeStyle;
  const boardKnown = moodBoardChoice === BOARD_FOLLOW_UNIVERSE || moodBoardChoice === BOARD_NONE
    || boards.some((b) => b.id === moodBoardChoice);

  return (
    <>
      {error && <ListLoadError what="universes and mood boards" error={error} onRetry={retry} />}
      <div className={compact ? 'grid gap-1.5 @min-[17rem]:grid-cols-2' : 'grid grid-cols-1 gap-3 sm:grid-cols-2'}>
        <div className="relative min-w-0">
          {compact && (canEdit
            ? <Link aria-label="Edit its style guide" title="Edit universe style guide" to={`/universes/${encodeURIComponent(universeId)}`}
                className="absolute inset-y-0 left-0 flex w-8 items-center justify-center rounded-l-md text-port-accent-text hover:bg-port-accent/15">
                <Globe size={16} aria-hidden="true" />
              </Link>
            : <Globe size={16} aria-hidden="true" className={icon} />)}
          <label htmlFor={`${idPrefix}-universe`} className={compact ? 'sr-only' : labelClass}>{universeLabel}</label>
          <select id={`${idPrefix}-universe`} value={universeId} onChange={(e) => onUniverseChange(e.target.value)} className={field}>
            <option value="">No universe</option>
            {!universeKnown && <option value={universeId}>{loaded ? 'Universe not found' : universeId}</option>}
            {sortByLabel(universes).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
        </div>
        <div className="relative min-w-0">
          {compact && <Palette size={16} aria-hidden="true" className={icon} />}
          <label htmlFor={`${idPrefix}-board`} className={compact ? 'sr-only' : labelClass}>Mood board</label>
          <select id={`${idPrefix}-board`} value={moodBoardChoice} onChange={(e) => onBoardChoiceChange(e.target.value)} className={field}>
            <option value={BOARD_FOLLOW_UNIVERSE}>{compact ? (universeId ? 'Linked board' : 'Mood board') : "Universe's linked board"}</option>
            <option value={BOARD_NONE}>No mood board</option>
            {!boardKnown && <option value={moodBoardChoice}>{loaded ? 'Mood board not found' : moodBoardChoice}</option>}
            {sortByLabel(boards).map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
        </div>
      </div>
      {(embrace.length > 0 || avoid.length > 0) && (
        <div className="flex flex-wrap gap-1 text-[11px]" aria-label="Universe style tags">
          {embrace.slice(0, 12).map((token) => (
            <span key={`e-${token}`} className="rounded bg-port-accent/15 px-1.5 py-0.5 text-port-accent">{token}</span>
          ))}
          {avoid.slice(0, 6).map((token) => (
            <span key={`a-${token}`} className="rounded bg-port-error/15 px-1.5 py-0.5 text-port-error line-through">{token}</span>
          ))}
        </div>
      )}
      {!compact && canEdit && (
        <p className="text-xs text-port-text-muted">
          This universe has no style tokens yet, so only its notes and style references will be used.{' '}
          <Link to={`/universes/${encodeURIComponent(universeId)}`} className="text-port-accent hover:underline">Edit its style guide</Link>
        </p>
      )}
      {loaded && boards.length === 0 && (
        <p className="text-xs text-port-text-muted">
          {!compact && 'No mood boards yet. '}<Link to="/mood-boards" className="text-port-accent hover:underline">Create a mood board</Link>{!compact && ' to collect style references.'}
        </p>
      )}
    </>
  );
}
