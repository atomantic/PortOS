/**
 * DawTrackDetailsPanel — full track metadata, generation, renders/takes, stems,
 * synced lyrics and MIDI read-through inside the DAW full-screen studio.
 *
 * Replaces the retired standalone TracksManager page so every track detail action
 * (edit title/artist/album/prompt/lyrics, upload or import Suno audio, attach from
 * library, generate audio/chiptune/waveform, switch/remix/delete takes, arrange a
 * take on the timeline, rate and compare takes, merge the track into another, or
 * load a take's code) stays inside the DAW workspace.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from '../../../lib/router/index.js';
import useRecordTitle from '../../../hooks/useRecordTitle.js';
import { FileMusic, Library, Loader2, Music2, Plus, Save, Sparkles, Trash2, Upload } from '../../icons';
import LimitedTextarea, { isTextOverLimit } from '../../ui/LimitedTextarea.jsx';
import BrailleSpinner from '../../BrailleSpinner';
import toast from '../../ui/Toast';
import FilePickerButton from '../../ui/FilePickerButton';
import ConfirmButtonPair from '../../ui/ConfirmButtonPair';
import Field from '../../ui/FormField';
import ListLoadError from '../../ui/ListLoadError';
import { useConfirmDelete } from '../../../hooks/useConfirmDelete';
import useCoalescedRead from '../../../hooks/useCoalescedRead';
import useAsyncAction from '../../../hooks/useAsyncAction.js';
import { useSocketEvent } from '../../../hooks/useSocketEvent';
import { focusGroup } from '../../../lib/a11yKeyboard';
import { changedFields, keepTyped } from '../../../lib/changedFields';
import { formatBytes, libraryAudioName } from '../../../lib/formatters';
import { useAnnotationMap } from '../../../hooks/useMediaAnnotations';
import { CREATIVE_ANNOTATION_KINDS, trackAnnotationKey } from '../../../lib/creativeAnnotationKeys.js';
import CreativeRating from '../../media/CreativeRating';
import { withUnlistedOption } from '../../../lib/withUnlistedOption';
import ArtistPicker from '../ArtistPicker';
import MusicGenPanel from '../MusicGenPanel';
import ChiptunePanel from '../ChiptunePanel';
import TrackWaveformHost from '../TrackWaveformHost';
import TrackStems from '../TrackStems';
import TrackRenderCard from '../TrackRenderCard';
import TrackRenderModal from '../TrackRenderModal';
import TrackTakeCompare from '../TrackTakeCompare';
import TrackMergeControl from '../TrackMergeControl';
import TrackSyncedLyricsPanel from '../TrackSyncedLyricsPanel';
import TrackMidiPanel from '../TrackMidiPanel';
import MidiVisualization from '../../songs/MidiVisualization.jsx';
import { listMusicVideoMidiSources } from '../../../services/apiMusicVideo.js';
import { listAlbums } from '../../../services/apiAlbums.js';
import {
  TRACK_LYRICS_MAX, TRACK_PROMPT_MAX, TRACK_TITLE_MAX,
  attachTrackAudio, createTrack, deleteTrack, deleteTrackRender, getTrack, getTrackUsage,
  listMusicLibrary, mergeTrack, selectTrackRender, trackAudioUrl, updateTrack, updateTrackRender, uploadTrackAudio,
} from '../../../services/apiTracks.js';
import { deleteTrackPrompt, trackUserLink } from '../../../lib/trackUsage.js';
import { currentCodeLanguage } from '../studio/savedCodeSong.js';
import { SOUNDTRACK_UPLOAD_MAX_BYTES } from '../../../../../server/lib/uploadLimits.js';

const emptyForm = (title = '') => ({
  title, albumId: '', artistId: '', artist: '', lyrics: '', prompt: '',
});

const formFromTrack = (track) => ({
  title: track.title || '',
  albumId: track.albumId || '',
  artistId: track.artistId || '',
  artist: track.artist || '',
  lyrics: track.lyrics || '',
  prompt: track.prompt || '',
});

const initialGenMode = (track) => {
  if (track?.engine === 'waveform' && track?.waveSketch) return 'drawn';
  return track?.chiptuneScore ? 'chiptune' : 'audio';
};

const TRACK_RATING_KINDS = [CREATIVE_ANNOTATION_KINDS.track];

export default function DawTrackDetailsPanel({
  trackId, sessionTitle = '', onLinkTrack, onDeletedTrack, onImportTake, onLoadCodeTake, onOpenMidiInDaw,
  onMergeTrack = (fromId, intoId) => mergeTrack(fromId, intoId, { silent: true }),
}) {
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);
  const [track, setTrack] = useState(null);
  useRecordTitle(track && track.id === trackId ? track.title : undefined);
  const [albums, setAlbums] = useState([]);
  const [mvProjects, setMvProjects] = useState([]);
  // `{ users }` of the open track; null until read, `{ unknown: true }` if the read failed.
  const [usage, setUsage] = useState(null);
  // The wider read behind the delete confirm: 'checking', 'failed', or null once it is in `usage`.
  const [deleteCheck, setDeleteCheck] = useState(null);
  const [loading, setLoading] = useState(Boolean(trackId));
  const [loadError, setLoadError] = useState(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [form, setForm] = useState(() => emptyForm(sessionTitle));
  const ratings = useAnnotationMap({ kinds: TRACK_RATING_KINDS });
  const [saving, setSaving] = useState(false);
  const [openingDesigner, setOpeningDesigner] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [libraryLoading, setLibraryLoading] = useState(false);
  const [libraryError, setLibraryError] = useState(null);
  const [library, setLibrary] = useState([]);
  const [modalRender, setModalRender] = useState(null);
  const sectionRef = useRef(null);
  // Set when the take details dialog closes on a delete, whose Details button goes away too.
  const focusPanelAfterDialogRef = useRef(false);
  const [remix, setRemix] = useState(null);
  const [chiptuneRemix, setChiptuneRemix] = useState(null);
  const [genMode, setGenMode] = useState('audio');
  const { isConfirming: isConfirmingDelete, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();
  const remixNonceRef = useRef(0);
  const libraryRequestRef = useRef(0);
  const activeIdRef = useRef(trackId);
  const hydratedIdRef = useRef(null);
  // What the form was last filled with: a save sends only the fields that differ from it.
  const baselineRef = useRef(null);

  activeIdRef.current = trackId;

  useEffect(() => {
    let active = true;
    setLoadError(null);
    if (!trackId) {
      setTrack(null);
      setUsage(null);
      setLoading(false);
      setCreating(false);
      hydratedIdRef.current = null;
      setForm(emptyForm(sessionTitle));
      Promise.all([listAlbums({ silent: true }), listMusicVideoMidiSources({ silent: true })])
        .then(([albumList, mvList]) => {
          if (!active) return;
          setAlbums(Array.isArray(albumList) ? albumList : []);
          setMvProjects(Array.isArray(mvList) ? mvList : []);
        })
        .catch(() => {});
      return () => { active = false; };
    }
    setLoading(true);
    setCreating(false);
    setUsage(null);
    Promise.all([
      getTrack(trackId, { silent: true }),
      listAlbums({ silent: true }),
      listMusicVideoMidiSources({ silent: true }),
      getTrackUsage(trackId, { silent: true }).catch(() => ({ unknown: true })),
    ])
      .then(([loadedTrack, albumList, mvList, usageRows]) => {
        if (!active) return;
        setTrack(loadedTrack);
        setUsage(usageRows);
        setAlbums(Array.isArray(albumList) ? albumList : []);
        setMvProjects(Array.isArray(mvList) ? mvList : []);
        if (hydratedIdRef.current !== trackId) {
          hydratedIdRef.current = trackId;
          baselineRef.current = formFromTrack(loadedTrack);
          setForm(baselineRef.current);
          setGenMode(initialGenMode(loadedTrack));
          setModalRender(null);
          setRemix(null);
          setChiptuneRemix(null);
          setLibraryOpen(false);
          cancelDelete();
        }
      })
      .catch((err) => {
        if (active) setLoadError(err instanceof Error ? err : new Error(err?.message || 'Could not load track details'));
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [trackId, loadAttempt]);

  const reread = useCallback(async () => {
    if (!activeIdRef.current) return;
    const result = await Promise.all([
      getTrack(activeIdRef.current, { silent: true }),
      listAlbums({ silent: true }),
    ]).catch(() => null);
    if (!result) return;
    const [loadedTrack, albumList] = result;
    if (loadedTrack && loadedTrack.id === activeIdRef.current) {
      setTrack(loadedTrack);
      // Fields not edited here follow the record, so a lyric line corrected in the lyrics lane is not typed over from an old copy.
      if (hydratedIdRef.current === loadedTrack.id) {
        const before = baselineRef.current;
        const next = formFromTrack(loadedTrack);
        baselineRef.current = next;
        setForm((current) => keepTyped(current, before, next));
      }
    }
    if (Array.isArray(albumList)) setAlbums(albumList);
  }, []);
  const refresh = useCoalescedRead(reread);
  useSocketEvent('track:changed', refresh, { reconcile: refresh });
  useSocketEvent('album:changed', refresh);

  // An effect, because the closing dialog hands focus back to its opener first.
  useEffect(() => {
    if (modalRender || !focusPanelAfterDialogRef.current) return;
    focusPanelAfterDialogRef.current = false;
    focusGroup(sectionRef.current?.closest('[role="tabpanel"], [role="dialog"]'));
  }, [modalRender]);

  const persisted = creating ? null : track;
  const overLimit = isTextOverLimit(form.prompt, TRACK_PROMPT_MAX) || isTextOverLimit(form.lyrics, TRACK_LYRICS_MAX);

  const persistForm = async () => {
    const title = form.title.trim();
    if (!title) { toast.error('Track title is required'); return null; }
    const submitted = { ...form, title };
    const settle = (saved) => {
      setTrack(saved);
      baselineRef.current = formFromTrack(saved);
      setForm((current) => keepTyped(current, form, formFromTrack(saved)));
    };
    setSaving(true);
    if (!persisted) {
      const created = await createTrack(submitted, { silent: true })
        .catch((err) => { toast.error(err.message || 'Failed to create track'); return null; });
      setSaving(false);
      if (!created) return null;
      setCreating(false);
      settle(created);
      hydratedIdRef.current = created.id;
      onLinkTrack?.(created.id);
      return created;
    }
    const changes = changedFields(submitted, baselineRef.current);
    // The server refuses an empty patch: with nothing to send, the form takes the current record.
    const updated = await (Object.keys(changes).length ? updateTrack(persisted.id, changes, { silent: true }) : Promise.resolve(persisted))
      .catch((err) => { toast.error(err.message || 'Failed to save track'); return null; });
    setSaving(false);
    if (!updated) return null;
    if (activeIdRef.current === updated.id) settle(updated);
    return updated;
  };

  const handleSave = async () => {
    const isNew = !persisted;
    const saved = await persistForm();
    if (!saved) return;
    toast.success(isNew ? `Created "${saved.title}"` : 'Saved');
  };

  const openDesigner = async () => {
    setOpeningDesigner(true);
    const saved = await persistForm();
    setOpeningDesigner(false);
    if (!saved) return;
    navigate(`/music/generate/concept?trackId=${encodeURIComponent(saved.id)}`);
  };

  // Read every dependent when the owner asks to delete, so the confirm names what exists now.
  const startDelete = (id) => {
    requestDelete(id);
    setDeleteCheck('checking');
    getTrackUsage(id, { all: true, silent: true })
      .then((rows) => {
        if (activeIdRef.current !== id) return;
        setUsage(rows);
        setDeleteCheck(null);
      })
      .catch(() => { if (activeIdRef.current === id) setDeleteCheck('failed'); });
  };

  const handleDelete = async () => {
    if (!persisted) return;
    const targetId = persisted.id;
    await deleteTrack(targetId, { silent: true })
      .then(() => {
        setTrack(null);
        hydratedIdRef.current = null;
        onDeletedTrack?.(targetId);
        toast.success('Track deleted');
      })
      .catch((err) => toast.error(err.message || 'Delete failed'));
  };

  const requireSaved = () => {
    if (!persisted) { toast.error('Save the track first, then add audio'); return false; }
    return true;
  };

  const uploadAudio = async (file, fields = {}) => {
    if (!file || !requireSaved()) return;
    if (file.size > SOUNDTRACK_UPLOAD_MAX_BYTES) { toast.error(`Audio exceeds ${formatBytes(SOUNDTRACK_UPLOAD_MAX_BYTES, 0)}`); return; }
    const targetId = persisted.id;
    setUploading(true);
    const fd = new FormData();
    Object.entries(fields).forEach(([k, v]) => fd.append(k, v));
    fd.append('track', file, file.name);
    const res = await uploadTrackAudio(targetId, fd, { silent: true })
      .catch((err) => { toast.error(err.message || 'Upload failed'); return null; });
    setUploading(false);
    if (res?.track) {
      setTrack(res.track);
      toast.success(fields.source === 'suno' ? 'Suno export imported' : 'Audio uploaded');
    }
  };

  const handleSunoExport = async (event) => {
    const file = event.target.files?.[0];
    if (!file || !requireSaved()) return;
    const saved = await persistForm();
    if (!saved) return;
    await uploadAudio(file, { source: 'suno', prompt: saved.prompt || '', lyrics: saved.lyrics || '' });
  };

  const openLibrary = async () => {
    if (!requireSaved()) return;
    const request = ++libraryRequestRef.current;
    setLibraryOpen(true);
    setLibraryLoading(true);
    setLibraryError(null);
    await listMusicLibrary({ silent: true }).then((res) => {
      if (request !== libraryRequestRef.current) return;
      setLibrary(Array.isArray(res?.tracks) ? res.tracks : []);
    }).catch((err) => {
      if (request !== libraryRequestRef.current) return;
      setLibraryError(err);
      setLibrary([]);
    }).finally(() => {
      if (request === libraryRequestRef.current) setLibraryLoading(false);
    });
  };

  const attachFromLibrary = async (filename) => {
    setLibraryOpen(false);
    if (!persisted) return;
    const res = await attachTrackAudio(persisted.id, filename, { silent: true })
      .catch((err) => { toast.error(err.message || 'Attach failed'); return null; });
    if (res?.track) {
      setTrack(res.track);
      toast.success('Audio attached');
    }
  };

  const selectRender = async (render) => {
    if (!persisted) return;
    const res = await selectTrackRender(persisted.id, render.id, { silent: true })
      .catch((err) => { toast.error(err.message || 'Failed to select render'); return null; });
    if (res?.track) setTrack(res.track);
  };

  const deleteRender = async (render) => {
    if (!persisted) return;
    setModalRender((current) => (current?.id === render.id ? null : current));
    const res = await deleteTrackRender(persisted.id, render.id, { silent: true })
      .catch((err) => { toast.error(err.message || 'Failed to delete render'); return null; });
    if (res?.track) setTrack(res.track);
  };

  // Resolves true once stored, so the note box knows it may show the saved text.
  const annotateRender = async (render, changes) => {
    if (!persisted) return false;
    const res = await updateTrackRender(persisted.id, render.id, changes, { silent: true })
      .catch((err) => { toast.error(err.message || 'Failed to save the take'); return null; });
    if (res?.track) setTrack(res.track);
    return Boolean(res?.track);
  };

  const merge = async (intoId) => {
    await onMergeTrack(persisted.id, intoId);
    toast.success('Tracks merged');
  };

  // A null import means no session is open, which is not a success; a server refusal arrives as its reason.
  const [openTakeInDaw] = useAsyncAction(async (render) => {
    const next = await onImportTake({ trackId: persisted.id, renderId: render.id });
    if (!next) throw new Error('No DAW session is open to put the take in');
    toast.success(`Opened "${persisted.title}" in the DAW`);
  }, { errorMessage: 'Could not open the take in the DAW' });

  const remixRender = (render) => {
    setModalRender(null);
    remixNonceRef.current += 1;
    if (render.engine === 'chiptune') {
      setGenMode('chiptune');
      setChiptuneRemix({ prompt: render.prompt || '', nonce: remixNonceRef.current });
      return;
    }
    if (render.engine === 'waveform' && persisted?.waveSketch) {
      setGenMode('drawn');
      if (render.prompt) setForm((prev) => ({ ...prev, prompt: render.prompt }));
      return;
    }
    if (render.engine === 'waveform' && persisted) {
      navigate(`/music/generate/render?trackId=${encodeURIComponent(persisted.id)}&engine=drawn`);
      return;
    }
    if ((render.engine === 'code' || render.codeProvenance?.source) && persisted) {
      onLoadCodeTake?.({
        trackId: persisted.id,
        renderId: render.id,
        title: persisted.title,
        language: currentCodeLanguage(render.codeProvenance?.language) || 'synth',
        code: render.codeProvenance?.source || '',
      });
      return;
    }
    setGenMode('audio');
    setForm((prev) => ({
      ...prev,
      ...((render.authoredPrompt || render.prompt) ? { prompt: render.authoredPrompt || render.prompt } : {}),
      ...(render.lyrics ? { lyrics: render.lyrics } : {}),
    }));
    setRemix({
      engineId: render.engine,
      modelId: render.modelId,
      durationSec: render.durationSec,
      ...(typeof render.instrumentalOnly === 'boolean' ? { instrumentalOnly: render.instrumentalOnly } : {}),
      nonce: remixNonceRef.current,
    });
  };

  const renders = useMemo(() => {
    const list = Array.isArray(persisted?.renders) ? [...persisted.renders] : [];
    return list.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  }, [persisted]);
  const activeFilename = persisted?.audioFilename || '';
  const midiSource = useMemo(() => (persisted?.id ? mvProjects.find((p) => p.trackId === persisted.id) || null : null), [mvProjects, persisted]);
  const albumOptions = withUnlistedOption(albums, form.albumId, (albumId) => ({ id: albumId, title: 'Linked album (unavailable)' }));
  const genModes = [
    ['audio', 'Audio model'],
    ['chiptune', 'Chiptune'],
    ...(persisted?.waveSketch ? [['drawn', 'Drawn wave']] : []),
  ];

  if (loading) {
    return <div className="p-2 text-xs text-port-text-muted"><BrailleSpinner text="Loading track details…" /></div>;
  }
  if (loadError) {
    return <ListLoadError what="track details" error={loadError} onRetry={() => setLoadAttempt((n) => n + 1)} />;
  }
  if (!persisted && !creating) {
    return (
      <section aria-label="Track details" className="space-y-3 text-xs text-port-text-muted">
        <p>This project is not linked to a library track yet. Create a track to edit artist, album, lyrics, prompt, takes, and stems right here.</p>
        <button
          type="button"
          className="port-studio-btn port-studio-btn-primary"
          onClick={(event) => {
            focusGroup(event.currentTarget.closest('[role="tabpanel"]'));
            setForm(emptyForm(sessionTitle));
            setCreating(true);
          }}
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" /> Create track record
        </button>
      </section>
    );
  }

  return (
    <section ref={sectionRef} aria-label="Track details" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-port-accent/30 bg-port-accent/5 p-2">
        <div className="min-w-0">
          <p className="text-xs font-medium text-port-text">Generate wizard</p>
          <p className="text-[11px] text-port-text-muted">Concept → Description → Lyrics → Render</p>
        </div>
        <button
          type="button"
          onClick={openDesigner}
          disabled={saving || !form.title.trim() || overLimit}
          className="port-studio-btn text-xs text-port-accent"
        >
          {openingDesigner ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
          {openingDesigner ? 'Opening…' : (persisted ? 'Design with AI' : 'Save & design')}
        </button>
      </div>

      {persisted && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] uppercase tracking-wider text-port-text-muted">Song rating</span>
          <CreativeRating annotationKey={trackAnnotationKey(persisted.id)} annotations={ratings.annotations}
            onUpdate={ratings.updateAnnotation} label={persisted.title || 'this track'} />
        </div>
      )}

      {persisted && usage?.users?.length > 0 && (
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-port-text-muted">
          <span className="uppercase tracking-wider text-port-text-muted">Used in:</span>
          {usage.users.map((user) => {
            const { label, to } = trackUserLink(user);
            const key = `${user.kind}:${user.id}`;
            return to
              ? <Link key={key} to={to} className="text-port-accent hover:underline">{label}</Link>
              : <span key={key}>{label}</span>;
          })}
        </p>
      )}

      <Field compact label="Title">
        <input
          value={form.title}
          onChange={(event) => setForm((prev) => ({ ...prev, title: event.target.value }))}
          placeholder="Track title"
          maxLength={TRACK_TITLE_MAX}
          className="w-full rounded border border-port-border bg-port-bg px-2.5 py-1.5 text-sm text-port-text"
        />
      </Field>
      <Field compact label="Artist">
        <ArtistPicker
          id="daw-track-artist"
          value={form.artistId}
          name={form.artist}
          onChange={(artistId, artist) => setForm((prev) => ({ ...prev, artistId, artist }))}
        />
      </Field>
      <Field compact label="Album" hint="Optional — saving syncs the album tracklist.">
        <select
          id="daw-track-album"
          value={form.albumId}
          onChange={(event) => setForm((prev) => ({ ...prev, albumId: event.target.value }))}
          className="w-full rounded border border-port-border bg-port-bg px-2.5 py-1.5 text-xs text-port-text"
        >
          <option value="">— Single (no album) —</option>
          {albumOptions.map((album) => <option key={album.id} value={album.id}>{album.title}</option>)}
        </select>
      </Field>
      <Field compact label="Prompt">
        <LimitedTextarea
          value={form.prompt}
          onChange={(event) => setForm((prev) => ({ ...prev, prompt: event.target.value }))}
          rows={2}
          limit={TRACK_PROMPT_MAX}
          placeholder="Warm fingerpicked folk, breathy vocals, tape hiss, 90 BPM."
          className="w-full rounded border border-port-border bg-port-bg px-2.5 py-1.5 text-xs text-port-text"
        />
      </Field>
      <Field compact label="Lyrics">
        <LimitedTextarea
          value={form.lyrics}
          onChange={(event) => setForm((prev) => ({ ...prev, lyrics: event.target.value }))}
          rows={5}
          limit={TRACK_LYRICS_MAX}
          placeholder={'[verse]\n…\n[chorus]\n…'}
          className="w-full rounded border border-port-border bg-port-bg px-2.5 py-1.5 font-mono text-xs text-port-text"
        />
      </Field>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={handleSave}
          disabled={saving || !form.title.trim() || overLimit}
          className="port-studio-btn port-studio-btn-primary"
        >
          {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
          {persisted ? 'Save track' : 'Create track'}
        </button>
        {persisted && (
          isConfirmingDelete(persisted.id) ? (
            <ConfirmButtonPair
              prompt={deleteTrackPrompt(deleteCheck ? { [deleteCheck === 'failed' ? 'unknown' : 'checking']: true } : usage)}
              confirmDisabled={deleteCheck === 'checking'}
              confirmText="Delete"
              ariaLabel="Confirm delete track"
              tone="error"
              onConfirm={(event) => { focusGroup(event.currentTarget.closest('[role="tabpanel"]')); confirmDelete(handleDelete); }}
              onCancel={cancelDelete}
            />
          ) : (
            <button type="button" onClick={() => startDelete(persisted.id)} className="port-studio-btn text-port-text-muted hover:text-port-error">
              <Trash2 className="h-3.5 w-3.5" /> Delete
            </button>
          )
        )}
      </div>

      {persisted && <TrackMergeControl key={persisted.id} trackId={persisted.id} onMerge={merge} />}

      <div className="space-y-2 border-t border-port-border/60 pt-2">
        <div className="inline-flex overflow-hidden rounded border border-port-border text-xs" role="group" aria-label="Generation mode">
          {genModes.map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              onClick={() => setGenMode(mode)}
              aria-pressed={genMode === mode}
              className={`px-2.5 py-1 ${genMode === mode ? 'bg-port-accent/20 text-port-text' : 'bg-port-bg text-port-text-muted hover:text-port-text'}`}
            >
              {label}
            </button>
          ))}
        </div>
        {!persisted && genMode === 'chiptune' ? (
          <p className="text-xs text-port-text-muted">Save the track first, then generate a chiptune score.</p>
        ) : genMode === 'drawn' && persisted?.waveSketch ? (
          <TrackWaveformHost track={persisted} description={form.prompt} lyrics={form.lyrics} title={form.title} onTrackUpdate={setTrack} />
        ) : genMode === 'chiptune' ? (
          <ChiptunePanel track={persisted} sourcePrompt={form.prompt} sourceLyrics={form.lyrics} remix={chiptuneRemix} onTrackUpdate={setTrack} />
        ) : (
          <MusicGenPanel
            track={persisted}
            title={form.title}
            artistId={form.artistId}
            artist={form.artist}
            albumId={form.albumId}
            prompt={form.prompt}
            lyrics={form.lyrics}
            remix={remix}
            onGenerated={(updated) => {
              setTrack(updated);
              if (!persisted) {
                baselineRef.current = formFromTrack(updated);
                setCreating(false);
                hydratedIdRef.current = updated.id;
                onLinkTrack?.(updated.id);
              }
            }}
          />
        )}
      </div>

      {persisted && (
        <div role="group" aria-label="Takes" className="space-y-2 border-t border-port-border/60 pt-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-port-text-muted">
              Takes{renders.length ? ` (${renders.length})` : ''}
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              <FilePickerButton accept="audio/*,.mp3,.wav,.m4a,.ogg,.flac" onChange={(e) => uploadAudio(e.target.files?.[0])} disabled={uploading} ariaLabel="Upload track audio" className="port-studio-btn text-xs">
                {uploading ? <Loader2 className="h-3 w-3 animate-spin" /> : <Upload className="h-3 w-3" />} Upload
              </FilePickerButton>
              <FilePickerButton accept="audio/*,.mp3,.wav,.m4a,.ogg,.flac" onChange={handleSunoExport} disabled={uploading || saving} ariaLabel="Import Suno export audio" className="port-studio-btn text-xs">
                <FileMusic className="h-3 w-3" /> Suno
              </FilePickerButton>
              <button type="button" aria-expanded={libraryOpen} onClick={libraryOpen ? () => setLibraryOpen(false) : openLibrary} disabled={uploading || libraryLoading} className="port-studio-btn text-xs">
                {libraryLoading ? <Loader2 className="h-3 w-3 animate-spin" /> : <Library className="h-3 w-3" />} Library
              </button>
            </div>
          </div>

          {libraryOpen && (
            <div className="max-h-40 overflow-y-auto rounded border border-port-border bg-port-bg">
              {libraryLoading && !library.length ? (
                <div className="py-2 text-center"><BrailleSpinner text="Loading library" /></div>
              ) : libraryError ? (
                <div className="p-2"><ListLoadError what="music library" error={libraryError} onRetry={openLibrary} retrying={libraryLoading} /></div>
              ) : !library.length ? (
                <p className="p-2 text-xs text-port-text-muted">Music library is empty.</p>
              ) : (
                <ul className="divide-y divide-port-border">
                  {library.map((item) => (
                    <li key={item.filename}>
                      <button type="button" onClick={(event) => { focusGroup(event.currentTarget.closest('[role="group"]')); attachFromLibrary(item.filename); }}
                        className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs text-port-text hover:bg-port-card">
                        <Music2 className="h-3 w-3 shrink-0 text-port-text-muted" />
                        <span className="min-w-0 flex-1 truncate">{libraryAudioName(item)}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {renders.length > 1 && <TrackTakeCompare key={persisted.id} takes={renders} activeFilename={activeFilename} />}

          {renders.length === 0 ? (
            <p className="rounded border border-dashed border-port-border p-3 text-center text-xs text-port-text-muted">
              No saved takes yet. Generate above, upload audio, or attach from library.
            </p>
          ) : (
            <div className="grid grid-cols-1 gap-2">
              {renders.map((render) => (
                <TrackRenderCard
                  key={render.id}
                  render={render}
                  active={render.audioFilename === activeFilename}
                  onOpen={(rr) => setModalRender(rr)}
                  onSelect={selectRender}
                  onRemix={remixRender}
                  onDelete={deleteRender}
                  onAnnotate={annotateRender}
                  onSendToVideo={(rr) => rr?.audioFilename && navigate(`/media/video?mode=a2v&audioFilename=${encodeURIComponent(rr.audioFilename)}`)}
                  onOpenInDaw={onImportTake && render.audioFilename ? openTakeInDaw : undefined}
                />
              ))}
            </div>
          )}

          {activeFilename && (
            <>
              <TrackStems key={JSON.stringify([persisted.id, activeFilename])} track={persisted} />
              <TrackSyncedLyricsPanel key={`${persisted.id}/${activeFilename}`} trackId={persisted.id} audioFilename={activeFilename} hasLyrics={Boolean(persisted.lyrics?.trim())} />
            </>
          )}

          {midiSource && (
            <div className="space-y-1">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] uppercase tracking-wider text-port-text-muted">MIDI transcription</span>
                <Link to={`/music-video/${encodeURIComponent(midiSource.id)}`} className="text-[11px] text-port-accent hover:underline">
                  from Music Video “{midiSource.name}” →
                </Link>
              </div>
              <MidiVisualization url={trackAudioUrl(midiSource.midiTranscription.filename)} filename={midiSource.midiTranscription.filename} model={midiSource.midiTranscription.model} />
            </div>
          )}

          {activeFilename && (
            <TrackMidiPanel key={`${persisted.id}:${activeFilename}`} trackId={persisted.id} title={persisted.title} onOpenInSynth={onOpenMidiInDaw} />
          )}
        </div>
      )}

      {modalRender && (
        <TrackRenderModal
          trackId={persisted?.id}
          render={renders.find((take) => take.id === modalRender.id) ?? modalRender}
          onAnnotate={annotateRender}
          active={modalRender.audioFilename === activeFilename}
          onClose={() => setModalRender(null)}
          onSelect={selectRender}
          onRemix={remixRender}
          onDelete={(take) => { focusPanelAfterDialogRef.current = true; deleteRender(take); }}
          onSendToVideo={(rr) => rr?.audioFilename && navigate(`/media/video?mode=a2v&audioFilename=${encodeURIComponent(rr.audioFilename)}`)}
        />
      )}
    </section>
  );
}
