import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import { useEffect, useRef, useState } from 'react';
import useMounted from '../../hooks/useMounted.js';
import useTrackRecord from '../../hooks/useTrackRecord.js';
import { Link } from '../../lib/router/index.js';
import { saveMusicVideoSongRevision, actOnMusicVideoSongRevision, getMusicVideoProject } from '../../services/apiMusicVideo.js';
import { trackAudioUrl } from '../../services/apiTracks.js';
import { subscribeSocketEvent, subscribeSocketReconcile } from '../../hooks/useSocketEvent';
import { formatCount } from '../../lib/formatters.js';

const STYLE_LIMIT = 1000;
const LYRICS_LIMIT = 5000;
const actionClass = 'min-h-[44px] rounded-md border border-port-border px-3 py-2 text-sm text-port-accent enabled:hover:border-port-accent focus-visible:outline-2 focus-visible:outline-port-accent disabled:opacity-50';

/** A saved draft never changes the current master. Only a listened-to candidate may replace it. */
export default function SongRevisionPanel({ project, tracks = [], onUpdated, onFork, disabled }) {
  const track = tracks.find((t) => t.id === project.trackId);
  const seed = project.songRevision?.fields || project.songRevisionHistory?.at(-1)?.fields;
  // A fork with no saved draft starts from the track's style prompt and lyrics, which the library's
  // summary rows omit — read that one record (only then) instead of the whole library.
  const { track: sourceTrack } = useTrackRecord(project.parentProjectId && !seed ? project.trackId || null : null);
  const draftFrom = (record) => ({
    title: (track?.title || project.name || '').slice(0, 80), style: record?.prompt || '',
    lyrics: record?.lyrics || (project.lyricCues || []).map((cue) => cue.text).join('\n'), instrumental: false,
  });
  const [fields, setFields] = useState(() => seed || draftFrom(null));
  const localEdited = useRef(false);
  useEffect(() => {
    if (sourceTrack && !localEdited.current) setFields(draftFrom(sourceTrack));
  }, [sourceTrack]);
  const editFields = (next) => { localEdited.current = true; setFields(next); };
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const mounted = useMounted();
  const [error, setError] = useState('');
  const [heard, setHeard] = useState({});
  const updateRef = useRef(onUpdated);
  const latestSequence = useRef(project.songRevision?.sequence || 0);
  latestSequence.current = Math.max(latestSequence.current, project.songRevision?.sequence || 0);
  updateRef.current = (next) => {
    if ((next.songRevision?.sequence || 0) < latestSequence.current) return;
    latestSequence.current = next.songRevision?.sequence || 0;
    if (!localEdited.current && next.songRevision?.fields) {
      setFields(next.songRevision.fields);
    }
    onUpdated(next);
    return next;
  };
  useEffect(() => {
    let active = true;
    let generation = 0;
    const receive = (event) => { if (active && event.projectId === project.id) { generation++; updateRef.current(event.project); } };
    const refresh = () => {
      const requested = ++generation;
      return getMusicVideoProject(project.id, { silent: true }).then((next) => {
        if (active && requested === generation && (next.songRevision?.sequence || 0) > latestSequence.current) updateRef.current(next);
      }).catch((err) => { if (active && requested === generation) setError(err.message); });
    };
    const stopSongRevision = subscribeSocketEvent('music-video:song-revision', receive);
    const stopReconcile = subscribeSocketReconcile(refresh);
    refresh();
    return () => { active = false; stopSongRevision(); stopReconcile(); };
  }, [project.id]);
  const revision = project.songRevision;
  const dirty = JSON.stringify(fields) !== JSON.stringify(revision?.fields);
  const run = async (request, onSaved) => {
    if (disabled || busyRef.current || !mounted.current) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    try {
      const { project: next } = await request();
      if (mounted.current && updateRef.current(next)) onSaved?.(next);
    } catch (err) {
      if (mounted.current) setError(err.message);
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  const action = (name, extra = {}) => run(() => actOnMusicVideoSongRevision(project.id, name, { revisionId: revision.id, ...extra }, { silent: true }));
  const settled = ['review', 'failed'].includes(revision?.status);
  const overLimit = isTextOverLimit(fields.style, STYLE_LIMIT) || isTextOverLimit(fields.lyrics, LYRICS_LIMIT);
  const canDraft = !revision || ['draft', 'canceled', 'failed'].includes(revision.status);
  const hasSong = !!(project.trackId || project.uploadedAudioFilename || track?.audioFilename);
  const hasLyrics = !!(sourceTrack?.lyrics || (project.lyricCues || []).length > 0 || project.songRevision?.fields?.lyrics);
  const hasRevision = !!(project.songRevision || (project.songRevisionHistory || []).length > 0);
  const canFork = hasSong || hasLyrics;
  if (!project.parentProjectId && !hasRevision && !canFork) {
    return null;
  }
  return <section aria-label="Song revision" className="min-w-0 space-y-3 rounded-lg border border-port-border bg-port-card p-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-medium">Revise lyrics & song</h3>
      <button type="button" disabled={busy || disabled} onClick={() => { if (!disabled && !busyRef.current && mounted.current) onFork?.(); }} className={actionClass}>Fork & revise song</button>
    </div>
    <p className="text-xs text-port-text-muted">Fork preserves this version and its video. Edit the fork’s song, generate Suno candidates, then listen and select new audio. Saving a draft uses no credits.</p>
    {project.parentProjectId && <p className="text-xs">Version {formatCount(project.version || 2)} · <Link className="text-port-accent" to={`/music-video/${project.parentProjectId}`}>Previous version</Link> · {formatCount(project.songRevisionHistory?.length || 0)} prior song revisions</p>}
    {project.parentProjectId && <>
      <fieldset disabled={busy || disabled || !canDraft} className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2">
        <div><label htmlFor="song-revision-title" className="block text-xs">Song title</label><input id="song-revision-title" value={fields.title} maxLength={80} onChange={(e) => editFields({ ...fields, title: e.target.value })} className="w-full rounded border border-port-border bg-port-bg p-2" /></div>
        <div><label htmlFor="song-revision-style" className="block text-xs">Suno musical style</label><LimitedTextarea id="song-revision-style" value={fields.style} limit={STYLE_LIMIT} onChange={(e) => editFields({ ...fields, style: e.target.value })} className="w-full rounded border border-port-border bg-port-bg p-2" /></div>
        <div className="sm:col-span-2"><label htmlFor="song-revision-lyrics" className="block text-xs">Revision lyrics</label><LimitedTextarea id="song-revision-lyrics" rows={6} value={fields.lyrics} limit={LYRICS_LIMIT} onChange={(e) => editFields({ ...fields, lyrics: e.target.value })} className="w-full rounded border border-port-border bg-port-bg p-2" /></div>
        <label className="flex items-center gap-2 text-xs" htmlFor="song-revision-instrumental"><input id="song-revision-instrumental" type="checkbox" checked={fields.instrumental} onChange={(e) => editFields({ ...fields, instrumental: e.target.checked })} />Instrumental</label>
        <button type="button" disabled={!dirty || overLimit || !fields.title.trim() || !fields.style.trim() || (!fields.instrumental && !fields.lyrics.trim())} onClick={() => run(() => saveMusicVideoSongRevision(project.id, fields, { silent: true }), (next) => { localEdited.current = false; setFields(next.songRevision.fields); })} className={actionClass}>Save song draft</button>
      </fieldset>
      {revision && <>
        <p role="status" className="text-sm">Song revision: {revision.status}</p>
        {revision.error && <p role="alert" className="text-sm text-port-warning">{revision.error}. Downloads can resume using the same submitted songs. If no song IDs were returned, check Suno before creating another draft.</p>}
        <div className="flex flex-wrap gap-3">
          {['draft', 'failed', 'generating'].includes(revision.status) && <button type="button" disabled={busy || disabled || dirty || revision.status === 'generating'} onClick={() => action('generate')} className={actionClass}>{revision.submitted ? 'Resume candidate downloads' : 'Generate with Suno — uses credits'}</button>}
          {revision.status !== 'selected' && revision.status !== 'canceled' && <button type="button" disabled={busy || disabled} onClick={() => action('cancel')} className={actionClass}>Cancel song revision</button>}
        </div>
        <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
          {(revision.candidates || []).map((candidate, index) => <div key={`${revision.id}:${candidate.songId}`} className="min-w-0 space-y-2 rounded border border-port-border p-2">
            <a href={`https://suno.com/song/${encodeURIComponent(candidate.songId)}`} target="_blank" rel="noreferrer" className="text-sm text-port-accent">Suno candidate {formatCount(index + 1)}</a>
            <audio controls preload="none" src={trackAudioUrl(candidate.filename)} aria-label={`Listen to candidate ${index + 1}`} onPlay={() => setHeard((old) => ({ ...old, [`${revision.id}:${candidate.songId}`]: true }))} className="w-full" />
            <button type="button" disabled={busy || disabled || !settled || !heard[`${revision.id}:${candidate.songId}`]} onClick={() => action('select', { songId: candidate.songId })} className={actionClass}>Use candidate {formatCount(index + 1)}</button>
          </div>)}
        </div>
        {revision.status === 'selected' && <div className="space-y-2 text-sm" role="status">
          <p>New master selected. Art and editable composition source are retained. The Song step re-times the lyrics on the new vocal and moves the shots to the new song.</p>
          <ol className="list-inside list-decimal space-y-1">
            <li><Link className="text-port-accent" to={`/music-video/${project.id}/setup`}>Follow the re-time on the Song step, then replan the shots it flags.</Link></li>
            <li><Link className="text-port-accent" to={`/music-video/${project.id}/produce#mv-composition`}>Regenerate or reimport the composition against the new audio.</Link> Imported source can contain a fuller timeline than the Storyboard; revise that source too.</li>
            <li><Link className="text-port-accent" to={`/music-video/${project.id}/review#mv-draft-excerpts`}>Render a draft of the changed sections before the full video.</Link></li>
          </ol>
        </div>}
      </>}
    </>}
    {!!project.songRevisionHistory?.length && <details>
      <summary className="cursor-pointer py-2 text-sm">Previous song revision provenance</summary>
      <ul className="space-y-2 text-xs">{project.songRevisionHistory.map(previous => <li key={previous.id} className="rounded border border-port-border p-2">
        <p>{previous.fields?.title} · {previous.status}</p>
        <p className="whitespace-pre-wrap">{previous.fields?.style}</p>
        {previous.selectedSongId && <a className="text-port-accent" href={`https://suno.com/song/${encodeURIComponent(previous.selectedSongId)}`} target="_blank" rel="noreferrer">Selected Suno source</a>}
      </li>)}</ul>
    </details>}
    {error && <p role="alert" className="text-sm text-port-error">{error}</p>}
  </section>;
}
