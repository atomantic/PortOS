/**
 * MusicCodeStudio — the DAW's code editor (`/music/daw/code/:language`).
 *
 * Code-written music as its own place: pick a language, write or load code,
 * play it and save a take. The same `CodePanel` also serves the designer's
 * Render step and Code Animation soundtracks; here it stands alone, so the
 * brief is optional (only the AI "Write the code" action needs it) and the
 * track is created on the first saved take, never on a visit.
 *
 * Saved takes have a URL under the language, and old query links still open.
 */

import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import { useEffect, useRef, useState } from 'react';
import { scoreStarter } from './studio/scoreStarters';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from '../../lib/router/index.js';
import CodePanel, { supportsCodeLanguage } from './CodePanel';
import { DefaultModelRunsOn } from '../models/DefaultModelWidget';
import useDefaultModel, { defaultModelSelection } from '../../hooks/useDefaultModel';
import { FIELD_CLASS, GHOST_BTN, LABEL_CLASS } from './designerStyles';
import { copyToClipboard } from '../../lib/clipboard.js';
import { createTrack } from '../../services/apiTracks.js';
import { loadSavedCodeSong, savedCodeSongPath } from './studio/savedCodeSong.js';
import { activeRenderId, dawTrackProjectPath } from './daw/dawArrangement.js';
import DawTrackPicker from './daw/DawTrackPicker';
import DawProjectLoader from './daw/DawProjectLoader';
import OpenCodeInDaw, { DAW_CODE_LANGUAGES } from './daw/OpenCodeInDaw';

const DRAFT_KEY = 'music-code-studio';
// The tab's own record, so trying an idea here never replaces the code a
// designer draft or a soundtrack keeps under CodePanel's default key.
export const STUDIO_STORAGE_KEY = 'portos.musicCode.studio';
const FALLBACK_TITLE = 'Code song';
const TITLE_MAX = 60;
const BRIEF_MAX = 4000;

/** A take's track title: the brief's first line, or a plain fallback. */
export const codeSongTitle = (brief) => {
  const firstLine = String(brief || '').split('\n').map((line) => line.trim()).find(Boolean) || '';
  return firstLine.slice(0, TITLE_MAX).trim() || FALLBACK_TITLE;
};

export default function MusicCodeStudio() {
  const { language, trackId: linkedTrackId, renderId: linkedRenderId } = useParams();
  const navigate = useNavigate();
  const { key: locationKey, pathname, state } = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const [brief, setBrief] = useState('');
  const [trackId, setTrackId] = useState(null);
  const [songTitle, setSongTitle] = useState('');
  const [songPath, setSongPath] = useState(null);
  const appliedPathRef = useRef(null);
  const creationRef = useRef(null);
  const selection = defaultModelSelection(useDefaultModel());
  const remixTrackId = linkedTrackId || searchParams.get('trackId');
  const remixRenderId = linkedRenderId || searchParams.get('renderId');
  const remixRequested = Boolean(remixTrackId && remixRenderId);
  const alreadyOpen = Boolean(linkedTrackId && songPath === pathname);
  const [remix, setRemix] = useState(null);
  const currentRemix = remixRequested && remix?.locationKey === locationKey ? remix : null;
  const loadingTake = remixRequested && !alreadyOpen && !currentRemix;

  useEffect(() => {
    if (!remixTrackId || !remixRenderId || (linkedTrackId && appliedPathRef.current === pathname)) return undefined;
    let active = true;
    loadSavedCodeSong(remixTrackId, remixRenderId, { silent: true }).then((song) => {
      if (!active) return;
      const notice = !song ? 'This take has no stored code.'
        : supportsCodeLanguage(song.language) ? '' : 'This take uses a code language the studio no longer supports.';
      setRemix({ locationKey, song: notice ? null : song, notice });
    }).catch(() => {
      if (active) setRemix({ locationKey, notice: 'Could not load this take.' });
    });
    return () => { active = false; };
  }, [locationKey, pathname, linkedTrackId, remixTrackId, remixRenderId]);

  const ensureTrack = () => {
    creationRef.current ??= createTrack({ title: newTrackTitle }, { silent: true })
      .then((created) => {
        if (!created?.id) throw new Error('The server did not return a track ID');
        setTrackId(created.id);
        return created.id;
      })
      .catch((error) => {
        creationRef.current = null;
        throw error;
      });
    return creationRef.current;
  };

  const clearDemoParam = () => setSearchParams((prev) => {
    const next = new URLSearchParams(prev);
    next.delete('demo');
    return next;
  }, { replace: true });

  // Use the take's recorded language and identity, not the URL's language hint.
  const onSongLoaded = (song, editorLanguage) => {
    creationRef.current = null;
    setBrief('');
    setTrackId(song?.trackId || null);
    setSongTitle(song?.title || '');
    const path = song?.trackId && song.renderId ? savedCodeSongPath(song.language, song.trackId, song.renderId) : null;
    appliedPathRef.current = path;
    setSongPath(path);
    const next = path || (editorLanguage && `/music/daw/code/${editorLanguage}`);
    if (next && (next !== pathname || (remixRequested && !linkedTrackId) || state?.newTrack)) navigate(next, { replace: true });
  };
  const changeLanguage = (next) => {
    appliedPathRef.current = null;
    setSongPath(null);
    navigate(`/music/daw/code/${next}`, { replace: true });
  };
  const newTrackTitle = songTitle.trim() || codeSongTitle(brief);
  const onTakeSaved = (saved) => {
    const renderId = activeRenderId(saved);
    const take = saved.renders?.find((render) => render.id === renderId);
    if (!take?.codeProvenance?.language) return;
    onSongLoaded({ trackId: saved.id, renderId, title: saved.title, language: take.codeProvenance.language });
  };

  return (
    <section className="w-full p-2">
      <DawProjectLoader />
      {loadingTake && <p role="status" className="mb-2 text-sm">Loading take…</p>}
      {currentRemix?.notice && <p role="status" className="mb-2 text-sm">{currentRemix.notice}{' '}
        <Link to="/music/daw/code" replace className="text-port-accent underline">Start a new track</Link>
      </p>}
      <CodePanel
        layout="studio"
        newTrackRequest={state?.newTrack && !remixRequested ? locationKey : null}
        renderTrackPicker={(options) => <DawTrackPicker {...options} />}
        disabled={loadingTake || Boolean(currentRemix?.notice)}
        songLink={alreadyOpen && (
          <>
            <button type="button" className={GHOST_BTN} onClick={() => copyToClipboard(new URL(songPath, window.location.origin).href, 'Track link copied')}>
              Copy track link
            </button>
            <Link className={GHOST_BTN} to={dawTrackProjectPath(linkedTrackId)}>Open project</Link>
          </>
        )}
        codeActions={({ code, language: editorLanguage, hasCode, locked }) => !alreadyOpen && DAW_CODE_LANGUAGES.includes(editorLanguage) && hasCode && (
          <OpenCodeInDaw code={code} language={editorLanguage} title={songTitle.trim() || codeSongTitle(brief)} disabled={locked} />
        )}
        starter={scoreStarter(state?.synthStarter)}
        midiTrack={state?.midiTrack?.trackId ? state.midiTrack : null}
        briefField={({ hasCode, locked, serverRendered }) => (
          <>
            {!trackId && (
              <label className="block">
                <span className={LABEL_CLASS}>Track title (optional)</span>
                <input value={songTitle} onChange={(event) => setSongTitle(event.target.value)}
                  placeholder={codeSongTitle(brief)} maxLength={TITLE_MAX} disabled={locked} className={FIELD_CLASS} />
              </label>
            )}
            <LimitedTextarea autoSize
              id="music-code-brief"
              aria-label={trackId ? 'Ask for a change to this track' : 'Describe the track you want to create'}
              value={brief}
              onChange={(event) => setBrief(event.target.value)}
              rows={1}
              limit={BRIEF_MAX}
              disabled={locked}
              placeholder={trackId ? 'Ask for a change to this track…' : 'Describe the track you want to create…'}
              className={FIELD_CLASS}
            />
            {!trackId && hasCode && (
              <p className="text-xs text-port-text-muted">
                {serverRendered ? 'Render a preview, then choose Save as take to add this track to your library.'
                  : 'Choose Save as take to add this track to your library.'}
              </p>
            )}
          </>
        )}
        trackId={trackId}
        draftKey={DRAFT_KEY}
        storageKey={STUDIO_STORAGE_KEY}
        resolveTrackId={ensureTrack}
        description={brief}
        briefOverLimit={isTextOverLimit(brief, BRIEF_MAX)}
        title={trackId ? '' : newTrackTitle}
        providerId={selection.providerId}
        model={selection.model}
        effort={selection.effort}
        providerPicker={<DefaultModelRunsOn />}
        onRendered={onTakeSaved}
        initialLanguage={remixRequested ? null : language || null}
        defaultLanguage="synth"
        onLanguageChange={changeLanguage}
        remixSong={currentRemix?.song}
        loadDemo={!remixRequested && searchParams.get('demo') === '1'}
        onDemoLoaded={clearDemoParam}
        onSongLoaded={onSongLoaded}
      />
    </section>
  );
}
