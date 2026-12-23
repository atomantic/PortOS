/** Song creation and refinement through the official Suno account, with listen-only results. */
import { useLayoutEffect, useRef, useState } from 'react';
import {
  completeSunoConnection, connectSuno, disconnectSuno, generateSunoSong, getSunoCapabilities, getSunoStatus, listSunoLibrary, lookupSunoSong,
} from '../../services/apiMusic.js';
import { uuidv4 } from '../../lib/uuid.js';
import { FIELD_CLASS, GHOST_BTN, LABEL_CLASS, PRIMARY_BTN } from './designerStyles.js';

const OPTIONS = { silent: true };
const recordsById = (records) => [...new Map(records.map((song) => [song.id, song])).values()];

async function readConnection() {
  const url = new URL(window.location.href);
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const refused = url.searchParams.has('error');
  if (code || state || refused) {
    for (const key of ['code', 'state', 'error', 'error_description', 'error_uri', 'iss', 'scope']) url.searchParams.delete(key);
    window.history.replaceState(window.history.state, '', url);
    if (!code || !state || refused) throw new Error('Suno sign-in did not complete. Choose Connect to try again.');
    return completeSunoConnection({ origin: url.origin, code, state }, OPTIONS);
  }
  return getSunoStatus(OPTIONS);
}

/**
 * `onUseSong(songUrl)` adds an import action beside each submitted song, for a host that brings the finished audio back.
 * `importing` holds that action while the host's import runs.
 */
export default function SunoMcpPanel({ title, prompt, lyrics, disabled = false, onUseSong, importing = false }) {
  const connection = useRef(null);
  const submitting = useRef(false);
  // Only reuse a key when intentionally replaying unchanged input after an ambiguous response.
  const submission = useRef(null);
  const [connected, setConnected] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [operations, setOperations] = useState(null);
  const [operation, setOperation] = useState('create');
  const [query, setQuery] = useState('');
  const [library, setLibrary] = useState(null);
  const [source, setSource] = useState(null);
  const [continueAt, setContinueAt] = useState('');
  const [lyricsChoice, setLyricsChoice] = useState('designer');
  const [sourceLyrics, setSourceLyrics] = useState(null);
  const [results, setResults] = useState([]);
  const [notice, setNotice] = useState('');

  useLayoutEffect(() => {
    let current = true;
    connection.current ||= readConnection();
    connection.current.then(
      (status) => { if (current) setConnected(status.connected); },
      (error) => { if (current) { setConnected(false); setError(error.message); } },
    );
    return () => { current = false; };
  }, []);

  async function act(operation) {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try { await operation(); }
    catch (error) {
      if (error.code === 'SUNO_MCP_RECONNECT') {
        setConnected(false);
        setOperations(null);
        setLibrary(null);
        setSource(null);
        setResults([]);
      }
      setError(error.message);
    } finally { submitting.current = false; setBusy(false); }
  }

  async function connect() {
    const { authorizationUrl } = await connectSuno({ origin: window.location.origin }, OPTIONS);
    const target = new URL(authorizationUrl);
    if (target.origin !== 'https://studio-api-prod.suno.com' || target.pathname !== '/api/v2/external/oauth/authorize/') {
      throw new Error('PortOS did not receive a valid Suno sign-in link.');
    }
    window.location.assign(target.href);
  }

  const readLibrary = (next = false) => act(async () => {
    const text = (next ? library.query : query).trim();
    const cursor = next ? library.nextCursor : null;
    const page = await listSunoLibrary({ ...(text ? { query: text } : {}), ...(cursor ? { cursor } : {}) }, OPTIONS);
    setLibrary({ ...page, query: text, songs: recordsById([...(next ? library.songs : []), ...page.songs]) });
  });

  const selectSource = (song) => {
    setSource(song);
    setContinueAt('');
    setSourceLyrics(null);
    setLyricsChoice('designer');
  };

  const canCreate = operations?.includes(operation);
  const refined = operation !== 'create';
  const chosenLyrics = refined && lyricsChoice === 'source' ? sourceLyrics : lyrics?.trim() ? lyrics : null;
  const promptMax = refined || chosenLyrics ? 1000 : 3000;
  const canSend = canCreate && prompt.trim() && prompt.length <= promptMax && (!chosenLyrics || chosenLyrics.length <= 5000)
    && (!refined || source)
    && (operation !== 'extend' || (Number(continueAt) >= 0.4 && (source?.duration == null || Number(continueAt) < source.duration)));

  async function submit() {
    const request = {
      operation,
      ...(refined ? { id: source.id, style: prompt, ...(operation === 'extend' ? { continueAt: Number(continueAt) } : {}) }
        : { prompt, ...(chosenLyrics && title?.trim() ? { title } : {}) }),
      ...(chosenLyrics?.trim() ? { lyrics: chosenLyrics } : {}),
    };
    const body = JSON.stringify(request);
    if (submission.current?.body !== body || Date.now() - submission.current.createdAt >= 24 * 60 * 60 * 1000) {
      submission.current = { body, id: uuidv4(), createdAt: Date.now() };
    }
    const response = await generateSunoSong({ ...request, submissionId: submission.current.id }, OPTIONS);
    submission.current = null;
    setResults((current) => recordsById([...response.songs, ...current]));
    setNotice('Request sent. Suno saves the results to your library; open them there once ready.');
  }

  return (
    <section aria-label="Suno song generation" className="space-y-3 rounded-lg border border-port-border p-4">
      <h3 className="font-medium text-port-text">Suno</h3>
      <p className="text-sm text-gray-400">Create, cover, or extend songs with your Suno account. Generation spends song credits. {onUseSong ? 'Import a finished song to use its audio here.' : 'PortOS only links to Suno for listening and never downloads audio.'}</p>
      {error && <p role="alert" className="break-words text-sm text-port-error">{error}</p>}
      {notice && <p role="status" className="text-sm text-port-success">{notice}</p>}
      {connected === null && <p role="status" className="text-sm text-gray-400">Checking the Suno connection…</p>}
      {connected === false && <button type="button" className={PRIMARY_BTN} disabled={busy} onClick={() => act(connect)}>Connect Suno</button>}
      {connected && <>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={GHOST_BTN} disabled={busy} onClick={() => act(async () => {
            setOperations((await getSunoCapabilities(OPTIONS)).operations);
          })}>{operations ? 'Refresh available tools' : 'Check available tools'}</button>
          <button type="button" className={GHOST_BTN} disabled={busy} onClick={() => act(async () => {
            await disconnectSuno(OPTIONS);
            setConnected(false);
            setOperations(null);
            setSource(null);
            setLibrary(null);
            setResults([]);
            submission.current = null;
          })}>Disconnect Suno</button>
          <a href="https://suno.com/me" target="_blank" rel="noreferrer" className="self-center text-sm text-port-accent underline">Open Suno library</a>
        </div>
        {operations && <>
          <label htmlFor="suno-mcp-operation" className="block">
            <span className={LABEL_CLASS}>Song operation</span>
            <select id="suno-mcp-operation" className={FIELD_CLASS} value={operation} disabled={busy} onChange={(event) => setOperation(event.target.value)}>
              <option value="create">Create a new song</option>
              <option value="cover" disabled={!operations.includes('cover')}>Cover an existing song</option>
              <option value="extend" disabled={!operations.includes('extend')}>Extend an existing song</option>
            </select>
          </label>
          {!canCreate && <p className="text-sm text-gray-400">Suno does not offer this operation for this connection.</p>}
          {refined && <>
            <form className="space-y-2" onSubmit={(event) => { event.preventDefault(); void readLibrary(); }}>
              <label htmlFor="suno-mcp-search" className="block">
                <span className={LABEL_CLASS}>Find a source song by title or style</span>
                <input id="suno-mcp-search" type="search" maxLength={200} className={FIELD_CLASS} value={query} onChange={(event) => setQuery(event.target.value)} disabled={busy} />
              </label>
              <button type="submit" className={GHOST_BTN} disabled={busy || !operations.includes(query.trim() ? 'search' : 'list')}>{query.trim() ? 'Search Suno library' : 'Show recent songs'}</button>
            </form>
            {library && <>
              <ul className="grid min-w-0 gap-1 divide-y divide-port-border">
                {library.songs.map((song) => (
                  <li key={song.id} className="flex min-w-0 flex-wrap items-center justify-between gap-2 py-2">
                    <span className="min-w-0 break-words text-sm text-port-text">{song.title || 'Untitled song'}</span>
                    <span className="flex flex-wrap items-center gap-2">
                      <a href={song.songUrl} target="_blank" rel="noreferrer" className="text-sm text-port-accent underline">Listen on Suno</a>
                      <button type="button" className={GHOST_BTN} disabled={busy || source?.id === song.id} onClick={() => selectSource(song)}>
                        {source?.id === song.id ? 'Selected' : 'Use as source'}
                      </button>
                    </span>
                  </li>
                ))}
              </ul>
              {!library.songs.length && <p className="text-sm text-gray-400">No songs found on this page.</p>}
              {library.nextCursor && <button type="button" className={GHOST_BTN} disabled={busy} onClick={() => readLibrary(true)}>Load more songs</button>}
            </>}
            {source && <p className="break-words text-sm text-port-text">Source: {source.title || 'Untitled song'}. The new result will not overwrite it.</p>}
            {source && operations.includes('song') && (
              <div className="space-y-2">
                <button type="button" className={GHOST_BTN} disabled={busy} onClick={() => act(async () => {
                  const details = await lookupSunoSong(source.id, OPTIONS);
                  if (details.lyrics?.trim()) {
                    setSourceLyrics(details.lyrics);
                    setLyricsChoice('source');
                  } else setNotice('No source lyrics are available through Suno. Add custom lyrics on the Lyrics step to keep vocals in a cover.');
                })}>Use source lyrics</button>
                {lyricsChoice === 'source' && <button type="button" className={GHOST_BTN} disabled={busy} onClick={() => setLyricsChoice('designer')}>Use designer lyrics instead</button>}
                {lyricsChoice === 'source' && <details className="break-words text-sm text-gray-400">
                  <summary>Source lyrics sent to Suno</summary><pre className="whitespace-pre-wrap break-words">{sourceLyrics}</pre>
                </details>}
              </div>
            )}
            {operation === 'cover' && !chosenLyrics && <p className="text-sm text-port-warning">With no lyrics supplied, Suno makes an instrumental cover.</p>}
            {operation === 'extend' && <label htmlFor="suno-mcp-continue" className="block">
              <span className={LABEL_CLASS}>Continue from (seconds)</span>
              <input id="suno-mcp-continue" type="number" min="0.4" step="0.1" className={FIELD_CLASS} value={continueAt} onChange={(event) => setContinueAt(event.target.value)} disabled={busy} />
              <span className="text-xs text-gray-400">Suno creates the continuation only; use Suno to join it to the original.</span>
            </label>}
          </>}
          <p className="text-xs text-gray-400">{prompt.length}/{promptMax} characters. {refined || chosenLyrics ? 'The prompt above is sent as style guidance.' : 'Suno writes the style and lyrics in simple mode; the title above applies only with custom lyrics.'}</p>
          {chosenLyrics?.length > 5000 && <p role="alert" className="text-sm text-port-error">Suno accepts at most 5000 characters of lyrics.</p>}
          <button type="button" className={PRIMARY_BTN} disabled={busy || disabled || !canSend} onClick={() => act(submit)}>
            {busy ? 'Working with Suno…' : `${operation === 'create' ? 'Create' : operation === 'cover' ? 'Cover' : 'Extend'} on Suno (uses credits)`}
          </button>
        </>}
        {results.length > 0 && <div className="space-y-1">
          <h4 className="text-sm font-medium text-port-text">Submitted songs</h4>
          <ul>{results.map((song, index) => <li key={song.id}>
            <a href={song.songUrl} target="_blank" rel="noreferrer" className="text-sm text-port-accent underline">Open result {index + 1} on Suno</a>
            {onUseSong && <button type="button" className={`${GHOST_BTN} ml-2`} disabled={importing} onClick={() => onUseSong(song.songUrl)}>Import result {index + 1}</button>}
          </li>)}</ul>
        </div>}
      </>}
    </section>
  );
}
