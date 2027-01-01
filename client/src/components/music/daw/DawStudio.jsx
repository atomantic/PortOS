/**
 * DawStudio — the Music hub's full-screen DAW workstation.
 *
 *   - `/music` and `/music/daw` show the project and track library (`DawProjectBrowser`) with no
 *     studio mounted; the audio engine and panels load only once a project opens
 *   - `/music/daw/:sessionId` opens that DAW project in the full-screen dockable `DawWorkspace`
 *   - `/music/daw/track/:trackId` (and legacy `/music/tracks/:id`, `/music/daw/library/:id`)
 *     opens that track directly as a DAW project (expanding PortOS Synth tracks and loading code)
 *   - `/music/daw/code/:language/:trackId?/:renderId?` opens the code take, demo, starter, or
 *     language directly inside the DAW with the Code panel focused
 *   - `/music/daw/new` hands a track take or library audio file straight into a DAW project
 */

import { useEffect, useState } from 'react';
import { useLocation, useNavigate, useParams, useSearchParams } from '../../../lib/router/index.js';
import LoadFailedState from '../../ui/LoadFailedState';
import { createDawSession, getDawSession, listDawSessions, openDawTrackProject } from '../../../services/apiDaw.js';
import { getTrack } from '../../../services/apiTracks.js';
import { fetchTrackMidiBytes, getTrackMidi } from '../../../services/apiTrackMidi.js';
import { lazyWithReload } from '../../../lib/lazyWithReload';
import { LANGUAGES } from '../codePanelLanguages';
import { currentCodeLanguage } from '../studio/savedCodeSong.js';
import { scoreStarter } from '../studio/scoreStarters';
import { clipTimeMapper, midiSynthLanes } from './dawIntel.js';
import { isCodeLane } from './dawArrangement.js';
import { newCodeLane, newLane, synthSourceBpm } from './dawLaneStarters.js';
import { dawSessionPath } from './useDawSessionList.js';
import DawProjectBrowser from './DawProjectBrowser';

const DawWorkspace = lazyWithReload(() => import('./DawWorkspace'));

// The no-project page. It mounts no studio, so the audio engine and panels stay unloaded until a project opens.
function DawProjectStart() {
  const navigate = useNavigate();
  const openSession = (id, options = {}) => {
    navigate(dawSessionPath(id), options.focusPanel ? { state: { focusPanel: options.focusPanel, pendingTake: options.pendingTake } } : undefined);
  };
  return <DawProjectBrowser embedded onOpenSession={openSession} />;
}

function TrackProjectLoader({ trackId, renderId = null, focusPanel = null }) {
  const navigate = useNavigate();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (trackId === 'new') {
      navigate('/music/daw', { replace: true });
      return undefined;
    }
    let live = true;
    setError('');
    openDawTrackProject(trackId, { ...(renderId ? { renderId } : {}), silent: true })
      .then((opened) => {
        if (!live) return;
        const panel = focusPanel || (opened.lanes?.some(isCodeLane) ? 'code' : undefined);
        const state = { ...(panel ? { focusPanel: panel } : {}), ...(opened.pendingTake ? { pendingTake: opened.pendingTake } : {}) };
        navigate(dawSessionPath(opened.id), { replace: true, state });
      })
      .catch((err) => { if (live) setError(err?.message || 'Could not open the project'); });
    return () => { live = false; };
  }, [attempt, focusPanel, navigate, renderId, trackId]);

  return error
    ? <LoadFailedState title="Could not open the DAW project" hint={error} onRetry={() => setAttempt((n) => n + 1)} />
    : <p role="status" className="p-4 text-sm text-port-text-muted">Opening music project in DAW…</p>;
}

// The newest matching project is reused while it is still the starter: no edit has bumped
// updatedAt, it has one lane, and that lane holds the expected content. Visits must not pile up
// empty "… sketch" or demo projects.
async function findUntouchedCodeSketch(language, { lane: expected = newCodeLane(language, 120), title } = {}) {
  const sessions = await listDawSessions({ silent: true });
  const newest = sessions
    .filter((session) => session.kinds?.includes(language) && (!title || session.title === title))
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))[0];
  if (!newest || newest.laneCount !== 1 || newest.createdAt !== newest.updatedAt) return null;
  const session = await getDawSession(newest.id, { silent: true });
  if (session.lanes?.length !== 1) return null;
  const { id: _starterId, ...starter } = expected;
  const { id: _laneId, ...lane } = session.lanes[0];
  const isStarter = Object.keys(starter).every((key) => JSON.stringify(lane[key]) === JSON.stringify(starter[key]));
  return isStarter ? newest.id : null;
}

function CodeRouteLoader({ languageParam }) {
  const navigate = useNavigate();
  const location = useLocation();
  const [params] = useSearchParams();
  const { trackId: paramTrackId, renderId: paramRenderId } = useParams();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  const trackId = paramTrackId || params.get('trackId');
  const renderId = paramRenderId || params.get('renderId') || null;
  const demo = params.get('demo') === '1';
  const starterInput = location.state?.synthStarter ?? null;
  const midiTrack = location.state?.midiTrack?.trackId ? location.state.midiTrack : null;

  useEffect(() => {
    let live = true;
    setError('');

    let pendingTake = null;
    const run = async () => {
      if (trackId) {
        const opened = await openDawTrackProject(trackId, { ...(renderId ? { renderId } : {}), silent: true });
        pendingTake = opened.pendingTake ?? null;
        return opened.id;
      }
      if (demo && LANGUAGES.synth.demo) {
        const { title, song } = LANGUAGES.synth.demo;
        const bpm = synthSourceBpm(song) || 120;
        const lane = newLane('synth', title, { synthSource: song });
        const untouched = await findUntouchedCodeSketch('synth', { lane, title });
        if (untouched) return untouched;
        const created = await createDawSession({ title, bpm, lanes: [lane] }, { silent: true });
        return created.id;
      }
      if (starterInput) {
        const starter = scoreStarter(starterInput);
        if (starter?.code) {
          const bpm = synthSourceBpm(starter.code) || 120;
          const created = await createDawSession({
            title: starter.title || 'Synth score', bpm, lanes: [newLane('synth', starter.title || 'Synth', { synthSource: starter.code })],
          }, { silent: true });
          return created.id;
        }
      }
      if (midiTrack) {
        const found = await getTrackMidi(midiTrack.trackId, undefined, { silent: true });
        if (found?.midiTranscription) {
          const { lanes } = midiSynthLanes(await fetchTrackMidiBytes(found.midiTranscription), {
            title: midiTrack.title || 'MIDI', bpm: found.midiTranscription.bpm || 120, mapper: clipTimeMapper(null),
          });
          if (lanes.length) {
            const created = await createDawSession({
              title: midiTrack.title || 'MIDI project', bpm: found.midiTranscription.bpm || 120, lanes,
            }, { silent: true });
            return created.id;
          }
        }
        const opened = await openDawTrackProject(midiTrack.trackId, { silent: true });
        return opened.id;
      }
      const language = currentCodeLanguage(languageParam) || 'synth';
      const untouched = await findUntouchedCodeSketch(language);
      if (untouched) return untouched;
      const lane = newCodeLane(language, 120);
      const created = await createDawSession({ title: `${lane.name} sketch`, bpm: 120, lanes: [lane] }, { silent: true });
      return created.id;
    };

    run()
      .then((id) => {
        if (live) navigate(dawSessionPath(id), { replace: true, state: { focusPanel: 'code', ...(pendingTake ? { pendingTake } : {}) } });
      })
      .catch((err) => { if (live) setError(err?.message || 'Could not open code project in DAW'); });

    return () => { live = false; };
  }, [attempt, demo, languageParam, midiTrack, navigate, renderId, starterInput, trackId]);

  return error
    ? <LoadFailedState title="Could not open code in the DAW" hint={error} onRetry={() => setAttempt((n) => n + 1)} />
    : <p role="status" className="p-4 text-sm text-port-text-muted">Opening code project in DAW…</p>;
}

function NewHandoffLoader() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const trackId = params.get('trackId');
  const renderId = params.get('renderId') || undefined;
  const libraryFilename = params.get('libraryFilename') || '';
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!trackId && !libraryFilename) {
      navigate('/music/daw', { replace: true });
      return undefined;
    }
    let live = true;
    setError('');
    const run = async () => {
      if (trackId && !renderId) {
        const opened = await openDawTrackProject(trackId, { silent: true });
        return opened.id;
      }
      const title = trackId
        ? ((await getTrack(trackId, { silent: true }).catch(() => null))?.title || 'Untitled project')
        : libraryFilename.slice(0, 200);
      const source = trackId ? { trackId, ...(renderId ? { renderId } : {}) } : { libraryFilename };
      const created = await createDawSession({ title, bpm: 120, source }, { silent: true });
      return created.id;
    };
    run()
      .then((id) => { if (live) navigate(dawSessionPath(id), { replace: true }); })
      .catch((err) => { if (live) setError(err?.message || 'Could not open the take in the DAW'); });
    return () => { live = false; };
  }, [attempt, libraryFilename, navigate, renderId, trackId]);

  return error
    ? <LoadFailedState title="Could not open the take in the DAW" hint={error} onRetry={() => setAttempt((n) => n + 1)} />
    : <p role="status" className="p-4 text-sm text-port-text-muted">Opening take in DAW…</p>;
}

export default function DawStudio({ initialPanel = null }) {
  const { id, language, trackId } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  if (id === 'code' || language) return <CodeRouteLoader languageParam={language} />;
  if (trackId) return <TrackProjectLoader key={trackId} trackId={trackId} renderId={params.get('renderId')} focusPanel={initialPanel || location.state?.focusPanel || null} />;
  if (id === 'new') return <NewHandoffLoader />;
  if (!id) return <DawProjectStart />;
  // The offered take rides in history state, so a reload keeps it until it is added or dismissed.
  const clearPendingTake = () => navigate(`${location.pathname}${location.search}`, { replace: true, state: { ...location.state, pendingTake: undefined } });
  return (
    <DawWorkspace key={id} sessionId={id} initialPanel={initialPanel || location.state?.focusPanel || null}
      pendingTake={location.state?.pendingTake ?? null} onPendingTakeDone={clearPendingTake} />
  );
}
