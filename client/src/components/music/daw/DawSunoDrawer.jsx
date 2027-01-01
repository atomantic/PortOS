/**
 * DawSunoDrawer — the DAW-to-Suno loop for one session.
 *
 * 1. Bounce the loop range of chosen lanes as a 6–120 s audio ingredient.
 * 2. Write the style prompt; session facts are switchable chips, and the exact
 *    text sent is shown from the same builder the server sends with.
 * 3. Send it as a private draft: upload the ingredient through the signed-in
 *    PortOS Browser, or create, cover or extend through Suno MCP. The manual
 *    steps (download, copy, open Suno) need no automation at all.
 * 4. Import a result as a new song or a new take of one, lay it on a lane,
 *    optionally matched to the session tempo, and split its vocals into lanes.
 *    A new song that looks like another take of one offers to merge into it.
 * Publishing on Suno stays a human action on suno.com; nothing here publishes.
 */

import { useEffect, useRef, useState } from 'react';
import { Copy, Disc3, Download, ExternalLink, Loader2, Send, Split, Trash2 } from '../../icons';
import Drawer from '../../Drawer';
import LimitedTextarea from '../../ui/LimitedTextarea';
import OpenTabLink from '../../browser/OpenTabLink';
import JobProgress, { JobStage } from '../../ui/JobProgress.jsx';
import { copyToClipboard } from '../../../lib/clipboard';
import { focusGroup } from '../../../lib/a11yKeyboard';
import { formatDateTime, formatTimecode } from '../../../lib/formatters';
import { trackOptionLabels } from '../../../lib/trackOptionLabels.js';
import { uuidv4 } from '../../../lib/uuid.js';
import { bounceDawSession, dawBounceEventsUrl } from '../../../services/apiDaw.js';
import { listDawSunoSources, prepareDawIngredient, submitDawSuno } from '../../../services/apiDawSuno.js';
import {
  analyzeTrack, cancelTrackImport, importTrackFromSuno, listTrackSummaries, separateTrackStems, trackAudioUrl, trackImportEventsUrl, trackStemEventsUrl,
} from '../../../services/apiTracks.js';
import {
  DAW_SUNO_INGREDIENT_MAX_SEC, DAW_SUNO_INGREDIENT_MIN_SEC, DAW_SUNO_STYLE_MAX, composeDawSunoStyle, dawSunoChips,
} from '../../../../../server/lib/daw/dawSunoPrompt.js';
import { isSunoSongUrl, normalizeSunoSongId, sunoSongIdFromUrl, sunoSongUrl } from '../../../../../server/lib/sunoSong.js';
import { FIELD_CLASS, GHOST_BTN, LABEL_CLASS, PRIMARY_BTN } from '../designerStyles';
import { mapClip, setClipRate } from './dawArrangement.js';
import { bounceSynthScores } from './dawBounceScores.js';
import useJobTerminalFrame from './useJobTerminalFrame';
import useSwapFocus from '../../../hooks/useSwapFocus.js';

const SUNO_CREATE_URL = 'https://suno.com/create';
const TEMPO_MATCH_LIMIT = 0.15;
// Suno MCP's lyric limit (server/lib/sunoMcpValidation.js).
const LYRICS_MAX = 5000;
const MODES = [
  ['browser-upload', 'Upload the ingredient (PortOS Browser)'],
  ['mcp-create', 'Create from the prompt (Suno MCP)'],
  ['mcp-cover', 'Cover a Suno song (Suno MCP)'],
  ['mcp-extend', 'Extend a Suno song (Suno MCP)'],
];
const SMALL_BTN = 'inline-flex min-h-9 items-center gap-1 rounded border border-port-border px-2 text-xs text-port-text hover:border-port-accent disabled:opacity-40 pointer-coarse:min-h-11';
const CHIP = 'min-h-8 rounded-full border border-port-border px-2.5 text-xs text-port-text hover:border-port-accent aria-pressed:border-port-accent aria-pressed:bg-port-accent/20 aria-pressed:text-port-text pointer-coarse:min-h-11';

/** The clip rate that plays `importedBpm` at the session tempo, or null when it is unknown or more than 15% away. */
export function tempoMatchRate(sessionBpm, importedBpm) {
  if (!(importedBpm > 0)) return null;
  const rate = sessionBpm / importedBpm;
  return Math.abs(rate - 1) <= TEMPO_MATCH_LIMIT ? Math.round(rate * 10000) / 10000 : null;
}

const failure = (frame, fallback) => Object.assign(new Error(String(frame?.error || frame?.message || fallback)), { context: { livePath: frame?.livePath } });

export default function DawSunoDrawer({ open, onClose, session, live, flush, onSyncSession, onEdit, onImportTake, openTrackId = null, onMergeTrack }) {
  const lanes = session.lanes.filter((lane) => lane.kind !== 'lyrics');
  const loop = session.loopRange;
  const loopSeconds = loop ? loop.endSec - loop.startSec : 0;
  const loopFits = loopSeconds >= DAW_SUNO_INGREDIENT_MIN_SEC && loopSeconds <= DAW_SUNO_INGREDIENT_MAX_SEC;
  // Lanes left out of the ingredient, so a lane added later starts included.
  const [skipped, setSkipped] = useState([]);
  const laneIds = lanes.map((lane) => lane.id).filter((id) => !skipped.includes(id));
  const [format, setFormat] = useState('wav');
  const [ingredientId, setIngredientId] = useState(null);
  const [mode, setMode] = useState('browser-upload');
  const [stylePrompt, setStylePrompt] = useState('');
  const [chipIds, setChipIds] = useState(['tempo', 'key', 'meter', 'lanes']);
  const [lyrics, setLyrics] = useState('');
  const [title, setTitle] = useState(session.title);
  const [source, setSource] = useState('');
  const [continueAt, setContinueAt] = useState('');
  const [sources, setSources] = useState(null);
  const [results, setResults] = useState([]);
  const [paste, setPaste] = useState('');
  const [matchTempo, setMatchTempo] = useState(true);
  const [imported, setImported] = useState(null); // { trackId, renderId, title, takeCandidate }
  // null until chosen: an import is then a new take of the open track, if there is one.
  const [takeOf, setTakeOf] = useState(null);
  const [library, setLibrary] = useState([]);
  const [busy, setBusy] = useState(null);
  const [lastAction, setLastAction] = useState(null);
  const [error, setError] = useState('');
  const [signInPath, setSignInPath] = useState(null);
  const [notice, setNotice] = useState('');
  const [closeRefused, setCloseRefused] = useState(0); // How often Close was pressed during the current work.
  const [importJobId, setImportJobId] = useState(null);
  const [importedFrom, setImportedFrom] = useState(null); // The song ID whose button started the last import, or 'paste'.
  // The pressed import button only turns itself off, and focus waits for such a button. The step as its `key` replaces it instead,
  // so the keyboard goes on to "Cancel import" and then back, or to the link field if a finished import has emptied it.
  const importStep = importJobId ? 'job' : paste ? 'link' : 'empty';
  const importStepRef = useSwapFocus(importStep);
  const importSpot = importJobId ? 'cancel' : importedFrom === 'paste' && !paste ? 'field' : importedFrom;
  const importRefAt = (spot) => (spot === importSpot ? importStepRef : undefined);
  // "Add as a take" goes away once it is done.
  const splitRef = useSwapFocus(!!imported?.takeCandidate);
  // Reuse a submission key only when the same request is sent again after a failure.
  const retry = useRef(null);
  const { waitFor, progress } = useJobTerminalFrame();

  const ingredient = session.ingredients.find((item) => item.id === ingredientId) ?? session.ingredients.at(-1) ?? null;
  const upload = mode === 'browser-upload';
  const chips = dawSunoChips(session, upload ? ingredient?.laneIds : null);
  const style = composeDawSunoStyle({ stylePrompt, chips, chipIds });
  const tooLong = style.length > DAW_SUNO_STYLE_MAX;
  const needsSource = mode === 'mcp-cover' || mode === 'mcp-extend';
  const sourceId = normalizeSunoSongId(source) ?? sunoSongIdFromUrl(source);

  useEffect(() => {
    if (!open || !needsSource || sources) return undefined;
    let live = true;
    listDawSunoSources(session.id, { silent: true })
      .then((list) => live && setSources(list.songs))
      .catch((err) => live && setError(err?.message || 'Could not list the Suno songs behind this session'));
    return () => { live = false; };
  }, [open, needsSource, sources, session.id]);

  const target = takeOf ?? openTrackId ?? '';
  useEffect(() => {
    if (!open) return undefined;
    let live = true;
    listTrackSummaries({ silent: true })
      .then((list) => live && setLibrary(list))
      .catch((err) => live && setError(err?.message || 'Could not list your songs'));
    return () => { live = false; };
  }, [open]);
  const titleOf = (trackId) => library.find((track) => track.id === trackId)?.title;
  const libraryLabels = trackOptionLabels(library);

  async function act(name, task) {
    if (busy) return;
    setBusy(name);
    setLastAction(name);
    setError('');
    setSignInPath(null);
    setNotice('');
    setCloseRefused(0);
    try { await task(); }
    catch (err) { setError(err?.message || 'Something went wrong'); setSignInPath(err?.context?.livePath ?? null); }
    finally { setBusy(null); }
  }

  const bounce = () => act('bounce', async () => {
    await flush();
    const { synthScores, problem } = bounceSynthScores(session, live, laneIds);
    if (problem) throw new Error(problem);
    const { jobId } = await bounceDawSession(session.id, { range: loop, laneIds, format, ...(Object.keys(synthScores).length ? { synthScores } : {}) }, { silent: true });
    const frame = await waitFor(dawBounceEventsUrl(jobId));
    if (frame.type !== 'complete') throw failure(frame, 'The bounce did not finish');
    const next = await prepareDawIngredient(session.id, { audioFilename: frame.result.audioFilename, range: loop, laneIds }, { silent: true });
    await onSyncSession();
    setIngredientId(next.id);
    setNotice('Ingredient ready. Check the prompt, then send it.');
  });

  const send = () => act('send', async () => {
    await flush();
    const body = {
      mode, stylePrompt, chipIds, ...(lyrics.trim() ? { lyrics } : {}), ...(title.trim() ? { title: title.trim() } : {}),
      ...(upload ? { ingredientId: ingredient?.id } : {}), ...(needsSource ? { sourceSunoSongId: sourceId } : {}),
      ...(mode === 'mcp-extend' ? { continueAt: Number(continueAt) } : {}),
    };
    const key = JSON.stringify(body);
    const submissionId = retry.current?.key === key ? retry.current.id : uuidv4();
    retry.current = { key, id: submissionId };
    const result = await submitDawSuno(session.id, { ...body, submissionId }, { silent: true });
    if (result.ingredient) await onSyncSession();
    retry.current = null;
    if (!result.ingredient) setResults((prev) => [...result.songs, ...prev.filter((song) => !result.songs.some((made) => made.id === song.id))]);
    setNotice(`${result.reused ? 'Already sent' : 'Sent'}: Suno made ${result.songs.length} private draft${result.songs.length === 1 ? '' : 's'}. Audition on Suno; import a keeper once it finishes.`);
  });

  const importSong = (url, from) => act('import', async () => {
    setImportedFrom(from);
    const { jobId } = await importTrackFromSuno(url, { ...(target ? { trackId: target } : {}), silent: true });
    setImportJobId(jobId);
    const frame = await waitFor(trackImportEventsUrl(jobId)).finally(() => setImportJobId(null));
    if (frame.type === 'canceled') { setNotice('Import cancelled.'); return; }
    if (frame.type !== 'complete') throw failure(frame, 'The Suno import did not finish');
    const { trackId, renderId, takeCandidate } = frame;
    const next = await onImportTake({ trackId, ...(renderId ? { renderId } : {}) });
    const lane = next.lanes.at(-1);
    const title = frame.track?.title ?? 'Suno song';
    let note = `Added “${title}” as a lane.`;
    if (frame.reused) note = `Already in your library on “${title}”. Added it as a lane.`;
    else if (target) note = `Added a new take of “${title}” and laid it on a lane.`;
    if (matchTempo && lane?.clips[0]) {
      const intel = await analyzeTrack(trackId, renderId, {}, { silent: true });
      const bpm = intel?.audioAnalysis?.bpm;
      const rate = tempoMatchRate(session.bpm, bpm);
      if (rate) onEdit((current) => mapClip(current, lane.id, lane.clips[0].id, (clip) => setClipRate(clip, rate)));
      note += rate ? ` Matched ${bpm} BPM to ${session.bpm} BPM.` : ` Tempo left as is (${bpm ? `${bpm} BPM is more than 15% away` : 'no tempo detected'}).`;
    }
    if (frame.track) setLibrary((list) => (list.some((track) => track.id === trackId) ? list : [...list, frame.track]));
    setImported({ trackId, renderId, title, takeCandidate });
    setPaste('');
    setNotice(note);
  });

  const addAsTake = () => act('merge', async () => {
    const { takeCandidate, trackId, renderId } = imported;
    const { renderIds } = await onMergeTrack(trackId, takeCandidate.id);
    setLibrary((list) => list.filter((track) => track.id !== trackId));
    setImported({ trackId: takeCandidate.id, renderId: renderIds?.[renderId] ?? renderId, title: takeCandidate.title });
    setNotice(`Moved it into “${takeCandidate.title}” as a take.`);
  });

  const splitVocals = () => act('split', async () => {
    const take = imported.renderId ? { renderId: imported.renderId } : {};
    const started = await separateTrackStems(imported.trackId, { mode: 'vocals-2', ...take }, { silent: true });
    let stems = started.stems;
    if (!stems) {
      const frame = await waitFor(trackStemEventsUrl(started.jobId));
      if (frame.type !== 'complete') throw failure(frame, 'Vocal separation did not finish');
      stems = frame.stems;
    }
    await onImportTake({
      trackId: imported.trackId,
      stems: Object.entries(stems).map(([stemRole, audioFilename]) => ({ audioFilename, stemRole, ...(imported.renderId ? { sourceRenderId: imported.renderId } : {}) })),
    });
    setNotice(`Added vocal and instrumental lanes for “${imported.title}”. Mute the full-mix lane to hear them alone.`);
  });

  const toggle = (list, id) => (list.includes(id) ? list.filter((item) => item !== id) : [...list, id]);
  const sendBlocked = !style || tooLong || lyrics.length > LYRICS_MAX || (upload && (!ingredient || !title.trim())) || (needsSource && !sourceId)
    || (mode === 'mcp-extend' && !(Number(continueAt) >= 0.4));
  const songs = [
    ...session.ingredients.flatMap((item) => (item.songIds ?? []).map((id) => ({ id, songUrl: sunoSongUrl(id), from: item }))),
    ...results,
  ];
  const percent = typeof progress?.progress === 'number' ? progress.progress * 100
    : typeof progress?.percent === 'number' ? progress.percent : null;
  const spinner = (name) => busy === name && <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />;
  const besideImport = lastAction === 'import' || lastAction === 'merge';
  const status = (
    <>
      {error && <p role="alert" className="break-words text-port-error">{error} <OpenTabLink path={signInPath} /></p>}
      {!error && (notice || busy) && (
        <p className="flex items-start gap-2">
          {notice ? <span role="status">{notice}</span>
            : progress?.message ? <JobStage iconSize={16} label={`${progress.message}…`} />
            : <JobProgress label="Working…" percent={percent} barLabel="Suno progress" icon={importJobId ? undefined : null} />}
        </p>
      )}
      {busy && closeRefused > 0 && (
        // The key makes each press announce it again and bring it into view.
        <p key={closeRefused} ref={(node) => node?.scrollIntoView?.({ block: 'nearest' })} role="alert" className="text-port-warning">
          Suno is still working. Wait for it to finish{importJobId ? ', or cancel the import' : ''}.
        </p>
      )}
      {importJobId && <button ref={importRefAt('cancel')} type="button" className={SMALL_BTN} onClick={() => cancelTrackImport(importJobId).catch(() => {})}>Cancel import</button>}
    </>
  );

  return (
    <Drawer open={open} onClose={busy ? () => setCloseRefused((times) => times + 1) : onClose} closeLabel="Close Suno" title="Suno" subtitle={session.title} size="md">
      <div className="space-y-5 text-sm text-port-text">
        {!besideImport && status}

        <section aria-labelledby="daw-suno-ingredient" className="space-y-2">
          <h3 id="daw-suno-ingredient" className="text-xs font-semibold uppercase tracking-wider text-port-text-muted">1 · Audio ingredient</h3>
          <p>
            Loop range: {loop ? `${formatTimecode(loop.startSec)}–${formatTimecode(loop.endSec)} (${loopSeconds.toFixed(1)} s)` : 'none — set one in the timeline'}.
            {loop && !loopFits && ` Suno takes ${DAW_SUNO_INGREDIENT_MIN_SEC} to ${DAW_SUNO_INGREDIENT_MAX_SEC} s.`}
          </p>
          <fieldset className="flex flex-wrap gap-x-4 gap-y-1">
            <legend className={LABEL_CLASS}>Lanes</legend>
            {lanes.map((lane) => (
              <label key={lane.id} className="flex min-h-9 items-center gap-2">
                <input type="checkbox" checked={laneIds.includes(lane.id)} onChange={() => setSkipped((ids) => toggle(ids, lane.id))} /> {lane.name}
              </label>
            ))}
          </fieldset>
          <div className="flex flex-wrap items-end gap-2">
            <div className="w-36">
              <label htmlFor="daw-suno-format" className={LABEL_CLASS}>Format</label>
              <select id="daw-suno-format" className={FIELD_CLASS} value={format} onChange={(event) => setFormat(event.target.value)}>
                <option value="wav">WAV</option>
                <option value="mp3">MP3</option>
              </select>
            </div>
            <button type="button" className={PRIMARY_BTN} disabled={!!busy || !loopFits || !laneIds.length} onClick={bounce}>
              {spinner('bounce') || <Disc3 className="h-4 w-4" />} Bounce ingredient
            </button>
          </div>
          {session.ingredients.length > 0 && (
            <fieldset className="border-0 p-0 m-0 min-w-0">
              <legend className="sr-only">Ingredient</legend>
              <ul className="space-y-1">
                {session.ingredients.map((item) => {
                  const range = `${formatTimecode(item.range.startSec)}–${formatTimecode(item.range.endSec)}`;
                  return (
                  <li key={item.id} className="flex flex-wrap items-center gap-2 rounded border border-port-border p-2">
                    <label className="flex min-h-9 flex-1 items-center gap-2">
                      <input type="radio" name="daw-suno-ingredient" checked={item.id === ingredient?.id} onChange={() => setIngredientId(item.id)} />
                      {range} · {item.laneIds.length} lane{item.laneIds.length === 1 ? '' : 's'} · {formatDateTime(item.createdAt)}
                    </label>
                    <a className={SMALL_BTN} href={trackAudioUrl(item.audioFilename)} download aria-label={`Download ingredient ${range}`}><Download className="h-3 w-3" /> Download</a>
                    <button type="button" className={`${SMALL_BTN} pointer-coarse:min-w-11`} aria-label={`Remove ingredient ${range}`} disabled={!!busy}
                      onClick={(event) => {
                        focusGroup(event.currentTarget.closest('section'));
                        onEdit((current) => ({ ...current, ingredients: current.ingredients.filter((other) => other.id !== item.id) }));
                      }}>
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </li>
                  );
                })}
              </ul>
            </fieldset>
          )}
        </section>

        <section aria-labelledby="daw-suno-prompt" className="space-y-2">
          <h3 id="daw-suno-prompt" className="text-xs font-semibold uppercase tracking-wider text-port-text-muted">2 · Prompt</h3>
          <div>
            <label htmlFor="daw-suno-mode" className={LABEL_CLASS}>Send as</label>
            <select id="daw-suno-mode" className={FIELD_CLASS} value={mode} onChange={(event) => setMode(event.target.value)}>
              {MODES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor="daw-suno-style" className={LABEL_CLASS}>Style prompt</label>
            <LimitedTextarea id="daw-suno-style" rows={3} className={FIELD_CLASS} value={stylePrompt} limit={DAW_SUNO_STYLE_MAX}
              onChange={(event) => setStylePrompt(event.target.value)} placeholder="e.g. dusty boom bap, warm Rhodes, vinyl crackle" />
          </div>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Session facts added to the prompt">
            {chips.map((chip) => (
              <button key={chip.id} type="button" className={CHIP} aria-pressed={chipIds.includes(chip.id)} onClick={() => setChipIds((ids) => toggle(ids, chip.id))}>
                {chip.label} · {chip.text}
              </button>
            ))}
          </div>
          <div>
            <span className={LABEL_CLASS}>Sent to Suno exactly ({style.length} / {DAW_SUNO_STYLE_MAX})</span>
            <output aria-label="Style sent to Suno" className={`block whitespace-pre-wrap rounded border p-2 text-xs ${tooLong ? 'border-port-error text-port-error' : 'border-port-border text-port-text'}`}>
              {style || 'Write a style or keep a chip on.'}
            </output>
          </div>
          <div>
            <label htmlFor="daw-suno-lyrics" className={LABEL_CLASS}>
              {mode === 'mcp-extend' ? 'Lyrics (blank continues the song’s own)' : 'Lyrics (blank for instrumental)'}
            </label>
            <LimitedTextarea id="daw-suno-lyrics" rows={4} className={FIELD_CLASS} value={lyrics} limit={LYRICS_MAX} onChange={(event) => setLyrics(event.target.value)} />
          </div>
          <div>
            <label htmlFor="daw-suno-title" className={LABEL_CLASS}>Title</label>
            <input id="daw-suno-title" className={FIELD_CLASS} maxLength={200} value={title} onChange={(event) => setTitle(event.target.value)} />
          </div>
          {needsSource && (
            <div className="space-y-1">
              <label htmlFor="daw-suno-source" className={LABEL_CLASS}>Suno song (link or ID)</label>
              <input id="daw-suno-source" className={FIELD_CLASS} value={source} onChange={(event) => setSource(event.target.value)} placeholder="https://suno.com/song/…" />
              {sources?.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {sources.map((song) => (
                    <button key={song.sunoSongId} type="button" className={SMALL_BTN} onClick={() => setSource(song.sunoSongId)}>
                      {song.laneName} · {song.title}
                    </button>
                  ))}
                </div>
              )}
              {sources?.length === 0 && <p className="text-xs text-port-text-muted">No lane in this session came from a Suno song. Paste a song link instead.</p>}
            </div>
          )}
          {mode === 'mcp-extend' && (
            <div className="w-40">
              <label htmlFor="daw-suno-continue" className={LABEL_CLASS}>Continue at (s)</label>
              <input id="daw-suno-continue" type="number" min={0.4} step={0.1} className={FIELD_CLASS} value={continueAt} onChange={(event) => setContinueAt(event.target.value)} />
            </div>
          )}
        </section>

        <section aria-labelledby="daw-suno-send" className="space-y-2">
          <h3 id="daw-suno-send" className="text-xs font-semibold uppercase tracking-wider text-port-text-muted">3 · Send</h3>
          <p className="text-xs text-port-text-muted">
            {upload
              ? 'PortOS uploads the selected ingredient in the PortOS Browser, where you are signed in to Suno, fills the form and presses Create. It stops if Suno asks for sign-in, a challenge, credits or a policy check. Upload only audio you have the rights to.'
              : 'Suno MCP sends the prompt from your connected account. Connect it in Music → Generate → Render → Suno.'}
            {' '}Each send spends Suno credits and makes private drafts; PortOS never publishes them.
          </p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={PRIMARY_BTN} disabled={!!busy || sendBlocked} onClick={send}>
              {spinner('send') || <Send className="h-4 w-4" />} Send to Suno
            </button>
            <button type="button" className={GHOST_BTN} disabled={!style} onClick={() => copyToClipboard(lyrics.trim() ? `${style}\n\n${lyrics}` : style, 'Copied the style and lyrics')}>
              <Copy className="h-4 w-4" /> Copy style &amp; lyrics
            </button>
            <a className={GHOST_BTN} href={SUNO_CREATE_URL} target="_blank" rel="noreferrer"><ExternalLink className="h-4 w-4" /> Open Suno Create</a>
          </div>
          <p className="text-xs text-port-text-muted">By hand: download an ingredient above, copy the prompt, and upload it on Suno Create yourself.</p>
        </section>

        <section aria-labelledby="daw-suno-results" className="space-y-2">
          <h3 id="daw-suno-results" className="text-xs font-semibold uppercase tracking-wider text-port-text-muted">4 · Bring a result back</h3>
          <div>
            <label htmlFor="daw-suno-target" className={LABEL_CLASS}>Import as</label>
            <select id="daw-suno-target" className={FIELD_CLASS} value={target} disabled={!!busy} onChange={(event) => setTakeOf(event.target.value)}>
              <option value="">New song</option>
              {target && !titleOf(target) && <option value={target}>New take of the open track</option>}
              {library.map((track) => <option key={track.id} value={track.id}>New take of “{libraryLabels.get(track.id)}”</option>)}
            </select>
          </div>
          {songs.length > 0 && (
            <ul className="space-y-1">
              {songs.map((song) => (
                <li key={song.id} className="flex flex-wrap items-center gap-2">
                  <a href={song.songUrl} target="_blank" rel="noreferrer" className="flex-1 truncate text-port-accent hover:underline">{song.songUrl}</a>
                  <button key={importStep} ref={importRefAt(song.id)} type="button" className={SMALL_BTN} aria-label={`Import to lane, ${song.songUrl}`} disabled={!!busy}
                    onClick={() => importSong(song.songUrl, song.id)}>Import to lane</button>
                </li>
              ))}
            </ul>
          )}
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-56 flex-1">
              <label htmlFor="daw-suno-paste" className={LABEL_CLASS}>Any Suno song link</label>
              <input ref={importRefAt('field')} id="daw-suno-paste" className={FIELD_CLASS} value={paste} onChange={(event) => setPaste(event.target.value)} placeholder="https://suno.com/song/…" />
            </div>
            <button key={importStep} ref={importRefAt('paste')} type="button" className={GHOST_BTN} disabled={!!busy || !isSunoSongUrl(paste)} onClick={() => importSong(paste.trim(), 'paste')}>
              Import to lane
            </button>
          </div>
          {besideImport && status}
          <label className="flex min-h-9 items-center gap-2">
            <input type="checkbox" checked={matchTempo} onChange={(event) => setMatchTempo(event.target.checked)} />
            Match the session tempo ({session.bpm} BPM) when the song is within 15%
          </label>
          {imported?.takeCandidate && (
            <button type="button" className={GHOST_BTN} disabled={!!busy} onClick={addAsTake}>
              {spinner('merge')} Add as a take of “{imported.takeCandidate.title}”
            </button>
          )}
          {imported && (
            <button ref={splitRef} type="button" className={GHOST_BTN} disabled={!!busy} onClick={splitVocals}>
              {spinner('split') || <Split className="h-4 w-4" />} Split vocals of “{imported.title}”
            </button>
          )}
        </section>
      </div>
    </Drawer>
  );
}
