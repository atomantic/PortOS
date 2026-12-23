/**
 * CodeSongLibrary — the code studio's track search: one field that finds the
 * shipped demos and every song saved as a code take as you type, opens the
 * one you pick in the editor, and starts a new track from a template.
 *
 * Saved songs come from the server a page at a time (`/tracks/code-songs`),
 * searched there so the query covers the whole library, not the loaded page.
 * Rows carry no code; picking one fetches that track and reads the take's
 * recorded source. Demos are bundled, so they filter in the browser.
 *
 * The field is a combobox: the list opens on focus, arrow keys move through
 * it, Enter opens the highlighted row, Escape closes it. "New track" is
 * always the first row.
 */

import { useEffect, useId, useRef, useState } from 'react';
import { Loader2, Music, Plus, Search } from '../../icons';
import useCancelableDebounce from '../../../hooks/useCancelableDebounce';
import { listCodeSongs } from '../../../services/apiTracks.js';
import { loadSavedCodeSong } from './savedCodeSong.js';
import { formatDate, formatDurationSec } from '../../../lib/formatters';
import { FIELD_CLASS, GHOST_BTN } from '../designerStyles';

const PAGE = 30;
const SEARCH_DELAY_MS = 250;
const ROW_CLASS = 'flex w-full min-w-0 items-center gap-3 rounded border border-transparent px-3 py-2 text-left hover:border-port-accent aria-selected:border-port-accent aria-selected:bg-port-bg disabled:opacity-50 min-h-[44px]';

const matches = (words, ...fields) => {
  const haystack = fields.join(' ').toLowerCase();
  return words.every((word) => haystack.includes(word));
};

/**
 * `demos`: `[{ id, title, language, song }]`. `languages`: `{ [id]: label }`,
 * the languages the editor can open. `onPick({ title, language, code, trackId? })`.
 * `onNew()` starts a new track. `current` is the open track's title, shown in the empty field.
 * DAW hosts supply a paged `searchSaved` and select its summary row via `onSavedPick`.
 */
export default function CodeSongLibrary({ demos = [], languages = {}, onPick, onNew, current = '', disabled = false, searchSaved = listCodeSongs, onSavedPick, newTrackHint = 'Start in the selected language' }) {
  const listId = useId();
  const optionId = (index) => `${listId}-option-${index}`;
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const rootRef = useRef(null);
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  // null until the first page of this search arrives; `failed` keeps a load error apart from an empty library.
  const [page, setPage] = useState({ items: null, total: 0, failed: false, search: '' });
  const [loadingMore, setLoadingMore] = useState(false);
  const [opening, setOpening] = useState(null);
  const requestRef = useRef(0);
  const inputRef = useRef(null);
  const [schedule, cancel] = useCancelableDebounce();

  useEffect(() => {
    if (!open) return undefined;
    const request = ++requestRef.current;
    setPage({ items: null, total: 0, failed: false, search });
    searchSaved({ q: search, limit: PAGE }, { silent: true })
      .then((res) => {
        if (request !== requestRef.current) return;
        setPage({ items: Array.isArray(res?.items) ? res.items : [], total: Number(res?.total) || 0, failed: false, search });
      })
      .catch(() => {
        if (request === requestRef.current) setPage({ items: [], total: 0, failed: true, search });
      });
    return () => { requestRef.current += 1; };
  }, [open, search, searchSaved]);

  const type = (value) => {
    setQuery(value);
    setOpen(true);
    // Typing aims at the first match; an empty field aims at New track.
    setActive(value.trim() ? 1 : 0);
    schedule(() => setSearch(value.trim()), SEARCH_DELAY_MS);
  };
  const close = () => {
    cancel();
    setQuery('');
    setSearch('');
    setActive(0);
    setOpen(false);
  };

  // A press anywhere outside the field and its list closes the list.
  useEffect(() => {
    if (!open) return undefined;
    const onPress = (event) => { if (!rootRef.current?.contains(event.target)) close(); };
    document.addEventListener('pointerdown', onPress);
    return () => document.removeEventListener('pointerdown', onPress);
  }, [open]);

  const loadMore = async () => {
    const request = requestRef.current;
    setLoadingMore(true);
    const res = await searchSaved({ q: search, limit: PAGE, offset: page.items.length }).catch(() => null);
    setLoadingMore(false);
    if (request !== requestRef.current || !Array.isArray(res?.items)) return;
    setPage((prev) => ({ ...prev, items: [...prev.items, ...res.items], total: Number(res.total) || prev.total }));
  };

  const openSaved = async (row) => {
    if (onSavedPick) {
      onSavedPick(row);
      close();
      return;
    }
    setOpening(row.trackId);
    const song = await loadSavedCodeSong(row.trackId, row.renderId).catch(() => null);
    setOpening(null);
    if (!song) return;
    onPick?.({ ...song, title: song.title || row.title });
    close();
  };

  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const shownDemos = demos.filter((demo) => matches(words, demo.title, languages[demo.language] || demo.language, 'demo'));
  // Hide prior results while the debounced query catches up, including for keyboard picks.
  const settled = query.trim() === search && page.search === search;
  const saved = settled ? page.items || [] : [];

  // One flat list for the keyboard: New track, then saved songs, then demos.
  const options = [
    { key: 'new', run: () => { onNew?.(); close(); } },
    ...saved.map((row) => ({ key: `saved-${row.trackId}-${row.renderId || ''}`, row, disabled: (!onSavedPick && !languages[row.language]) || opening !== null, run: () => openSaved(row) })),
    ...shownDemos.map((demo) => ({ key: `demo-${demo.id}`, demo, run: () => { onPick?.({ title: demo.title, language: demo.language, code: demo.song }); close(); } })),
  ];
  const pendingSearch = !settled || page.items === null;
  const at = Math.min(active, options.length - 1);
  const step = (by) => {
    for (let next = at + by; next >= 0 && next < options.length; next += by) {
      if (!options[next].disabled) { setActive(next); return; }
    }
  };
  const onKeyDown = (event) => {
    if (event.key === 'Escape') {
      if (!open) return;
      event.preventDefault();
      close();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) setOpen(true);
      else step(event.key === 'ArrowDown' ? 1 : -1);
    } else if (event.key === 'Enter' && open && !event.repeat) {
      event.preventDefault();
      if (!options[at].disabled && !(query.trim() && at === 0 && active !== 0)) options[at].run();
    }
  };
  const optionProps = (index) => ({
    id: optionId(index),
    role: 'option',
    'aria-selected': index === at,
    type: 'button',
    className: ROW_CLASS,
    // Keep focus in the field so the list does not close before the click lands.
    onMouseDown: (event) => event.preventDefault(),
    onMouseEnter: () => setActive(index),
  });

  return (
    // The list hangs from the host's toolbar row (its nearest positioned ancestor), not from the
    // field, so on a phone it spans the row instead of running off the screen's edge.
    <div ref={rootRef} className="min-w-0 flex-1">
      <div className="relative">
      <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-500" aria-hidden="true" />
      <input
        ref={inputRef}
        type="search"
        role="combobox"
        aria-label="Search tracks"
        aria-expanded={open && !disabled}
        aria-controls={open && !disabled ? listId : undefined}
        aria-autocomplete="list"
        aria-activedescendant={open && !disabled ? optionId(at) : undefined}
        autoComplete="off"
        maxLength={200}
        value={query}
        disabled={disabled}
        onChange={(event) => type(event.target.value)}
        onFocus={() => setOpen(true)}
        onClick={() => setOpen(true)}
        onKeyDown={onKeyDown}
        placeholder={current || 'Search tracks…'}
        title={current ? `Open: ${current}` : undefined}
        className={`${FIELD_CLASS} min-h-[40px] pl-9`}
      />
      </div>
      {open && !disabled && (
        <div className="absolute left-0 right-0 top-full z-30 mt-1 max-h-[60vh] max-w-[28rem] space-y-2 overflow-auto rounded-lg border border-port-border bg-port-card p-2 shadow-xl">
          <div id={listId} role="listbox" aria-label="Tracks" className="space-y-1">
            {options.map((option, index) => {
              if (option.key === 'new') {
                return (
                  <div key={option.key} role="presentation">
                    <button {...optionProps(index)} onClick={option.run}>
                      <Plus className="h-4 w-4 shrink-0 text-port-accent" aria-hidden="true" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm text-white">New track</span>
                        <span className="block truncate text-xs text-gray-500">{newTrackHint}</span>
                      </span>
                    </button>
                  </div>
                );
              }
              if (option.row) {
                const { row } = option;
                return (
                  <div key={option.key} role="presentation">
                    <button
                      {...optionProps(index)}
                      disabled={option.disabled}
                      title={onSavedPick || languages[row.language] ? undefined : `${row.language} songs can no longer be opened here`}
                      onClick={option.run}
                    >
                      {opening === row.trackId
                        ? <Loader2 className="h-4 w-4 shrink-0 animate-spin text-gray-400" aria-hidden="true" />
                        : <Music className="h-4 w-4 shrink-0 text-gray-400" aria-hidden="true" />}
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm text-white">{row.title || 'Untitled'}</span>
                        <span className="block truncate text-xs tabular-nums text-gray-500">
                          {[row.artist, languages[row.language] || row.language, row.tempoBpm ? `${row.tempoBpm} BPM` : '', row.durationSec ? formatDurationSec(row.durationSec) : '', row.savedAt ? formatDate(row.savedAt) : ''].filter(Boolean).join(' · ')}
                        </span>
                      </span>
                    </button>
                  </div>
                );
              }
              const { demo } = option;
              return (
                <div key={option.key} role="presentation">
                  <button {...optionProps(index)} onClick={option.run}>
                    <Music className="h-4 w-4 shrink-0 text-port-accent" aria-hidden="true" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm text-white">{demo.title}</span>
                      <span className="block truncate text-xs text-gray-500">Demo · {languages[demo.language] || demo.language}</span>
                    </span>
                  </button>
                </div>
              );
            })}
          </div>
          {pendingSearch && (
            <p role="status" className="flex items-center gap-2 px-1 text-xs text-gray-500"><Loader2 className="h-3.5 w-3.5 animate-spin" />Loading your songs…</p>
          )}
          {!pendingSearch && page.failed && <p role="alert" className="px-1 text-xs text-port-error">Your saved songs could not be loaded.</p>}
          {!pendingSearch && !page.failed && !saved.length && !shownDemos.length && (
            <p className="px-1 text-xs text-gray-500">No songs match.</p>
          )}
          {!pendingSearch && !page.failed && !saved.length && !search && shownDemos.length > 0 && (
            <p className="px-1 text-xs text-gray-500">Songs you save as a take appear here.</p>
          )}
          {!pendingSearch && saved.length < page.total && (
            <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={loadMore} disabled={loadingMore} className={GHOST_BTN}>
              {loadingMore && <Loader2 className="h-4 w-4 animate-spin" />}
              <span>Show more ({page.total - saved.length})</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
