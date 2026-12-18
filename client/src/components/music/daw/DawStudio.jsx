/**
 * DawStudio — the Music hub's DAW tab.
 *
 * `/music/daw` lists sessions, `/music/daw/new` starts one (optionally from
 * a track take handed off by Tracks: `?trackId=…&renderId=…`, which can also
 * be appended to an existing session), and `/music/daw/:sessionId` opens the
 * workstation. The selected session lives in the URL so it is deep-linkable.
 */

import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from '../../../lib/router/index.js';
import { AudioWaveform, Loader2, Plus, Trash2 } from '../../icons';
import ConfirmButtonPair from '../../ui/ConfirmButtonPair';
import LoadFailedState from '../../ui/LoadFailedState';
import { timeAgo } from '../../../lib/formatters';
import { createDawSession, deleteDawSession, importDawBundle, importDawTrack, openDawTrackProject } from '../../../services/apiDaw.js';
import FilePickerButton from '../../ui/FilePickerButton';
import { getTrack } from '../../../services/apiTracks.js';
import { FIELD_CLASS, GHOST_BTN, LABEL_CLASS, PRIMARY_BTN } from '../designerStyles';
import { lazyWithReload } from '../../../lib/lazyWithReload';
import DawTrackPicker from './DawTrackPicker';
import DawProjectLoader from './DawProjectLoader';
import { dawSessionPath, useDawSessionList } from './useDawSessionList.js';

const MusicCodeStudio = lazyWithReload(() => import('../MusicCodeStudio'));
const TracksManager = lazyWithReload(() => import('../TracksManager'));
const DawWorkspace = lazyWithReload(() => import('./DawWorkspace'));

function NewSessionForm({ defaultTitle = 'Untitled project', busyLabel = 'Creating…', submitLabel = 'New project', onCreate }) {
  const [title, setTitle] = useState(defaultTitle);
  const [bpm, setBpm] = useState(120);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => setTitle(defaultTitle), [defaultTitle]);
  const submit = async (event) => {
    event.preventDefault();
    if (busy || !title.trim()) return;
    setBusy(true);
    setError('');
    await onCreate({ title: title.trim(), bpm: Number(bpm) || 120 }).catch((err) => setError(err?.message || 'Could not create the project'));
    setBusy(false);
  };
  return (
    <form onSubmit={submit} className="flex flex-wrap items-end gap-2" aria-label="New DAW project">
      <div className="min-w-48 flex-1">
        <label htmlFor="daw-new-title" className={LABEL_CLASS}>Title</label>
        <input id="daw-new-title" className={FIELD_CLASS} value={title} maxLength={200} onChange={(event) => setTitle(event.target.value)} />
      </div>
      <div className="w-24">
        <label htmlFor="daw-new-bpm" className={LABEL_CLASS}>BPM</label>
        <input id="daw-new-bpm" type="number" min={30} max={300} className={FIELD_CLASS} value={bpm} onChange={(event) => setBpm(event.target.value)} />
      </div>
      <button type="submit" className={PRIMARY_BTN} disabled={busy || !title.trim()}>
        {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
        {busy ? busyLabel : submitLabel}
      </button>
      {error && <p role="alert" className="basis-full text-xs text-port-error">{error}</p>}
    </form>
  );
}

function SessionList() {
  const navigate = useNavigate();
  const list = useDawSessionList();
  const [confirming, setConfirming] = useState(null);
  const [bundleBusy, setBundleBusy] = useState(false);
  const [bundleError, setBundleError] = useState('');
  const importBundle = async (event) => {
    const file = event.target.files?.[0];
    if (!file || bundleBusy) return;
    setBundleBusy(true);
    setBundleError('');
    try { const session = await importDawBundle(file, { silent: true }); navigate(dawSessionPath(session.id)); }
    catch (error) { setBundleError(error.message || 'Could not import the bundle'); }
    finally { setBundleBusy(false); }
  };
  const create = async (fields) => {
    const session = await createDawSession(fields, { silent: true });
    navigate(dawSessionPath(session.id));
  };
  const remove = async (id) => {
    setConfirming(null);
    // A failed delete is already reported by the request's toast; the row stays.
    await deleteDawSession(id).then(() => list.dropSession(id)).catch(() => {});
  };
  return (
    <div className="mx-auto max-w-4xl space-y-4">
      {/* Glass cards create stacking contexts; raise the search card, not just its dropdown. */}
      <section className="relative focus-within:z-30 rounded-lg border border-port-border bg-port-card p-4">
        <h2 className="mb-1 text-sm font-semibold text-white">Music workspace</h2>
        <p className="mb-3 text-xs text-gray-400">Open an existing music project, or write, revise and render a track with PortOS Synth, SuperCollider, Tone.js or Strudel.</p>
        <DawTrackPicker />
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <DawProjectLoader showManage={false} />
          <Link to="/music/daw/library" className={GHOST_BTN}>Manage track library</Link>
        </div>
      </section>
      <section className="rounded-lg border border-port-border bg-port-card p-4">
        <h2 className="mb-1 flex items-center gap-2 text-sm font-semibold text-white"><AudioWaveform className="h-4 w-4" /> DAW projects</h2>
        <p className="mb-3 text-xs text-gray-400">
          Arrange audio takes, PortOS Synth and SuperCollider parts on one timeline, mix them, and bounce the result to a track.
        </p>
        <NewSessionForm onCreate={create} />
      </section>
      <details className="rounded-lg border border-port-border bg-port-card p-3">
        <summary className="cursor-pointer text-sm font-medium text-port-text">Project bundles (preview)</summary>
        <p className="my-2 text-xs text-port-text-muted">For moving sessions between instances, not a full backup. Older bounces without a session link are not included. External artist portraits and album covers must be made local before exporting.</p>
        <FilePickerButton className={GHOST_BTN} accept=".zip,application/zip" disabled={bundleBusy} onChange={importBundle}>Import DAW bundle</FilePickerButton>
        {bundleError && <p role="alert" className="mt-2 text-xs text-port-error">{bundleError}</p>}
      </details>
      {list.status === 'error' ? (
        <LoadFailedState title="Could not load DAW projects" hint={list.error} onRetry={list.reload} />
      ) : list.status === 'loading' && !list.sessions.length ? (
        <p className="text-xs text-gray-500">Loading projects…</p>
      ) : !list.sessions.length ? (
        <p className="text-xs text-gray-500">No projects yet. Create one above, or use “Open in DAW” on a track take.</p>
      ) : (
        <ul className="divide-y divide-port-border rounded-lg border border-port-border bg-port-card">
          {list.sessions.map((session) => (
            <li key={session.id} className="flex flex-wrap items-center justify-between gap-2 p-3">
              <Link to={dawSessionPath(session.id)} className="min-w-0 flex-1 text-port-accent hover:underline">
                <span className="block truncate font-medium">{session.title}</span>
                <span className="text-xs text-gray-500">
                  {session.bpm} BPM · {session.timeSignature.join('/')} · {session.laneCount} {session.laneCount === 1 ? 'lane' : 'lanes'} · edited {timeAgo(session.updatedAt)}
                </span>
              </Link>
              <details className="relative">
                <summary className={`${GHOST_BTN} cursor-pointer`}>Export bundle</summary>
                <div className="absolute right-0 z-20 mt-1 w-64 max-w-[calc(100vw-1rem)] rounded border border-port-border bg-port-card p-3 shadow-lg">
                  <p className="mb-2 text-xs text-port-text-muted">Preview: older bounces without a session link are not included. External artwork must be made local first.</p>
                  <a className={`${GHOST_BTN} aria-disabled:opacity-50`} aria-disabled={bundleBusy}
                    href={bundleBusy ? undefined : `/api/daw/sessions/${encodeURIComponent(session.id)}/bundle-stream`}
                    download="portos-daw.zip">Download bundle (preview)</a>
                </div>
              </details>
              {confirming === session.id ? (
                <ConfirmButtonPair prompt="Delete?" confirmText="Delete" tone="error" ariaLabel={`Confirm delete ${session.title}`}
                  onConfirm={() => remove(session.id)} onCancel={() => setConfirming(null)} />
              ) : (
                <button type="button" className={GHOST_BTN} aria-label={`Delete ${session.title}`} onClick={() => setConfirming(session.id)}>
                  <Trash2 className="h-4 w-4" />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** `/music/daw/new`: create a session, or hand a track take to a new or an existing one. */
function NewSession() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const trackId = params.get('trackId');
  const renderId = params.get('renderId') || undefined;
  const libraryFilename = params.get('libraryFilename') || '';
  const libraryLabel = libraryFilename.slice(0, 200);
  const list = useDawSessionList();
  const [track, setTrack] = useState({ status: trackId ? 'loading' : 'none', title: '', error: '' });
  const [appending, setAppending] = useState(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!trackId) return undefined;
    setTrack({ status: 'loading', title: '', error: '' });
    let live = true;
    getTrack(trackId, { silent: true })
      .then((loaded) => live && setTrack({ status: 'ready', title: loaded.title, error: '' }))
      .catch((err) => live && setTrack({ status: 'error', title: '', error: err?.message || 'Could not load the track' }));
    return () => { live = false; };
  }, [trackId, attempt]);

  const take = trackId ? { trackId, ...(renderId ? { renderId } : {}) } : libraryFilename ? { libraryFilename } : null;
  const sourceTitle = track.title || libraryLabel;
  const create = async (fields) => {
    const session = await createDawSession({ ...fields, ...(take && { source: take }) }, { silent: true });
    navigate(dawSessionPath(session.id), { replace: true });
  };
  const append = async (id) => {
    setAppending(id);
    setError('');
    await importDawTrack(id, take, { silent: true })
      .then(() => navigate(dawSessionPath(id), { replace: true }))
      .catch((err) => setError(err?.message || 'Could not add the take to that project'));
    setAppending(null);
  };

  if (track.status === 'error') return <LoadFailedState title="Could not load the track to open in the DAW" hint={track.error} onRetry={() => setAttempt((n) => n + 1)} />;
  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <section className="rounded-lg border border-port-border bg-port-card p-4">
        <h2 className="mb-3 text-sm font-semibold text-white">
          {take ? `Open “${sourceTitle || '…'}” in a new project` : 'New DAW project'}
        </h2>
        {track.status === 'loading' ? <p className="text-xs text-gray-500">Loading track…</p> : (
          <NewSessionForm defaultTitle={sourceTitle || 'Untitled project'} submitLabel={take ? 'Create with this take' : 'New project'} onCreate={create} />
        )}
      </section>
      {take && (
        <section className="rounded-lg border border-port-border bg-port-card p-4">
          <h2 className="mb-2 text-sm font-semibold text-white">…or add it to an existing project</h2>
          {error && <p role="alert" className="mb-2 text-xs text-port-error">{error}</p>}
          {list.status === 'error' ? <LoadFailedState title="Could not load DAW projects" hint={list.error} onRetry={list.reload} />
            : !list.sessions.length ? <p className="text-xs text-gray-500">{list.status === 'loading' ? 'Loading projects…' : 'No projects yet.'}</p> : (
              <ul className="space-y-1">
                {list.sessions.map((session) => (
                  <li key={session.id} className="flex items-center justify-between gap-2">
                    <span className="min-w-0 truncate text-sm text-gray-200">{session.title}</span>
                    <button type="button" className={GHOST_BTN} disabled={!!appending} onClick={() => append(session.id)}>
                      {appending === session.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />} Add lane
                    </button>
                  </li>
                ))}
              </ul>
            )}
        </section>
      )}
    </div>
  );
}

function TrackProject({ trackId }) {
  const navigate = useNavigate();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setError('');
    openDawTrackProject(trackId, { silent: true })
      .then(({ id }) => { if (live) navigate(dawSessionPath(id), { replace: true }); })
      .catch((err) => { if (live) setError(err?.message || 'Could not open the project'); });
    return () => { live = false; };
  }, [attempt, navigate, trackId]);
  return error
    ? <LoadFailedState title="Could not open the DAW project" hint={error} onRetry={() => setAttempt((n) => n + 1)} />
    : <p role="status" className="p-4 text-sm text-port-text-muted">Opening music project…</p>;
}

export default function DawStudio({ library = false }) {
  const { id, language, trackId } = useParams();
  if (library) return (
    <div className="min-h-0 flex-1 overflow-auto p-4">
      <Link to="/music/daw" className={GHOST_BTN}>DAW projects</Link>
      <TracksManager />
    </div>
  );
  if (id === 'code' || language) return <div className="min-h-0 flex-1 overflow-auto"><MusicCodeStudio /></div>;
  if (trackId) return <TrackProject key={trackId} trackId={trackId} />;
  if (!id) return <div className="min-h-0 flex-1 overflow-auto p-4"><SessionList /></div>;
  if (id === 'new') return <div className="min-h-0 flex-1 overflow-auto p-4"><NewSession /></div>;
  return <DawWorkspace key={id} sessionId={id} />;
}
