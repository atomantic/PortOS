/**
 * CodeSongLibrary — the code studio's song picker: search the shipped demos
 * and every song saved as a code take, and open one in the editor.
 *
 * Saved songs come from the server a page at a time (`/tracks/code-songs`),
 * searched there so the query covers the whole library, not the loaded page.
 * Rows carry no code; picking one fetches that track and reads the take's
 * recorded source. Demos are bundled, so they filter in the browser.
 */

import { useEffect, useRef, useState } from 'react';
import Modal from '../../ui/Modal';
import { Loader2, Music, Search, X } from '../../icons';
import useCancelableDebounce from '../../../hooks/useCancelableDebounce';
import { getTrack, listCodeSongs } from '../../../services/apiTracks.js';
import { formatDate, formatDurationSec } from '../../../lib/formatters';
import { FIELD_CLASS, GHOST_BTN } from '../designerStyles';

const PAGE = 30;
const SEARCH_DELAY_MS = 250;
const ROW_CLASS = 'flex w-full min-w-0 items-center gap-3 rounded border border-port-border px-3 py-2 text-left hover:border-port-accent disabled:opacity-50 min-h-[44px]';

const matches = (words, ...fields) => {
  const haystack = fields.join(' ').toLowerCase();
  return words.every((word) => haystack.includes(word));
};

/**
 * `demos`: `[{ id, title, language, song }]`. `languages`: `{ [id]: label }`,
 * the languages the editor can open. `onPick({ title, language, code, trackId? })`.
 */
export default function CodeSongLibrary({ open, onClose, demos = [], languages = {}, onPick }) {
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  // null until the first page of this search arrives; `failed` keeps a load error apart from an empty library.
  const [page, setPage] = useState({ items: null, total: 0, failed: false });
  const [loadingMore, setLoadingMore] = useState(false);
  const [opening, setOpening] = useState(null);
  const requestRef = useRef(0);
  const inputRef = useRef(null);
  const [schedule, cancel] = useCancelableDebounce();

  useEffect(() => {
    if (!open) return undefined;
    const request = ++requestRef.current;
    setPage({ items: null, total: 0, failed: false });
    listCodeSongs({ q: search, limit: PAGE }, { silent: true })
      .then((res) => {
        if (request !== requestRef.current) return;
        setPage({ items: Array.isArray(res?.items) ? res.items : [], total: Number(res?.total) || 0, failed: false });
      })
      .catch(() => {
        if (request === requestRef.current) setPage({ items: [], total: 0, failed: true });
      });
    return () => { requestRef.current += 1; };
  }, [open, search]);

  const type = (value) => {
    setQuery(value);
    schedule(() => setSearch(value.trim()), SEARCH_DELAY_MS);
  };
  const close = () => {
    cancel();
    setQuery('');
    setSearch('');
    onClose?.();
  };

  const loadMore = async () => {
    const request = requestRef.current;
    setLoadingMore(true);
    const res = await listCodeSongs({ q: search, limit: PAGE, offset: page.items.length }).catch(() => null);
    setLoadingMore(false);
    if (request !== requestRef.current || !Array.isArray(res?.items)) return;
    setPage((prev) => ({ ...prev, items: [...prev.items, ...res.items], total: Number(res.total) || prev.total }));
  };

  const openSaved = async (row) => {
    setOpening(row.trackId);
    const track = await getTrack(row.trackId).catch(() => null);
    setOpening(null);
    if (!track) return;
    const take = (track.renders || []).find((render) => render.id === row.renderId);
    const code = take?.codeProvenance?.source;
    if (!code) return;
    onPick?.({ title: track.title || row.title, language: row.language, code, trackId: row.trackId });
    close();
  };

  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const shownDemos = demos.filter((demo) => matches(words, demo.title, languages[demo.language] || demo.language, 'demo'));
  const saved = page.items || [];

  return (
    <Modal open={open} onClose={close} size="lg" align="top" ariaLabel="Song library" initialFocusRef={inputRef} panelClassName="rounded-lg border border-port-border bg-port-card">
      <div className="space-y-3 p-3">
        <div className="flex items-center gap-2">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-500" aria-hidden="true" />
            <input
              ref={inputRef}
              type="search"
              aria-label="Search songs"
              value={query}
              onChange={(event) => type(event.target.value)}
              placeholder="Search songs…"
              className={`${FIELD_CLASS} pl-9`}
            />
          </div>
          <button type="button" onClick={close} aria-label="Close library" className={GHOST_BTN}>
            <X className="h-4 w-4" />
          </button>
        </div>

        <ul aria-label="Songs" className="space-y-1.5">
          {saved.map((row) => {
            const openable = !!languages[row.language];
            return (
              <li key={row.trackId}>
                <button
                  type="button"
                  className={ROW_CLASS}
                  disabled={!openable || opening !== null}
                  title={openable ? undefined : `${row.language} songs can no longer be opened here`}
                  onClick={() => openSaved(row)}
                >
                  {opening === row.trackId
                    ? <Loader2 className="h-4 w-4 shrink-0 animate-spin text-gray-400" aria-hidden="true" />
                    : <Music className="h-4 w-4 shrink-0 text-gray-400" aria-hidden="true" />}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm text-white">{row.title || 'Untitled'}</span>
                    <span className="block truncate text-xs tabular-nums text-gray-500">
                      {[languages[row.language] || row.language, row.tempoBpm ? `${row.tempoBpm} BPM` : '', row.durationSec ? formatDurationSec(row.durationSec) : '', row.savedAt ? formatDate(row.savedAt) : ''].filter(Boolean).join(' · ')}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
          {shownDemos.map((demo) => (
            <li key={`demo-${demo.id}`}>
              <button
                type="button"
                className={ROW_CLASS}
                onClick={() => { onPick?.({ title: demo.title, language: demo.language, code: demo.song }); close(); }}
              >
                <Music className="h-4 w-4 shrink-0 text-port-accent" aria-hidden="true" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm text-white">{demo.title}</span>
                  <span className="block truncate text-xs text-gray-500">Demo · {languages[demo.language] || demo.language}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>

        {page.items === null && (
          <p role="status" className="flex items-center gap-2 text-xs text-gray-500"><Loader2 className="h-3.5 w-3.5 animate-spin" />Loading your songs…</p>
        )}
        {page.failed && <p role="alert" className="text-xs text-port-error">Your saved songs could not be loaded.</p>}
        {page.items !== null && !page.failed && !saved.length && !shownDemos.length && (
          <p className="text-xs text-gray-500">No songs match.</p>
        )}
        {page.items !== null && !page.failed && !saved.length && !search && shownDemos.length > 0 && (
          <p className="text-xs text-gray-500">Songs you save as a take appear here.</p>
        )}
        {saved.length < page.total && (
          <button type="button" onClick={loadMore} disabled={loadingMore} className={GHOST_BTN}>
            {loadingMore && <Loader2 className="h-4 w-4 animate-spin" />}
            <span>Show more ({page.total - saved.length})</span>
          </button>
        )}
      </div>
    </Modal>
  );
}
